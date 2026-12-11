import type { SQL } from "bun";
import { decryptProviderKey, ProviderCredentialError, readProviderMasterKey } from "@opspilot/ai/credentials";
import { scoreEvidenceRelevance } from "@opspilot/ai/evidence-scoring";
import { countLines, diagnosticMinimizationRule, redactText, sanitizeEvidenceText, utf8ByteLength, type SanitizationSummary } from "@opspilot/ai";
import type { HostThresholds, InvestigationMemoryAttribution, ProviderProtocol } from "@opspilot/contracts";
import { parseInvestigateRequest, PRIVACY_CONSENT_REQUIRED } from "@opspilot/contracts";
import {
  LIST_MAX_LIMIT,
  MAX_OBSERVED_SERVICES,
  parseListQuery,
  parseResolveIncidentRequest,
  planInvestigationTools,
  RESOLUTION_MAX_LENGTH,
  RESOLUTION_MIN_LENGTH,
} from "@opspilot/contracts/host-lifecycle";
import { agentOnline, requestDiagnostics } from "./agents";
import { audit, db } from "./db";
import { aiOrigin, apiError, invalid, j, jsonBody, urlUUID } from "./http";
import { recordResolvedIncidentMemory } from "./memory-dedup";
import { enqueueIncidentNotifications } from "./notification-enqueue";
import { getPrivacySettings, PrivacyConsentError, requireAiEgressConsent } from "./privacy";

/**
 * Creates a new incident, optionally records initial evidence, writes an audit event,
 * and enqueues pending outbound notifications for subscribed channels (deduplicated by
 * incident id) — all inside the caller's transaction when one is supplied.
 */
export async function createIncident(
  agentId: string,
  category: string,
  title: string,
  source?: string,
  evidenceText?: string,
  executor: SQL = db,
): Promise<string> {
  const rows =
    await executor`INSERT INTO incidents(agent_id,category,title) VALUES(${agentId},${category},${title}) RETURNING id`;
  const id = rows[0].id as string;
  if (source && evidenceText) {
    await addEvidence(id, source, evidenceText, executor);
  }
  await audit("incident.created", id, { agentId, category }, executor);
  await enqueueIncidentNotifications(executor, id, category, title);
  return id;
}

/**
 * Sanitizes (ANSI escapes, terminal control characters, NUL bytes, whitespace
 * normalization), redacts (multi-layer pipeline), truncates, and stores an evidence
 * entry for an incident. The structured summaries — redaction per-category counts
 * and sanitization/minimization counters, never raw matched values or content — are
 * persisted in `evidence.redaction_summary` (migration 017) and
 * `evidence.sanitization_summary` (migration 022).
 *
 * `options.sanitization` carries a pre-computed summary when the caller already
 * minimized a diagnostic tool output (apps/hub/src/agents.ts); this function still
 * sanitizes again (idempotent defense in depth) and records the final stored shape.
 */
const MAX_GENERIC_EVIDENCE_CHARS = 6000;
const DIAGNOSTIC_EVIDENCE_PREFIX = /^(success=(?:true|false); output=)/;

export async function addEvidence(
  incidentId: string,
  source: string,
  content: string,
  executor: SQL = db,
  options: { sanitization?: SanitizationSummary } = {},
) {
  const privacy = await getPrivacySettings(executor);
  const own = sanitizeEvidenceText(content);
  const result = redactText(own.text, {
    redactEmail: privacy.redactPii,
    redactIp: privacy.redactPii,
  });
  const base = options.sanitization;
  const tool = base?.tool ?? (source.startsWith("tool:") ? source.slice("tool:".length) : null);
  const rule = tool !== null ? diagnosticMinimizationRule(tool) : null;
  const maxChars = rule?.maxChars ?? MAX_GENERIC_EVIDENCE_CHARS;
  const keep = rule?.keep ?? "head";

  let cleaned = result.text;
  if (tool !== null) {
    const prefixMatch = result.text.match(DIAGNOSTIC_EVIDENCE_PREFIX);
    const prefix = prefixMatch ? prefixMatch[1] : "";
    const body = result.text.slice(prefix.length);
    if (body.length > maxChars) {
      cleaned = prefix + (keep === "tail" ? body.slice(body.length - maxChars) : body.slice(0, maxChars));
    }
  } else if (result.text.length > maxChars) {
    cleaned = result.text.slice(0, maxChars);
  }

  const sanitization: SanitizationSummary = {
    ansiEscapesRemoved: (base?.ansiEscapesRemoved ?? 0) + own.summary.ansiEscapesRemoved,
    controlCharsRemoved: (base?.controlCharsRemoved ?? 0) + own.summary.controlCharsRemoved,
    nullBytesRemoved: (base?.nullBytesRemoved ?? 0) + own.summary.nullBytesRemoved,
    linesBefore: base?.linesBefore ?? own.summary.linesBefore,
    linesAfter: countLines(cleaned),
    bytesBefore: base?.bytesBefore ?? own.summary.bytesBefore,
    bytesAfter: utf8ByteLength(cleaned),
    truncated: (base?.truncated ?? false) || own.summary.truncated || result.text.length > cleaned.length,
    tool,
  };
  await executor`INSERT INTO evidence(incident_id,source,content,redaction_summary,sanitization_summary)
    VALUES(${incidentId},${source.slice(0, 100)},${cleaned},${result.summary}::jsonb,${sanitization}::jsonb)`;
}

function envLimit(configured: string | undefined, fallback: number): number | null {
  const value = Number(configured || fallback);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

/** Global default alert limits from Hub environment configuration; invalid values disable the limit. */
export function hostThresholds(): HostThresholds {
  return {
    cpu_percent: envLimit(process.env.ALERT_CPU_THRESHOLD, 95),
    memory_percent: envLimit(process.env.ALERT_MEMORY_THRESHOLD, 90),
    disk_percent: envLimit(process.env.ALERT_DISK_THRESHOLD, 90),
  };
}

/** Effective limits for one host: a persisted override row wins entirely (null disables); otherwise env defaults. */
export async function effectiveThresholds(
  agentId: string,
  executor: SQL = db,
): Promise<HostThresholds> {
  const defaults = hostThresholds();
  const rows =
    await executor<{ cpu_percent: number | null; memory_percent: number | null; disk_percent: number | null }[]>`
      SELECT cpu_percent,memory_percent,disk_percent FROM alert_thresholds WHERE agent_id=${agentId}`;
  if (!rows.length) return defaults;
  // An override row is authoritative: an explicit null disables that metric's alert.
  return { cpu_percent: rows[0].cpu_percent, memory_percent: rows[0].memory_percent, disk_percent: rows[0].disk_percent };
}

/** Cooldown window in seconds applied after a breach before the condition returns to ok. */
export function cooldownSeconds(): number {
  const value = Number(process.env.ALERT_COOLDOWN_SECONDS || 900);
  return Number.isFinite(value) && value >= 0 && value <= 86_400 ? Math.trunc(value) : 900;
}

const METRICS = ["cpu", "memory", "disk"] as const;
type Metric = (typeof METRICS)[number];
const METRIC_VALUE: Record<Metric, "cpuPercent" | "memoryPercent" | "diskPercent"> = {
  cpu: "cpuPercent",
  memory: "memoryPercent",
  disk: "diskPercent",
};
const METRIC_LIMIT: Record<Metric, keyof HostThresholds> = {
  cpu: "cpu_percent",
  memory: "memory_percent",
  disk: "disk_percent",
};

type ConditionRow = {
  metric: Metric;
  state: "ok" | "breaching" | "breached" | "cooldown";
  consecutive: number;
  cooldown_until: Date | null;
  incident_id: string | null;
};

/**
 * Evaluates host telemetry against effective thresholds and persists the condition state
 * (breach streak, breached incident, cooldown) so Hub restarts keep alerting context.
 * Opens a deduplicated incident after two consecutive breaches, as before.
 */
export async function checkThresholds(
  agentId: string,
  values: { cpuPercent: number; memoryPercent: number; diskPercent: number },
) {
  const thresholds = await effectiveThresholds(agentId);
  const cooldownMs = cooldownSeconds() * 1000;
  const now = Date.now();
  await db.begin(async (tx) => {
    const rows =
      await tx<ConditionRow[]>`SELECT metric,state,consecutive,cooldown_until,incident_id
        FROM alert_conditions WHERE agent_id=${agentId} FOR UPDATE`;
    const byMetric = new Map(rows.map((row) => [row.metric, row]));

    for (const metric of METRICS) {
      const limit = thresholds[METRIC_LIMIT[metric]];
      const value = values[METRIC_VALUE[metric]];
      const row = byMetric.get(metric);
      const state = row?.state ?? "ok";
      let consecutive = row?.consecutive ?? 0;
      let nextState = state;
      let cooldownUntil: Date | null = row?.cooldown_until ?? null;
      let incidentId: string | null = row?.incident_id ?? null;

      if (limit === null) {
        nextState = "ok";
        consecutive = 0;
        cooldownUntil = null;
        incidentId = null;
      } else if (value >= limit) {
        consecutive += 1;
        if (consecutive >= 2 && state !== "breached") {
          const recent =
            await tx<{ id: string }[]>`SELECT id FROM incidents
              WHERE agent_id=${agentId} AND category=${metric} AND created_at>NOW()-INTERVAL '15 minutes' LIMIT 1`;
          if (!recent.length) {
            incidentId = await createIncident(
              agentId,
              metric,
              `${metric.toUpperCase()} threshold exceeded`,
              "metrics",
              `${metric}=${value.toFixed(1)}% >= ${limit}% (2 consecutive samples)`,
              tx,
            );
          }
          nextState = "breached";
          cooldownUntil = new Date(now + cooldownMs);
        } else if (state !== "breached") {
          nextState = "breaching";
        }
      } else {
        consecutive = 0;
        if (state === "breached") {
          nextState = "cooldown";
          cooldownUntil = new Date(now + cooldownMs);
        } else if (state === "breaching") {
          nextState = "ok";
          cooldownUntil = null;
        } else if (state === "cooldown" && (!cooldownUntil || cooldownUntil.getTime() <= now)) {
          nextState = "ok";
          cooldownUntil = null;
        }
      }

      await tx`INSERT INTO alert_conditions(agent_id,metric,state,consecutive,cooldown_until,incident_id,updated_at)
        VALUES(${agentId},${metric},${nextState},${consecutive},${cooldownUntil},${incidentId},NOW())
        ON CONFLICT (agent_id,metric) DO UPDATE SET
          state=excluded.state,consecutive=excluded.consecutive,cooldown_until=excluded.cooldown_until,
          incident_id=excluded.incident_id,updated_at=NOW()`;
    }
  });
}

/**
 * Deterministic deduplication key for active investigations: at most one queued/running
 * investigation per (incident, provider, revision, model). Terminal rows never collide
 * because the partial unique index only covers queued/running rows.
 */
function investigationDedupeKey(incidentId: string, providerId: string, providerRevision: number, model: string): string {
  return new Bun.CryptoHasher("sha256")
    .update(`${incidentId}\n${providerId}\n${providerRevision}\n${model}`)
    .digest("hex");
}

/** PostgreSQL unique violation (SQLSTATE 23505) on the active-dedupe index. */
function isDedupeViolation(error: unknown): boolean {
  const pg = error as { errno?: unknown; code?: unknown; constraint?: unknown } | null;
  return !!pg && (
    pg.errno === 23505 || pg.errno === "23505" || pg.code === "23505" ||
    pg.constraint === "idx_investigations_dedupe_active"
  );
}

/** Normalizes `investigations.retrieved_memories_json` (jsonb may arrive as a JSON string). */
function parseRetrievedMemories(value: InvestigationMemoryAttribution[] | string | null): InvestigationMemoryAttribution[] | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as InvestigationMemoryAttribution[]) : null;
    } catch {
      return null;
    }
  }
  return Array.isArray(value) ? value : null;
}

type InvestigateResult =
  | { kind: "http"; response: Response }
  | { kind: "inserted"; investigationId: string; agentId: string }
  | { kind: "existing"; investigationId: string; status: string; agentId: string };

type ValidatedInvestigationTarget = {
  provider: {
    id: string;
    revision: number;
    name: string;
    protocol: ProviderProtocol;
    base_url: string;
  };
  incident: {
    agent_id: string;
    category: string;
  };
};

async function validateInvestigationTarget(
  tx: SQL,
  incidentId: string,
  providerId: string,
  providerRevision: number,
  masterKey: Uint8Array,
): Promise<{ ok: true; target: ValidatedInvestigationTarget } | { ok: false; response: Response }> {
  const [provider] = await tx<{
    id: string;
    enabled: boolean;
    revision: number;
    api_key_ciphertext: string;
    name: string;
    protocol: ProviderProtocol;
    base_url: string;
  }[]>`SELECT id,enabled,revision,api_key_ciphertext,name,protocol,base_url FROM ai_providers WHERE id=${providerId} FOR UPDATE`;
  if (!provider) return { ok: false, response: apiError("Provider unavailable", "provider_unavailable", 404) };
  if (!provider.enabled) return { ok: false, response: apiError("Provider is disabled", "provider_disabled", 409) };
  if (provider.revision !== providerRevision) {
    return { ok: false, response: apiError("Provider configuration changed; review the latest configuration", "provider_changed", 409) };
  }
  try {
    decryptProviderKey(provider.id, provider.api_key_ciphertext, masterKey);
  } catch (error) {
    if (error instanceof ProviderCredentialError) {
      return { ok: false, response: apiError("Provider credentials unavailable", "credential_unavailable", 503) };
    }
    throw error;
  }
  const [incident] = await tx<{ agent_id: string; category: string; status: string }[]>`
    SELECT agent_id,category,status FROM incidents WHERE id=${incidentId} FOR UPDATE`;
  if (!incident) return { ok: false, response: apiError("Incident not found", "invalid_request", 404) };
  if (incident.status !== "open") return { ok: false, response: apiError("Incident is resolved", "invalid_request", 409) };
  return { ok: true, target: { provider, incident } };
}

/** Incident HTTP. Called only behind the admin auth and CSRF guards. */
export async function incidentRoutes(req: Request, path: string, method: string): Promise<Response | null> {
  if (path === "/api/incidents" && method === "GET") {
    const page = parseListQuery(new URL(req.url).searchParams);
    if (!page) {
      return apiError(`limit must be an integer between 1 and ${LIST_MAX_LIMIT} and offset a non-negative integer`, "invalid_request");
    }
    return j(
      await db`SELECT i.*,a.hostname FROM incidents i JOIN agents a ON a.id=i.agent_id ORDER BY i.created_at DESC LIMIT ${page.limit} OFFSET ${page.offset}`,
    );
  }

  if (path === "/api/incidents" && method === "POST") {
    const data = await jsonBody(req);
    if (
      !urlUUID(String(data.agentId || "")) ||
      typeof data.title !== "string" ||
      data.title.length < 3 ||
      data.title.length > 160
    ) {
      return invalid("agentId and title (3-160 chars) required");
    }
    const host = await db`SELECT id FROM agents WHERE id=${data.agentId}`;
    if (!host.length) {
      return invalid("Host not found", 404);
    }
    const id = await createIncident(
      String(data.agentId),
      "manual",
      data.title.trim(),
      "manual",
      "Created by administrator; investigate to collect live evidence.",
    );
    return j({ id }, 201);
  }

  const investigateMatch = path.match(/^\/api\/incidents\/([^/]+)\/investigate$/);
  if (investigateMatch && method === "POST") {
    return investigateIncident(req, investigateMatch[1]);
  }

  const resolveMatch = path.match(/^\/api\/incidents\/([^/]+)\/resolve$/);
  if (resolveMatch && method === "POST") {
    return resolveIncident(req, resolveMatch[1]);
  }

  const detailMatch = path.match(/^\/api\/incidents\/([^/]+)$/);
  if (detailMatch && method === "GET") {
    return incidentDetail(detailMatch[1]);
  }

  return null;
}

async function incidentDetail(id: string): Promise<Response> {
  if (!urlUUID(id)) return invalid("Invalid incident id");
  const incident = await db`SELECT i.*,a.hostname FROM incidents i JOIN agents a ON a.id=i.agent_id WHERE i.id=${id}`;
  if (!incident.length) return invalid("Not found", 404);
  const evidence = await db<{ id: string; source: string; content: string; created_at: Date }[]>`SELECT id,source,content,created_at FROM evidence WHERE incident_id=${id} ORDER BY created_at DESC LIMIT 50`;
  const rows = await db<{
    id: string;
    provider_id: string | null;
    provider_name: string;
    provider_protocol: ProviderProtocol;
    provider_base_url: string | null;
    provider_model: string | null;
    status: string;
    result_json: unknown;
    error: string | null;
    attempts: number;
    max_attempts: number;
    next_retry_at: Date | null;
    lease_expires_at: Date | null;
    input_tokens: number | null;
    output_tokens: number | null;
    thinking_tokens: number | null;
    total_tokens: number | null;
    estimated_cost_usd: string | null;
    retrieved_memories_json: InvestigationMemoryAttribution[] | string | null;
    created_at: Date;
    completed_at: Date | null;
  }[]>`SELECT id,provider_id,provider_name,provider_protocol,provider_base_url,provider_model,status,result_json,error,attempts,max_attempts,next_retry_at,lease_expires_at,input_tokens,output_tokens,thinking_tokens,total_tokens,estimated_cost_usd,retrieved_memories_json,created_at,completed_at
    FROM investigations WHERE incident_id=${id} ORDER BY created_at DESC LIMIT 10`;

  const citedIds: string[] = rows
    .filter((row) => row.status === "completed")
    .map((row) => (row.result_json as { evidence_ids?: unknown } | null)?.evidence_ids)
    .filter((ids): ids is string[] => Array.isArray(ids) && ids.every((item) => typeof item === "string"))
    .at(0) ?? [];
  const scored = scoreEvidenceRelevance(
    { title: incident[0].title, category: incident[0].category },
    evidence.map((item) => ({ ...item, created_at: item.created_at.toISOString() })),
    citedIds,
  );
  const investigations = rows.map((row) => ({
    id: row.id,
    provider: {
      id: row.provider_id,
      name: row.provider_name,
      protocol: row.provider_protocol,
      baseUrl: row.provider_base_url,
      model: row.provider_model,
    },
    status: row.status,
    result_json: row.result_json,
    error: row.error,
    attempts: row.attempts,
    max_attempts: row.max_attempts,
    next_retry_at: row.next_retry_at,
    lease_expires_at: row.lease_expires_at,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    thinking_tokens: row.thinking_tokens,
    total_tokens: row.total_tokens,
    estimated_cost_usd: row.estimated_cost_usd === null ? null : Number(row.estimated_cost_usd),
    retrieved_memories: parseRetrievedMemories(row.retrieved_memories_json),
    created_at: row.created_at,
    completed_at: row.completed_at,
  }));
  return j({ incident: incident[0], evidence: scored, investigations });
}

async function investigateIncident(req: Request, incidentId: string): Promise<Response> {
  const forbidden = aiOrigin(req);
  if (forbidden) return forbidden;
  if (!urlUUID(incidentId)) return apiError("Invalid incident id", "invalid_request");
  const data = parseInvestigateRequest(await jsonBody(req));
  if (!data) return apiError("Invalid investigation request", "invalid_request");
  try {
    await requireAiEgressConsent(db, "incident.investigate");
  } catch (error) {
    if (error instanceof PrivacyConsentError) {
      return apiError("Privacy consent is required before sending incident data to an external AI provider", PRIVACY_CONSENT_REQUIRED, 403);
    }
    throw error;
  }
  const masterKey = readProviderMasterKey(process.env);
  if (!masterKey) return apiError("Provider credentials unavailable", "credential_unavailable", 503);

  const dedupeKey = investigationDedupeKey(incidentId, data.providerId, data.providerRevision, data.model);
  const preflight = await db.begin(async (tx): Promise<
    | { kind: "http"; response: Response }
    | { kind: "existing"; investigationId: string; status: string; agentId: string }
    | { kind: "ready"; agentId: string; category: string }
  > => {
    const validated = await validateInvestigationTarget(tx, incidentId, data.providerId, data.providerRevision, masterKey);
    if (!validated.ok) return { kind: "http", response: validated.response };
    const [existing] = await tx<{ id: string; status: string }[]>`SELECT id,status FROM investigations
      WHERE dedupe_key=${dedupeKey} AND status IN ('queued','running')
      ORDER BY created_at DESC,id DESC LIMIT 1`;
    if (existing) {
      return { kind: "existing", investigationId: existing.id, status: existing.status, agentId: validated.target.incident.agent_id };
    }
    return { kind: "ready", agentId: validated.target.incident.agent_id, category: validated.target.incident.category };
  });

  if (preflight.kind === "http") return preflight.response;
  if (preflight.kind === "existing") {
    return j({
      id: preflight.investigationId,
      status: preflight.status,
      deduplicated: true,
      liveAgent: agentOnline(preflight.agentId),
    }, 202);
  }

  // Collect live diagnostics before queuing so a polling worker never starts the LLM
  // call before diagnostic evidence is persisted.
  if (agentOnline(preflight.agentId)) {
    // One row per distinct (name,runtime) carrying that pair's worst observed state,
    // ordered failed/stopped first so the bounded service-probe budget prioritizes
    // unhealthy units over healthy ones.
    const observedServices = await db<{ name: string; runtime: string }[]>`
      SELECT name,runtime FROM (
        SELECT DISTINCT ON (name,runtime) name,runtime,state FROM host_services WHERE agent_id=${preflight.agentId}
        ORDER BY name,runtime,CASE state WHEN 'failed' THEN 0 WHEN 'stopped' THEN 1 WHEN 'unknown' THEN 2 ELSE 3 END
      ) observed
      ORDER BY CASE state WHEN 'failed' THEN 0 WHEN 'stopped' THEN 1 WHEN 'unknown' THEN 2 ELSE 3 END,runtime,name LIMIT ${MAX_OBSERVED_SERVICES}`;
    // The opted-in unit lives on the systemd report. Include it when inventory has no systemd row for that unit.
    if (observedServices.length < MAX_OBSERVED_SERVICES) {
      const [reported] = await db<{ unit: string }[]>`SELECT unit FROM host_systemd_reports
        WHERE agent_id=${preflight.agentId} AND status='observed' AND unit IS NOT NULL AND state IS NOT NULL LIMIT 1`;
      if (reported && !observedServices.some(service => service.runtime === "systemd" && service.name === reported.unit)) {
        observedServices.push({ name: reported.unit, runtime: "systemd" });
      }
    }
    const tools = planInvestigationTools(preflight.category, observedServices);
    await Promise.allSettled(
      tools.map(([tool, service]) => requestDiagnostics(preflight.agentId, incidentId, tool, service)),
    );
  }

  const outcome = await db.begin(async (tx): Promise<InvestigateResult> => {
    const validated = await validateInvestigationTarget(tx, incidentId, data.providerId, data.providerRevision, masterKey);
    if (!validated.ok) return { kind: "http", response: validated.response };
    const { provider, incident } = validated.target;

    await tx`SAVEPOINT investigate_insert`;
    try {
      const [queued] = await tx<{ id: string }[]>`INSERT INTO investigations(
        incident_id,provider_id,provider_revision,provider_name,provider_protocol,provider_base_url,provider_model,dedupe_key
      ) VALUES(${incidentId},${provider.id},${provider.revision},${provider.name},${provider.protocol},${provider.base_url},${data.model},${dedupeKey}) RETURNING id`;
      await tx`RELEASE SAVEPOINT investigate_insert`;
      await audit("investigation.queued", queued.id, {
        incidentId,
        providerId: provider.id,
        revision: provider.revision,
        protocol: provider.protocol,
      }, tx);
      return { kind: "inserted", investigationId: queued.id, agentId: incident.agent_id };
    } catch (error: unknown) {
      if (!isDedupeViolation(error)) throw error;
      await tx`ROLLBACK TO SAVEPOINT investigate_insert`;
      const [existing] = await tx<{ id: string; status: string }[]>`SELECT id,status FROM investigations
        WHERE dedupe_key=${dedupeKey} AND status IN ('queued','running')
        ORDER BY created_at DESC,id DESC LIMIT 1`;
      if (!existing) throw error;
      return { kind: "existing", investigationId: existing.id, status: existing.status, agentId: incident.agent_id };
    }
  });

  if (outcome.kind === "http") return outcome.response;
  return j({
    id: outcome.investigationId,
    status: outcome.kind === "inserted" ? "queued" : outcome.status,
    deduplicated: outcome.kind === "existing",
    liveAgent: agentOnline(outcome.agentId),
  }, 202);
}

async function resolveIncident(req: Request, incidentId: string): Promise<Response> {
  if (!urlUUID(incidentId)) return invalid("Invalid incident id");
  const parsed = parseResolveIncidentRequest(await jsonBody(req));
  if (!parsed) {
    return apiError(
      `resolution must be a trimmed ${RESOLUTION_MIN_LENGTH}-${RESOLUTION_MAX_LENGTH} character string; embeddingConsent must be a boolean when present; unknown keys are not allowed`,
      "invalid_request",
    );
  }
  const { resolution, embeddingConsent } = parsed;
  const result = await db.begin(async (tx) => {
    const incident = await tx<{ id: string; title: string; agent_id: string; category: string; resolved_at: Date }[]>`
      UPDATE incidents SET status='resolved',resolution=${resolution},resolved_at=NOW()
      WHERE id=${incidentId} AND status='open'
      RETURNING id,title,agent_id,category,resolved_at`;
    if (!incident.length) return null;
    await audit("incident.resolved", incidentId, {}, tx);
    return await recordResolvedIncidentMemory(tx, incident[0], resolution, { embeddingConsent });
  });
  if (!result) return invalid("Not found or already resolved", 404);
  return j({ ok: true, memoryId: result.memoryId, deduplicated: result.deduplicated, occurrenceCount: result.occurrenceCount });
}
