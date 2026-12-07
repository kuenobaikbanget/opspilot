import type { SQL } from "bun";
import { generateEmbedding, redactText, supportsEmbeddings, type GeneratedEmbedding, type ProviderConnection } from "@opspilot/ai";
import { decryptProviderKey } from "@opspilot/ai/credentials";
import { MAX_EMBEDDING_DIMENSIONS } from "@opspilot/ai/embeddings";
import type { ProviderProtocol } from "@opspilot/contracts";
import { getPrivacySettings } from "../../hub/src/privacy";

/**
 * Opt-in worker-side embedding indexer for incident memory.
 *
 * Guardrails (see docs/AI-DESIGN.md, docs/SECURITY.md):
 * - Embeddings only run when `OPSPILOT_MEMORY_EMBEDDINGS_ENABLED=true` AND a
 *   server master key exists AND an enabled `openai-compatible`/`gemini`
 *   provider is configured. Anthropic-only deployments skip cleanly (FTS-only).
 * - Only canonical rows (`canonical_memory_id IS NULL`) with `embedding_consent =
 *   TRUE` (human-confirmed resolutions that the operator explicitly opted in) and
 *   `embedded_at IS NULL` are embedded; merged duplicates and raw logs/evidence never are.
 * - The embedded text is `summary + resolution`, redacted and length-bounded by
 *   `generateEmbedding` before any outbound request, sent only through the
 *   DNS-pinned public HTTPS egress client.
 * - The normalized vector plus provenance (`embedding_model`,
 *   `embedding_provider_id`, `embedded_at`) is persisted; failures never block
 *   investigations, they just leave the row pending for a later tick.
 */

/** Maximum memory rows embedded per tick. */
export const MEMORY_EMBEDDING_BATCH_SIZE = 5;
/** How long a claimed row stays leased before another worker may embed it. */
const MEMORY_EMBEDDING_LEASE_MS = 120_000;

export type EmbedFn = (connection: ProviderConnection, text: string) => Promise<GeneratedEmbedding>;

type EmbeddingProviderRow = {
  id: string;
  protocol: ProviderProtocol;
  base_url: string;
  default_model: string;
  api_key_ciphertext: string;
};

type PendingMemoryRow = { id: string; summary: string; resolution: string };

/** Embeddings are opt-in via environment; never silently call paid external APIs. */
export function memoryEmbeddingsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.OPSPILOT_MEMORY_EMBEDDINGS_ENABLED === "true";
}

const vectorColumnCache = new WeakMap<SQL, Promise<boolean>>();

/** True when migration 014 found pgvector and added the native `embedding_vector` column. */
async function hasEmbeddingVectorColumn(db: SQL): Promise<boolean> {
  let cached = vectorColumnCache.get(db);
  if (!cached) {
    cached = db<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'incident_memory' AND column_name = 'embedding_vector'
      ) AS exists
    `.then((rows) => rows[0]?.exists === true).catch(() => false);
    vectorColumnCache.set(db, cached);
  }
  return cached;
}

/** Validated finite vectors only; the joined literal is never user text. */
function floatArrayLiteral(vector: readonly number[]): string {
  return `{${vector.join(",")}}`;
}

function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

export type IndexPendingMemoryEmbeddingsOptions = {
  /** Overrides the env flag; default `memoryEmbeddingsEnabled()`. */
  enabled?: boolean;
  /** Batch size, clamped to [1, MEMORY_EMBEDDING_BATCH_SIZE]. */
  batchSize?: number;
};

/**
 * Embeds up to `MEMORY_EMBEDDING_BATCH_SIZE` consented, not-yet-embedded memory rows.
 * Returns the number of rows successfully embedded. Skips cleanly (returning 0)
 * when disabled, when no master key is available, or when no embedding-capable
 * provider is configured.
 */
export async function indexPendingMemoryEmbeddings(
  db: SQL,
  masterKey: Uint8Array | null,
  embedFn: EmbedFn = generateEmbedding,
  options: IndexPendingMemoryEmbeddingsOptions = {},
): Promise<number> {
  const enabled = options.enabled ?? memoryEmbeddingsEnabled();
  if (!enabled || !masterKey) return 0;

  // Fail closed: never send memory text to an external embedding provider unless
  // workspace-level AI egress consent is currently granted. Checking settings
  // first (without writing an audit row on empty ticks) avoids flooding audit_events.
  const privacy = await getPrivacySettings(db);
  if (!privacy.aiEgressConsentGranted) return 0;

  const providers = await db<EmbeddingProviderRow[]>`
    SELECT id, protocol, base_url, default_model, api_key_ciphertext
    FROM ai_providers
    WHERE enabled = TRUE AND protocol IN ('openai-compatible', 'gemini')
    ORDER BY created_at, id
    LIMIT 1
  `;
  const provider = providers.find((row) => supportsEmbeddings(row.protocol));
  if (!provider) return 0;

  const batchSize = Math.min(
    MEMORY_EMBEDDING_BATCH_SIZE,
    Math.max(1, Math.trunc(options.batchSize ?? MEMORY_EMBEDDING_BATCH_SIZE)),
  );

  // Lease the rows before the provider call. embedding_model holds `lease:<expiry ms>`
  // until the vector is stored; there is no separate lease column. A second worker
  // will not select a live lease, so the provider is not billed twice.
  const leaseToken = `lease:${Date.now() + MEMORY_EMBEDDING_LEASE_MS}`;
  const pending = await db.begin(async (tx) => {
    return tx<PendingMemoryRow[]>`
      UPDATE incident_memory AS m
      SET embedding_model = ${leaseToken}
      FROM (
        SELECT id
        FROM incident_memory
        WHERE canonical_memory_id IS NULL
          AND embedding_consent = TRUE
          AND embedded_at IS NULL
          AND (
            embedding_model IS NULL
            OR embedding_model NOT LIKE 'lease:%'
            OR CASE
              WHEN substring(embedding_model from 7) ~ '^[0-9]+$'
              THEN substring(embedding_model from 7)::bigint <= (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint
              ELSE TRUE
            END
          )
        ORDER BY created_at, id
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      ) AS due
      WHERE m.id = due.id
      RETURNING m.id, m.summary, m.resolution
    `;
  });
  if (!pending.length) return 0;

  const releaseLease = async (id: string) => {
    await db`
      UPDATE incident_memory SET embedding_model = NULL
      WHERE id = ${id} AND embedding_model = ${leaseToken} AND embedded_at IS NULL
    `;
  };

  let connection: ProviderConnection;
  try {
    connection = {
      id: provider.id,
      protocol: provider.protocol,
      baseUrl: provider.base_url,
      apiKey: decryptProviderKey(provider.id, provider.api_key_ciphertext, masterKey),
      model: provider.default_model,
    };
  } catch {
    for (const row of pending) {
      try {
        await releaseLease(row.id);
      } catch {
        // The lease expires on its own if this clear fails.
      }
    }
    return 0;
  }

  const useVectorColumn = await hasEmbeddingVectorColumn(db);
  let processed = 0;
  for (const row of pending) {
    try {
      // Redact (including PII when redact_pii is enabled) before ANY embed function;
      // only curated summary+resolution is ever embedded.
      const text = redactText(`${row.summary}\n${row.resolution}`, {
        redactEmail: privacy.redactPii,
        redactIp: privacy.redactPii,
      }).text.slice(0, 4000);
      const embedding = await embedFn(connection, text);
      if (
        !embedding ||
        !Array.isArray(embedding.vector) ||
        embedding.vector.length === 0 ||
        embedding.vector.length > MAX_EMBEDDING_DIMENSIONS ||
        !embedding.vector.every((component) => typeof component === "number" && Number.isFinite(component))
      ) {
        await releaseLease(row.id);
        continue;
      }
      const values = floatArrayLiteral(embedding.vector);
      if (useVectorColumn) {
        const vector = vectorLiteral(embedding.vector);
        await db`
          UPDATE incident_memory SET
            embedding_values = ${values}::float8[],
            embedding_vector = ${vector}::vector,
            embedding_dimensions = ${embedding.dimensions},
            embedding_model = ${embedding.model},
            embedding_provider_id = ${provider.id},
            embedded_at = NOW()
          WHERE id = ${row.id} AND embedded_at IS NULL AND embedding_model = ${leaseToken}
        `;
      } else {
        await db`
          UPDATE incident_memory SET
            embedding_values = ${values}::float8[],
            embedding_dimensions = ${embedding.dimensions},
            embedding_model = ${embedding.model},
            embedding_provider_id = ${provider.id},
            embedded_at = NOW()
          WHERE id = ${row.id} AND embedded_at IS NULL AND embedding_model = ${leaseToken}
        `;
      }
      processed++;
    } catch (error) {
      // A failed embedding never blocks investigations. Drop the lease so a later
      // tick can retry; the provider call already happened for this worker only.
      try {
        await releaseLease(row.id);
      } catch {
        // The lease expires on its own if this clear fails.
      }
      console.error("Memory embedding failed", row.id, error instanceof Error ? error.name : "unknown");
    }
  }
  return processed;
}
