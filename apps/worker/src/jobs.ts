import type { SQL } from "bun";
import {
  generateDiagnosis,
  generateDiagnosisWithUsage,
  MAX_DIAGNOSIS_EVIDENCE_ITEMS,
  scoreEvidenceRelevance,
  sortScoredEvidence,
  supportsEmbeddings,
  generateEmbedding,
  type GeneratedEmbedding,
  type ProviderConnection,
} from "@opspilot/ai";
import { decryptProviderKey, ProviderCredentialError } from "@opspilot/ai/credentials";
import { ProviderError, type ProviderErrorCode } from "@opspilot/ai/provider-http";
import type { InvestigationMemoryAttribution, ProviderProtocol, RetrievedMemoryItem } from "@opspilot/contracts";
import { searchIncidentMemories } from "../../hub/src/memory-retrieval";
import { deduplicateMemoryCandidates, MEMORY_RETRIEVAL_LIMIT } from "../../hub/src/memory-dedup";
import { PrivacyConsentError, requireAiEgressConsent } from "../../hub/src/privacy";
import { memoryEmbeddingsEnabled, type EmbedFn } from "./memory-embeddings";

type FailureCode = ProviderErrorCode | "provider_unavailable" | "provider_disabled" | "provider_changed" | "credential_unavailable" | "worker_lease_expired" | "worker_internal" | "privacy_consent_required";
export type Failure = { code: FailureCode; httpStatus: number | null };
type ProviderRow = {
  id: string;
  protocol: ProviderProtocol;
  base_url: string;
  enabled: boolean;
  revision: number;
  api_key_ciphertext: string;
};
type InvestigationJob = {
  id: string;
  incident_id: string;
  provider_id: string | null;
  provider_revision: number | null;
  provider_model: string | null;
  attempts: number;
  max_attempts: number;
};
type TestIdentity = {
  id: string;
  protocol: ProviderProtocol;
  last_test_id: string;
  last_test_revision: number;
};
type TestRow = ProviderRow & TestIdentity & { last_test_model: string; test_unexpired: boolean };
type TestClaim = { slot: TestRow; connection: ProviderConnection | null };

/** Maps a thrown error to a stored failure code. Unknown errors are retryable worker_internal, never a permanent provider outage. Exported for tests. */
export function failureFrom(error: unknown): Failure {
  if (error instanceof ProviderCredentialError) {
    return { code: "credential_unavailable", httpStatus: null };
  }
  if (error instanceof PrivacyConsentError) {
    return { code: "privacy_consent_required", httpStatus: null };
  }
  if (error instanceof ProviderError) {
    const status = error.httpStatus;
    return {
      code: error.code,
      httpStatus: status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    };
  }
  // Unknown exceptions must never cross the database/log boundary, and must not
  // be stored as a permanent provider failure.
  return { code: "worker_internal", httpStatus: null };
}

function configurationFailure(provider: ProviderRow | undefined, revision: number | null): Failure | null {
  if (!provider) return { code: "provider_unavailable", httpStatus: null };
  if (provider.revision !== revision) return { code: "provider_changed", httpStatus: null };
  if (!provider.enabled) return { code: "provider_disabled", httpStatus: null };
  return null;
}

function captureConnection(provider: ProviderRow, model: string, masterKey: Uint8Array): ProviderConnection {
  return {
    id: provider.id,
    protocol: provider.protocol,
    baseUrl: provider.base_url,
    apiKey: decryptProviderKey(provider.id, provider.api_key_ciphertext, masterKey),
    model,
  };
}

export type WorkerReliabilityOptions = {
  /** Stable worker identity persisted on claimed rows; injectable for tests. */
  workerId?: string;
  /** Claim lease duration; expired leases make a job claimable by recovery. */
  leaseMs?: number;
  /** Base delay before the first retry; grows exponentially per attempt. */
  retryBackoffMs?: number;
  /**
   * Optional override for the prior-memory query embedding (tests). By default
   * the query is embedded only when `OPSPILOT_MEMORY_EMBEDDINGS_ENABLED=true`
   * and the claimed provider supports embeddings; otherwise retrieval is FTS-only.
   */
  memoryEmbedFn?: EmbedFn;
};

const DEFAULT_LEASE_MS = 90_000;
const DEFAULT_RETRY_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;
const MAX_LEASE_MS = 3_600_000;

// One stable default identity per worker process.
let processWorkerId: string | undefined;
function resolveWorkerId(explicit?: string): string {
  return explicit ?? (processWorkerId ??= crypto.randomUUID());
}

function boundedMs(raw: number | undefined, fallback: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 0 || raw > max) return fallback;
  return Math.trunc(raw);
}

/** Attempts are 1-based here: attempt N gets base * 2^(N-1) delay, capped. Exported for tests. */
export function retryDelayMs(retryBackoffMs: number, attempts: number): number {
  return Math.min(retryBackoffMs * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

/**
 * Conservative cost guardrail: only transient/unbounded failures replay a paid
 * provider call. Configuration, credentials, blocked egress and invalid
 * responses are deterministic and fail immediately regardless of budget.
 * Exported for tests.
 */
export function isRetryableFailure(failure: Failure): boolean {
  switch (failure.code) {
    case "provider_timeout":
    case "provider_network":
    case "dns_failed":
    case "worker_lease_expired":
    case "worker_internal":
      return true;
    case "provider_http":
      return failure.httpStatus === 429 || (failure.httpStatus !== null && failure.httpStatus >= 500);
    default:
      // provider_changed, provider_disabled, provider_unavailable, credential_unavailable,
      // privacy_consent_required, provider_invalid_response, provider_egress-class codes,
      // and HTTP 4xx (other than 429) are permanent: retrying them would only repeat a
      // deterministic failure. worker_internal is retryable and is not in this list.
      return false;
  }
}

/**
 * Recovers expired leases before new claims: requeues jobs still inside their
 * retry budget, terminalizes exhausted ones, with one audit per transition.
 */
type InvestigationUsage = {
  inputTokens?: number | null;
  outputTokens?: number | null;
  thinkingTokens?: number | null;
  totalTokens?: number | null;
  estimatedCostUsd?: number | null;
};

type InvestigationTransition = {
  status: "completed" | "failed" | "queued";
  error: string | null;
  /** When set, the running row must still belong to this worker. */
  workerId?: string;
  retryDelayMs?: number;
  result?: unknown;
  usage?: InvestigationUsage | null;
  /** null stores SQL NULL (retrieval failed). An array, including empty, is a successful search. */
  retrievedMemories?: InvestigationMemoryAttribution[] | null;
  audit: { action: string; data: Record<string, unknown> };
};

/**
 * Writes one investigation status change and its audit row on the same transaction.
 * Completion, failure, requeue, and lease recovery all go through here.
 */
async function transitionInvestigation(tx: SQL, job: InvestigationJob, next: InvestigationTransition): Promise<boolean> {
  const workerId = next.workerId ?? null;
  let updated: { id: string }[];
  if (next.status === "completed") {
    const usage = next.usage ?? null;
    updated = await tx<{ id: string }[]>`UPDATE investigations SET
        status='completed',result_json=${next.result ?? null}::jsonb,error=NULL,completed_at=NOW(),
        lease_expires_at=NULL,worker_id=NULL,next_retry_at=NULL,
        input_tokens=${usage?.inputTokens ?? null},output_tokens=${usage?.outputTokens ?? null},
        thinking_tokens=${usage?.thinkingTokens ?? null},total_tokens=${usage?.totalTokens ?? null},
        estimated_cost_usd=${usage?.estimatedCostUsd ?? null},
        retrieved_memories_json=${next.retrievedMemories ?? null}::jsonb
      WHERE id=${job.id} AND status='running' AND (${workerId}::text IS NULL OR worker_id=${workerId})
      RETURNING id`;
  } else if (next.status === "queued") {
    const delay = next.retryDelayMs ?? 0;
    updated = await tx<{ id: string }[]>`UPDATE investigations SET
        status='queued',error=${next.error},lease_expires_at=NULL,worker_id=NULL,
        completed_at=NULL,next_retry_at=NOW()+${delay} * INTERVAL '1 millisecond'
      WHERE id=${job.id} AND status='running' AND (${workerId}::text IS NULL OR worker_id=${workerId})
      RETURNING id`;
  } else {
    updated = await tx<{ id: string }[]>`UPDATE investigations SET
        status='failed',error=${next.error},lease_expires_at=NULL,worker_id=NULL,
        next_retry_at=NULL,completed_at=NOW()
      WHERE id=${job.id} AND status='running' AND (${workerId}::text IS NULL OR worker_id=${workerId})
      RETURNING id`;
  }
  if (!updated.length) return false;
  await tx`INSERT INTO audit_events(action,target_id,data)
    VALUES(${next.audit.action},${job.id},${next.audit.data}::jsonb)`;
  return true;
}

export async function recoverExpiredLeases(db: SQL): Promise<boolean> {
  return db.begin(async (tx) => {
    const expired = await tx<(InvestigationJob & { worker_id: string | null })[]>`SELECT id,incident_id,provider_id,provider_revision,provider_model,worker_id,attempts,max_attempts
      FROM investigations
      WHERE status='running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= NOW()
      ORDER BY lease_expires_at,id FOR UPDATE SKIP LOCKED`;
    for (const job of expired) {
      const requeued = job.attempts < job.max_attempts;
      await transitionInvestigation(tx, job, {
        status: requeued ? "queued" : "failed",
        error: "worker_lease_expired",
        retryDelayMs: 0,
        audit: {
          action: "investigation.lease_expired",
          data: {
            incidentId: job.incident_id,
            workerId: job.worker_id,
            attempts: job.attempts,
            maxAttempts: job.max_attempts,
            outcome: requeued ? "requeued" : "failed",
          },
        },
      });
      if (!requeued) console.error("Investigation lease expired", job.id, job.provider_id, "worker_lease_expired");
      else console.error("Investigation lease expired; requeued", job.id, job.provider_id);
    }
    return expired.length > 0;
  });
}


async function auditTest(tx: SQL, slot: TestIdentity, failure: Failure | null): Promise<void> {
  const action = failure ? "ai.provider.test_failed" : "ai.provider.test_completed";
  const data = {
    protocol: slot.protocol,
    revision: slot.last_test_revision,
    testId: slot.last_test_id,
    ...(failure ? { errorCode: failure.code, httpStatus: failure.httpStatus } : {}),
  };
  await tx`INSERT INTO audit_events(action,target_id,data)
    VALUES(${action},${slot.id},${data}::jsonb)`;
}

/**
 * Persists a failure with the conservative retry policy: retryable failures requeue
 * inside the budget with backoff, everything else terminalizes immediately. The
 * worker guard keeps a stale worker from touching a lease-recovered row.
 */
async function failInvestigation(tx: SQL, job: InvestigationJob, failure: Failure, workerId: string, retryBackoffMs: number): Promise<boolean> {
  const auditData = {
    incidentId: job.incident_id,
    providerId: job.provider_id,
    errorCode: failure.code,
    httpStatus: failure.httpStatus,
    attempts: job.attempts,
    maxAttempts: job.max_attempts,
  };
  if (isRetryableFailure(failure) && job.attempts < job.max_attempts) {
    const delay = retryDelayMs(retryBackoffMs, job.attempts);
    const requeued = await transitionInvestigation(tx, job, {
      status: "queued",
      error: failure.code,
      workerId,
      retryDelayMs: delay,
      audit: { action: "ai.investigation.requeued", data: auditData },
    });
    if (requeued) {
      console.error(
        "Investigation failed; requeued", job.id, job.provider_id, failure.code, failure.httpStatus, job.attempts, job.max_attempts,
      );
      return true;
    }
  }
  const failed = await transitionInvestigation(tx, job, {
    status: "failed",
    error: failure.code,
    workerId,
    audit: { action: "ai.investigation.failed", data: auditData },
  });
  if (failed) console.error("Investigation failed", job.id, job.provider_id, failure.code, failure.httpStatus);
  return false;
}

/** Accepts either the usage-returning call or the backwards-compatible diagnosis-only call. */
type GenerateInvestigation = typeof generateDiagnosis | typeof generateDiagnosisWithUsage;

type PriorMemories = {
  /** False only when the search itself failed. An embedding miss still searches with FTS. */
  ok: boolean;
  items: RetrievedMemoryItem[];
  embeddingFailed: boolean;
};

/**
 * Gathers prior memories for an investigation via hybrid memory retrieval (FTS always,
 * vector/RRF when enabled). Only canonical memories are returned. The optional query
 * embedding is attempted only when embeddings are enabled and the claimed provider
 * supports them. An embedding failure falls back to FTS and is recorded on the attempt.
 * A retrieval failure is not an empty list: the caller stores it on the attempt.
 * An empty list is only a search that succeeded with no rows.
 */
async function fetchPriorResolutions(
  db: SQL,
  connection: ProviderConnection,
  query: string,
  memoryEmbedFn?: EmbedFn,
): Promise<PriorMemories> {
  let queryVector: number[] | null = null;
  let embeddingFailed = false;
  const embed: EmbedFn | undefined =
    memoryEmbedFn ?? (memoryEmbeddingsEnabled() && supportsEmbeddings(connection.protocol) ? generateEmbedding : undefined);
  if (embed) {
    try {
      const embedding: GeneratedEmbedding = await embed(connection, query);
      queryVector = embedding.vector;
    } catch {
      embeddingFailed = true;
      queryVector = null;
    }
  }
  try {
    // Canonical memories only (searchIncidentMemories filters canonical_memory_id IS
    // NULL); each item carries dedup provenance plus retrieval metadata.
    const search = await searchIncidentMemories(db, query, { queryVector, limit: MEMORY_RETRIEVAL_LIMIT });
    return { ok: true, items: search.results, embeddingFailed };
  } catch {
    return { ok: false, items: [], embeddingFailed };
  }
}

/** Claims at most one investigation; importing this module never starts a polling loop. */
export async function runOneInvestigation(
  db: SQL,
  masterKey: Uint8Array | null,
  generate: GenerateInvestigation = generateDiagnosisWithUsage,
  options: WorkerReliabilityOptions = {},
): Promise<boolean> {
  const workerId = resolveWorkerId(options.workerId);
  const leaseMs = boundedMs(options.leaseMs, DEFAULT_LEASE_MS, MAX_LEASE_MS);
  const retryBackoffMs = boundedMs(options.retryBackoffMs, DEFAULT_RETRY_BACKOFF_MS, MAX_BACKOFF_MS);

  // Recover expired leases before claiming: a dead worker's job re-enters the queue
  // (or terminalizes when its retry budget is spent).
  await recoverExpiredLeases(db);
  if (!masterKey) return false;

  const claimed = await db.begin(async (tx) => {
    const [candidate] = await tx<Pick<InvestigationJob, "id" | "provider_id">[]>`SELECT id,provider_id
      FROM investigations
      WHERE status='queued' AND (next_retry_at IS NULL OR next_retry_at <= NOW())
      ORDER BY created_at,id LIMIT 1`;
    if (!candidate) return null;

    // Provider first, then investigation: deletion takes this same order through its FK.
    const providers = candidate.provider_id
      ? await tx<ProviderRow[]>`SELECT id,protocol,base_url,enabled,revision,api_key_ciphertext
          FROM ai_providers WHERE id=${candidate.provider_id} FOR UPDATE`
      : [];
    const jobs = await tx<InvestigationJob[]>`UPDATE investigations SET
        status='running',
        started_at=COALESCE(started_at,NOW()),
        attempts=attempts+1,
        worker_id=${workerId},
        lease_expires_at=NOW()+${leaseMs} * INTERVAL '1 millisecond',
        next_retry_at=NULL
      WHERE id=(SELECT id FROM investigations WHERE id=${candidate.id} AND status='queued'
        AND (next_retry_at IS NULL OR next_retry_at <= NOW()) FOR UPDATE SKIP LOCKED)
      RETURNING id,incident_id,provider_id,provider_revision,provider_model,attempts,max_attempts`;
    const job = jobs[0];
    if (!job) return null;

    const provider = providers[0];
    let failure = configurationFailure(provider, job.provider_revision);
    if (!failure && !job.provider_model) failure = { code: "provider_unavailable", httpStatus: null };
    let connection: ProviderConnection | null = null;
    if (!failure && provider && job.provider_model) {
      try {
        connection = captureConnection(provider, job.provider_model, masterKey);
      } catch (error: unknown) {
        failure = failureFrom(error);
      }
    }
    if (failure) await failInvestigation(tx, job, failure, workerId, retryBackoffMs);
    return { job, connection };
  });
  if (!claimed) return false;
  const { job, connection } = claimed;
  if (!connection) return true;

  // Privacy consent gate (fail closed, defense in depth behind the Hub check): without
  // persisted egress consent no evidence/logs may leave for an external LLM provider.
  // The job fails terminally with privacy_consent_required and the attempt is audited.
  let redactPii = false;
  try {
    const consent = await requireAiEgressConsent(db, "investigation.run");
    redactPii = consent.redactPii;
  } catch (error) {
    if (error instanceof PrivacyConsentError) {
      await db.begin((tx) => failInvestigation(tx, job, { code: "privacy_consent_required", httpStatus: null }, workerId, retryBackoffMs));
      return true;
    }
    throw error;
  }

  try {
    const incidents = await db<{ title: string; category: string }[]>`SELECT title,category FROM incidents WHERE id=${job.incident_id}`;
    const incident = incidents[0];
    if (!incident) {
      await db.begin((tx) => failInvestigation(tx, job, { code: "provider_unavailable", httpStatus: null }, workerId, retryBackoffMs));
      return true;
    }
    const rawEvidence = await db<{ id: string; source: string; content: string; created_at: Date | string | null }[]>`SELECT id,source,content,created_at FROM evidence
      WHERE incident_id=${job.incident_id} ORDER BY created_at DESC LIMIT 50`;
    // Score and deterministically rank evidence before applying the prompt cap so
    // all planned probes and the highest-signal trigger evidence reach the model.
    const scoredEvidence = sortScoredEvidence(
      scoreEvidenceRelevance(
        incident,
        rawEvidence.map((item) => ({
          id: item.id,
          source: item.source,
          content: item.content,
          created_at: item.created_at instanceof Date ? item.created_at.toISOString() : (item.created_at ?? null),
        })),
      ),
    );
    const evidence = scoredEvidence
      .slice(0, MAX_DIAGNOSIS_EVIDENCE_ITEMS)
      .map(({ id, source, content }) => ({ id, source, content }));
    // Hybrid retrieval (FTS always; vector/RRF when embeddings are enabled and the
    // provider supports them) over canonical memories only — merged duplicates are
    // never candidates. A retrieval failure is stored on the attempt; an empty list
    // is only a search that succeeded with no rows.
    const prior = await fetchPriorResolutions(db, connection, incident.title, options.memoryEmbedFn);
    const candidates = prior.ok ? deduplicateMemoryCandidates(prior.items, MEMORY_RETRIEVAL_LIMIT) : [];
    const memories = candidates.map((item) => ({ id: item.id, summary: item.summary, resolution: item.resolution }));
    // Bounded, non-secret attribution snapshot. null means the search failed.
    const retrievedMemories: InvestigationMemoryAttribution[] | null = prior.ok
      ? candidates.map((item) => ({
          memory_id: item.id,
          summary: item.summary,
          resolution_preview: item.resolution.slice(0, 200),
          occurrence_count: item.occurrence_count,
          source_incident_ids: item.sources.map((source) => source.incident_id),
          retrieval_method: item.retrieval_method,
          score: item.retrieval_method === "hybrid_rrf" ? item.hybrid_score : item.fts_score,
          last_confirmed_at: item.last_confirmed_at,
        }))
      : null;
    // Evidence is redacted again here (with the consented PII policy) before the LLM call.
    const outcome = await generate(connection, incident, evidence, memories, undefined, { redactPii });
    const diagnosis = "diagnosis" in outcome ? outcome.diagnosis : outcome;
    const usage = "usage" in outcome ? outcome.usage : null;
    // The worker guard keeps a slow worker whose lease expired and was recovered
    // from overwriting the row's new state or emitting a duplicate completion audit.
    const completed = await db.begin((tx) => transitionInvestigation(tx, job, {
      status: "completed",
      error: null,
      workerId,
      result: diagnosis,
      usage,
      retrievedMemories,
      audit: {
        action: "ai.investigation.completed",
        data: {
          incidentId: job.incident_id,
          providerId: job.provider_id,
          model: job.provider_model,
          inputTokens: usage?.inputTokens ?? null,
          outputTokens: usage?.outputTokens ?? null,
          thinkingTokens: usage?.thinkingTokens ?? null,
          totalTokens: usage?.totalTokens ?? null,
          estimatedCostUsd: usage?.estimatedCostUsd ?? null,
          memoryRetrieval: prior.ok ? (retrievedMemories?.length ? "ok" : "empty") : "failed",
          embeddingFailed: prior.embeddingFailed,
        },
      },
    }));
    if (completed) console.log("Completed investigation", job.id, connection.id);
  } catch (error: unknown) {
    await db.begin((tx) => failInvestigation(tx, job, failureFrom(error), workerId, retryBackoffMs));
  }
  return true;
}

type StaleTestCode = "provider_timeout" | "provider_changed" | "provider_disabled";

/** The one classification of a provider-test slot that missed its deadline or was edited. */
function staleTestErrorCode(tx: SQL) {
  return tx.unsafe(`CASE
    WHEN last_test_expires_at <= NOW() THEN 'provider_timeout'
    WHEN revision <> last_test_revision THEN 'provider_changed'
    ELSE 'provider_disabled' END`);
}

/**
 * Terminalizes one stale provider test and writes its audit. With `only`, the row is
 * the slot that finished late; otherwise the next expired or invalidated slot is locked.
 */
async function retireProviderTest(
  tx: SQL,
  only?: { id: string; testId: string },
): Promise<boolean> {
  const errorCode = staleTestErrorCode(tx);
  const slots = only
    ? await tx<(TestIdentity & { error_code: StaleTestCode })[]>`
        UPDATE ai_providers SET last_test_status='failed',
          last_test_error_code=${errorCode},
          last_test_http_status=NULL,last_test_completed_at=NOW()
        WHERE id=${only.id} AND last_test_id=${only.testId} AND last_test_status='running'
          AND (last_test_expires_at <= NOW() OR revision <> last_test_revision OR NOT enabled)
        RETURNING id,protocol,last_test_id,last_test_revision,last_test_error_code AS error_code`
    : await tx<(TestIdentity & { error_code: StaleTestCode })[]>`
        UPDATE ai_providers SET last_test_status='failed',
          last_test_error_code=${errorCode},
          last_test_http_status=NULL,last_test_completed_at=NOW()
        WHERE id=(SELECT id FROM ai_providers
          WHERE last_test_status IN ('queued','running') AND
            (last_test_expires_at <= NOW() OR revision <> last_test_revision OR NOT enabled)
          ORDER BY last_test_requested_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id,protocol,last_test_id,last_test_revision,last_test_error_code AS error_code`;
  const slot = slots[0];
  if (!slot) return false;
  await auditTest(tx, slot, { code: slot.error_code, httpStatus: null });
  return true;
}

/** Terminalizes one expired/invalidated active slot, with its audit in the same transaction. */
async function retireStaleTest(db: SQL): Promise<boolean> {
  return db.begin((tx) => retireProviderTest(tx));
}

/** Claims at most one synthetic connection test; expiry processing also runs without a master key. */
export async function runOneProviderTest(
  db: SQL,
  masterKey: Uint8Array | null,
  generate: typeof generateDiagnosis = generateDiagnosis,
): Promise<boolean> {
  if (await retireStaleTest(db)) return true;
  if (!masterKey) return false;

  const claimed: TestClaim | null = await db.begin(async (tx) => {
    const slots = await tx<TestRow[]>`SELECT id,protocol,base_url,enabled,revision,api_key_ciphertext,
        last_test_id,last_test_revision,last_test_model,last_test_expires_at > NOW() AS test_unexpired
      FROM ai_providers WHERE last_test_status='queued'
      ORDER BY last_test_requested_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    const slot = slots[0];
    if (!slot) return null;
    let failure: Failure | null = !slot.test_unexpired
      ? { code: "provider_timeout", httpStatus: null }
      : configurationFailure(slot, slot.last_test_revision);
    let connection: ProviderConnection | null = null;
    if (!failure) {
      try {
        connection = captureConnection(slot, slot.last_test_model, masterKey);
      } catch (error: unknown) {
        failure = failureFrom(error);
      }
    }
    if (failure) {
      const updated = await tx<TestIdentity[]>`UPDATE ai_providers SET last_test_status='failed',
          last_test_error_code=${failure.code},last_test_http_status=${failure.httpStatus},last_test_completed_at=NOW()
        WHERE id=${slot.id} AND last_test_id=${slot.last_test_id} AND last_test_status='queued'
        RETURNING id,protocol,last_test_id,last_test_revision`;
      if (updated[0]) await auditTest(tx, updated[0], failure);
    } else {
      const updated = await tx<{ id: string }[]>`UPDATE ai_providers SET last_test_status='running',last_test_started_at=NOW()
        WHERE id=${slot.id} AND last_test_id=${slot.last_test_id} AND revision=${slot.revision}
          AND last_test_status='queued' AND last_test_expires_at > NOW() RETURNING id`;
      if (!updated.length) connection = null;
    }
    return { slot, connection };
  });
  if (!claimed) return false;
  const { slot, connection } = claimed;
  if (!connection) return true;

  let failure: Failure | null = null;
  // Privacy consent gate (fail closed): even a synthetic test prompt is external AI
  // egress. A blocked attempt is audited and terminalizes the slot as failed.
  try {
    await requireAiEgressConsent(db, "provider.test");
  } catch (error) {
    if (error instanceof PrivacyConsentError) failure = { code: "privacy_consent_required", httpStatus: null };
    else throw error;
  }
  if (!failure) {
    try {
      await generate(connection, { title: "OpsPilot connection test", category: "connection_test" }, [], []);
    } catch (error: unknown) {
      failure = failureFrom(error);
    }
  }

  const persisted = await db.begin(async (tx) => {
    const updated = await tx<TestIdentity[]>`UPDATE ai_providers SET
        last_test_status=${failure ? "failed" : "completed"},last_test_error_code=${failure?.code ?? null},
        last_test_http_status=${failure?.httpStatus ?? null},last_test_completed_at=NOW()
      WHERE id=${slot.id} AND last_test_id=${slot.last_test_id} AND revision=${slot.revision}
        AND last_test_status='running' AND last_test_expires_at > NOW()
      RETURNING id,protocol,last_test_id,last_test_revision`;
    if (updated[0]) {
      await auditTest(tx, updated[0], failure);
      return true;
    }
    // A request may finish after its deadline or a configuration edit. Never publish its late result.
    await retireProviderTest(tx, { id: slot.id, testId: slot.last_test_id });
    return false;
  });
  if (persisted) {
    if (failure) console.error("Provider test failed", slot.last_test_id, slot.id, failure.code, failure.httpStatus);
    else console.log("Completed provider test", slot.last_test_id, slot.id);
  }
  return true;
}

const HOUR_MS = 3_600_000;
const RETENTION_WINDOW_MS = 6 * HOUR_MS;

function retentionConfig() {
  const raw = Number(process.env.METRIC_RAW_RETENTION_HOURS || 168);
  const rollup = Number(process.env.METRIC_ROLLUP_RETENTION_DAYS || 90);
  return {
    rawHours: Number.isFinite(raw) && raw >= 1 && raw <= 8760 ? Math.trunc(raw) : 168,
    rollupDays: Number.isFinite(rollup) && rollup >= 1 && rollup <= 3650 ? Math.trunc(rollup) : 90,
  };
}

/** Retention days clamped to 7..3650; non-numeric or missing values fall back. Exported for tests. */
export function retentionDays(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(3650, Math.max(7, Math.trunc(raw)));
}

/** Operational-table retention windows (env-tunable, clamped). Exported for tests. */
export function operationalRetentionConfig() {
  return {
    auditDays: retentionDays("AUDIT_RETENTION_DAYS", 90),
    configSnapshotDays: retentionDays("CONFIG_SNAPSHOT_RETENTION_DAYS", 90),
    evidenceDays: retentionDays("EVIDENCE_RETENTION_DAYS", 90),
    securityEventDays: retentionDays("SECURITY_EVENT_RETENTION_DAYS", 30),
  };
}

/**
 * Operational DB retention pass (sessions, audit trail, config snapshots, evidence,
 * shared rate-limit windows, agent replay rows, agent transport sessions). Runs are
 * idempotent and each statement is a single bounded DELETE (CTID-limited where the
 * predicate could match many rows, so no run is unbounded):
 *  - `sessions`: revoked sessions and expired sessions older than 30 days are removed.
 *  - `audit_events`: rows older than AUDIT_RETENTION_DAYS (default 90, clamped 7..3650).
 *  - `config_snapshots`: rows older than CONFIG_SNAPSHOT_RETENTION_DAYS (default 90,
 *    clamped 7..3650) EXCEPT the latest snapshot per (agent_id, file_path), any snapshot
 *    tied to an incident (incident_id IS NOT NULL) and any snapshot referenced by
 *    incident_change_links.config_snapshot_id — those are kept for timeline evidence.
 *  - `rate_limit_windows`: fixed-window rows older than 1 day (migration 021).
 *  - `agent_replay_seen`: consumed msgIds past their TTL (migration 021).
 *  - `agent_transport_sessions`: closed sessions, or rows expired more than 1 day ago.
 *  - `evidence`: rows older than EVIDENCE_RETENTION_DAYS (default 90, clamped 7..3650)
 *    EXCEPT any row whose incident is still unresolved (incidents.status != 'resolved')
 *    or that has a non-terminal investigation (queued/running) — evidence belonging to
 *    an open investigation is never pruned (guard indexes from migration 022).
 *  - `security_events`: rows older than SECURITY_EVENT_RETENTION_DAYS (default 30,
 *    clamped 7..3650) EXCEPT rows linked to an unresolved incident — escalated security
 *    evidence is kept while its incident is open (migration 025).
 */
export async function runOperationalRetention(db: SQL): Promise<boolean> {
  const { auditDays, configSnapshotDays, evidenceDays, securityEventDays } = operationalRetentionConfig();

  // Single bounded statements; counts come from CTEs so no row payloads are materialized.
  const [sessions] = await db<{ n: number }[]>`WITH deleted AS (
      DELETE FROM sessions
      WHERE (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '30 days')
         OR expires_at < NOW() - INTERVAL '30 days'
      RETURNING 1
    ) SELECT COUNT(*)::int AS n FROM deleted`;
  const [audit] = await db<{ n: number }[]>`WITH deleted AS (
      DELETE FROM audit_events
      WHERE created_at < NOW() - make_interval(days => ${auditDays})
      RETURNING 1
    ) SELECT COUNT(*)::int AS n FROM deleted`;
  const [snapshots] = await db<{ n: number }[]>`WITH deleted AS (
      DELETE FROM config_snapshots cs
      WHERE cs.captured_at < NOW() - make_interval(days => ${configSnapshotDays})
        AND cs.incident_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM incident_change_links l WHERE l.config_snapshot_id = cs.id)
        -- Only superseded snapshots are pruned: the latest per (agent_id, file_path) is kept.
        AND EXISTS (
          SELECT 1 FROM config_snapshots newer
          WHERE newer.agent_id = cs.agent_id AND newer.file_path = cs.file_path
            AND (newer.captured_at > cs.captured_at
              OR (newer.captured_at = cs.captured_at AND newer.id > cs.id))
        )
      RETURNING 1
    ) SELECT COUNT(*)::int AS n FROM deleted`;
  // Migration 021 shared-state cleanup: bounded (CTID-limited) deletes of expired
  // rate-limit windows, consumed replay msgIds and closed/expired transport sessions.
  const [rateWindows] = await db<{ n: number }[]>`WITH deleted AS (
      DELETE FROM rate_limit_windows
      WHERE ctid IN (
        SELECT ctid FROM rate_limit_windows
        WHERE window_start < NOW() - INTERVAL '1 day'
        LIMIT 10000
      )
      RETURNING 1
    ) SELECT COUNT(*)::int AS n FROM deleted`;
  const [replayRows] = await db<{ n: number }[]>`WITH deleted AS (
      DELETE FROM agent_replay_seen
      WHERE ctid IN (
        SELECT ctid FROM agent_replay_seen
        WHERE expires_at < NOW()
        LIMIT 10000
      )
      RETURNING 1
    ) SELECT COUNT(*)::int AS n FROM deleted`;
  const [transportRows] = await db<{ n: number }[]>`WITH deleted AS (
      DELETE FROM agent_transport_sessions
      WHERE ctid IN (
        SELECT ctid FROM agent_transport_sessions
        WHERE (closed_at IS NOT NULL AND closed_at < NOW() - INTERVAL '1 day')
           OR expires_at < NOW() - INTERVAL '1 day'
        LIMIT 10000
      )
      RETURNING 1
    ) SELECT COUNT(*)::int AS n FROM deleted`;
  const [evidence] = await db<{ n: number }[]>`WITH deleted AS (
      DELETE FROM evidence e
      WHERE e.created_at < NOW() - make_interval(days => ${evidenceDays})
        -- Retention guard: evidence on an unresolved incident or under an active
        -- (queued/running) investigation is never pruned (migration 022 indexes).
        AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.id = e.incident_id AND i.status <> 'resolved')
        AND NOT EXISTS (SELECT 1 FROM investigations v WHERE v.incident_id = e.incident_id AND v.status IN ('queued','running'))
      RETURNING 1
    ) SELECT COUNT(*)::int AS n FROM deleted`;
  const [securityEvents] = await db<{ n: number }[]>`WITH deleted AS (
      DELETE FROM security_events se
      WHERE se.observed_at < NOW() - make_interval(days => ${securityEventDays})
        -- Retention guard: security events linked to an unresolved incident are kept
        -- while that incident is open (migration 025).
        AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.id = se.incident_id AND i.status <> 'resolved')
      RETURNING 1
    ) SELECT COUNT(*)::int AS n FROM deleted`;

  const removed =
    (sessions?.n ?? 0) + (audit?.n ?? 0) + (snapshots?.n ?? 0) +
    (rateWindows?.n ?? 0) + (replayRows?.n ?? 0) + (transportRows?.n ?? 0) +
    (evidence?.n ?? 0) + (securityEvents?.n ?? 0);
  if (removed > 0) {
    console.log(
      "Operational retention pruned",
      sessions?.n ?? 0, "sessions,",
      audit?.n ?? 0, "audit events,",
      snapshots?.n ?? 0, "config snapshots,",
      rateWindows?.n ?? 0, "rate-limit windows,",
      replayRows?.n ?? 0, "replay rows,",
      transportRows?.n ?? 0, "transport sessions,",
      evidence?.n ?? 0, "evidence rows,",
      securityEvents?.n ?? 0, "security events",
    );
  }
  return removed > 0;
}

/**
 * Bounded retention pass: expires old hourly rollups and spent enrollment tokens, then
 * rolls up and deletes one 6-hour window of raw samples that left the raw retention
 * window. Each call does at most one window so the poll loop stays bounded.
 */
export async function runMetricRetention(db: SQL, now: Date = new Date()): Promise<boolean> {
  const { rawHours, rollupDays } = retentionConfig();

  await db`DELETE FROM metric_samples_hourly WHERE hour < NOW() - make_interval(days => ${rollupDays})`;
  await db`DELETE FROM enrollment_tokens
    WHERE (used_at IS NOT NULL AND used_at < NOW() - INTERVAL '24 hours')
       OR (used_at IS NULL AND expires_at < NOW() - INTERVAL '24 hours')`;

  // Truncate to a full hour boundary so only complete hours are rolled up and deleted.
  const horizon = new Date(Math.floor((now.getTime() - rawHours * HOUR_MS) / HOUR_MS) * HOUR_MS);
  const [oldest] =
    await db<{ min: Date | null }[]>`SELECT MIN(sampled_at) AS min FROM metric_samples WHERE sampled_at < ${horizon}`;
  const min = oldest?.min;
  if (!min) return false;

  const windowStart = new Date(Math.floor(min.getTime() / RETENTION_WINDOW_MS) * RETENTION_WINDOW_MS);
  const windowEnd = new Date(Math.min(windowStart.getTime() + RETENTION_WINDOW_MS, horizon.getTime()));
  await db.begin(async (tx) => {
    await tx`INSERT INTO metric_samples_hourly(
        agent_id,hour,sample_count,
        cpu_min,cpu_max,cpu_avg,memory_min,memory_max,memory_avg,disk_min,disk_max,disk_avg,
        network_rx_bytes,network_tx_bytes)
      SELECT agent_id, date_trunc('hour', sampled_at), COUNT(*)::int,
        MIN(cpu_percent), MAX(cpu_percent), AVG(cpu_percent),
        MIN(memory_percent), MAX(memory_percent), AVG(memory_percent),
        MIN(disk_percent), MAX(disk_percent), AVG(disk_percent),
        (array_agg(network_rx_bytes ORDER BY sampled_at DESC, id DESC))[1],
        (array_agg(network_tx_bytes ORDER BY sampled_at DESC, id DESC))[1]
      FROM metric_samples
      WHERE sampled_at >= ${windowStart} AND sampled_at < ${windowEnd} AND sampled_at < ${horizon}
      GROUP BY agent_id, date_trunc('hour', sampled_at)
      ON CONFLICT (agent_id, hour) DO NOTHING`;
    await tx`DELETE FROM metric_samples
      WHERE sampled_at >= ${windowStart} AND sampled_at < ${windowEnd} AND sampled_at < ${horizon}`;
  });
  return true;
}
