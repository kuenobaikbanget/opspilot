import type { SQL } from "bun";
import { decryptEnvelope, ProviderCredentialError } from "@opspilot/ai/credentials";
import {
  buildNotificationPayload,
  deliverNotification,
  isRetryableNotificationError,
  notificationChannelAad,
  NotificationDeliveryError,
  redactNotificationText,
  type NotificationDeliver,
  type NotificationEvent,
} from "@opspilot/ai/notifications";
import type { NotificationChannelKind, NotificationEventType } from "@opspilot/contracts";
import { retryDelayMs } from "./jobs";

/**
 * Worker notification dispatcher (Phase 5, PR 2).
 *
 * One tick claims a bounded batch of due `notification_deliveries` rows with
 * FOR UPDATE SKIP LOCKED leases (multiple workers stay disjoint), decrypts the
 * channel's webhook URL in memory only, redacts the payload, and sends it through the
 * SSRF-safe HTTPS transport. Failures requeue with exponential backoff inside the
 * attempt budget and terminalize as `failed`; every transition writes a non-secret
 * audit event (notification.sent / notification.requeued / notification.failed) in the
 * same transaction as the status update. Expired leases are recovered first so a dead
 * worker never wedges the queue.
 *
 * This module intentionally does not import the Hub's `./db` singleton: it only uses the
 * SQL handle passed in, so unit/integration tests can load it without DATABASE_URL.
 */

export type NotificationDispatchOptions = {
  /** Stable worker identity persisted on claimed rows; injectable for tests. */
  workerId?: string;
  /** Claim lease duration; expired leases make a delivery claimable by recovery. */
  leaseMs?: number;
  /** Base delay before the first retry; grows exponentially per attempt. */
  retryBackoffMs?: number;
  /** Max deliveries claimed per tick; bounds egress and DB writes per poll. */
  batch?: number;
  /** Injectable transport for isolated tests; defaults to the production deliverer. */
  deliver?: NotificationDeliver;
};

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_RETRY_BACKOFF_MS = 10_000;
const MAX_BACKOFF_MS = 300_000;
const MAX_LEASE_MS = 3_600_000;
const DEFAULT_BATCH = 4;
const MAX_BATCH = 16;

// One stable default identity per worker process.
let processWorkerId: string | undefined;
function resolveWorkerId(explicit?: string): string {
  return explicit ?? (processWorkerId ??= crypto.randomUUID());
}

function boundedMs(raw: number | undefined, fallback: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 0 || raw > max) return fallback;
  return Math.trunc(raw);
}

function boundedBatch(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 1 || raw > MAX_BATCH) return DEFAULT_BATCH;
  return Math.trunc(raw);
}

type DeliveryJob = {
  id: string;
  channel_id: string;
  incident_id: string | null;
  event_type: NotificationEventType;
  dedup_key: string;
  payload_summary: string;
  attempts: number;
  max_attempts: number;
  created_at: Date;
};

type ChannelRow = {
  id: string;
  name: string;
  kind: NotificationChannelKind;
  enabled: boolean;
  target_ciphertext: string;
  target_host: string;
  event_types: string[];
};

type Transition = {
  status: "sent" | "failed" | "pending";
  httpStatus?: number | null;
  errorCode?: string | null;
  retryDelayMs?: number;
  audit: { action: string; data: Record<string, unknown> };
};

/**
 * Writes one delivery status transition plus its non-secret audit row in one
 * transaction. The lease-owner guard keeps a stale worker from touching a row whose
 * lease expired and was recovered. Audit data never contains the URL, payload or
 * ciphertext — only ids, event type, error codes and HTTP status.
 */
async function transitionDelivery(
  tx: SQL,
  job: Pick<DeliveryJob, "id" | "channel_id" | "event_type" | "attempts" | "max_attempts">,
  next: Transition & { leaseOwner?: string | null },
): Promise<boolean> {
  const owner = next.leaseOwner ?? null;
  let updated: { id: string }[];
  if (next.status === "sent") {
    updated = await tx<{ id: string }[]>`UPDATE notification_deliveries SET
        status='sent',sent_at=NOW(),lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=NULL,
        last_http_status=${next.httpStatus ?? null},last_error_code=NULL
      WHERE id=${job.id} AND status='running' AND (${owner}::text IS NULL OR lease_owner=${owner})
      RETURNING id`;
  } else if (next.status === "pending") {
    const delay = next.retryDelayMs ?? 0;
    updated = await tx<{ id: string }[]>`UPDATE notification_deliveries SET
        status='pending',lease_owner=NULL,lease_expires_at=NULL,
        next_attempt_at=NOW()+${delay} * INTERVAL '1 millisecond',
        last_http_status=${next.httpStatus ?? null},last_error_code=${next.errorCode ?? null}
      WHERE id=${job.id} AND status='running' AND (${owner}::text IS NULL OR lease_owner=${owner})
      RETURNING id`;
  } else {
    updated = await tx<{ id: string }[]>`UPDATE notification_deliveries SET
        status='failed',lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=NULL,
        last_http_status=${next.httpStatus ?? null},last_error_code=${next.errorCode ?? null}
      WHERE id=${job.id} AND status='running' AND (${owner}::text IS NULL OR lease_owner=${owner})
      RETURNING id`;
  }
  if (!updated.length) return false;
  await tx`INSERT INTO audit_events(action,target_id,data)
    VALUES(${next.audit.action},${job.id},${next.audit.data}::jsonb)`;
  if (job.event_type === "channel_test") {
    const channelStatus = next.status === "sent" ? "sent" : next.status === "pending" ? "running" : "failed";
    await tx`UPDATE notification_channels SET
        last_test_status=${channelStatus},
        last_test_at=NOW(),
        last_test_error_code=${next.status === "failed" ? (next.errorCode ?? null) : null}
      WHERE id=${job.channel_id}`;
  }
  return true;
}

/**
 * Recovers expired leases before new claims: requeues deliveries still inside their
 * retry budget, terminalizes exhausted ones, one audit row per transition.
 * Returns the number of recovered rows.
 */
export async function recoverExpiredNotificationLeases(
  db: SQL,
  options: Pick<NotificationDispatchOptions, "retryBackoffMs"> = {},
): Promise<number> {
  const retryBackoffMs = boundedMs(options.retryBackoffMs, DEFAULT_RETRY_BACKOFF_MS, MAX_BACKOFF_MS);
  return db.begin(async (tx) => {
    const expired = await tx<(DeliveryJob & { lease_owner: string | null })[]>`SELECT id,channel_id,incident_id,event_type,dedup_key,payload_summary,attempts,max_attempts,created_at,lease_owner
      FROM notification_deliveries
      WHERE status='running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= NOW()
      ORDER BY lease_expires_at,id FOR UPDATE SKIP LOCKED`;
    for (const job of expired) {
      const requeued = job.attempts < job.max_attempts;
      // No lease-owner guard on recovery: the expired lease itself is the authority,
      // so any live worker can requeue/terminalize it (mirrors recoverExpiredLeases).
      await transitionDelivery(tx, job, {
        status: requeued ? "pending" : "failed",
        errorCode: "worker_lease_expired",
        retryDelayMs: requeued ? retryDelayMs(retryBackoffMs, job.attempts) : undefined,
        leaseOwner: null,
        audit: {
          action: requeued ? "notification.requeued" : "notification.failed",
          data: {
            channelId: job.channel_id,
            eventType: job.event_type,
            errorCode: "worker_lease_expired",
            attempts: job.attempts,
            maxAttempts: job.max_attempts,
          },
        },
      });
    }
    return expired.length;
  });
}

/** Loads the channel and (optionally) the incident context for one delivery. */
async function loadContext(db: SQL, job: DeliveryJob): Promise<{ channel: ChannelRow | null; incident: { title: string; hostname: string | null } | null }> {
  const channels = await db<ChannelRow[]>`SELECT id,name,kind,enabled,target_ciphertext,target_host,event_types
    FROM notification_channels WHERE id=${job.channel_id}`;
  const channel = channels[0] ?? null;
  let incident: { title: string; hostname: string | null } | null = null;
  if (job.incident_id) {
    const rows = await db<{ title: string; hostname: string | null }[]>`SELECT i.title,a.hostname
      FROM incidents i JOIN agents a ON a.id=i.agent_id WHERE i.id=${job.incident_id}`;
    incident = rows[0] ?? null;
  }
  return { channel, incident };
}

/** Processes one claimed delivery; never throws (all outcomes are persisted). */
async function processDelivery(
  db: SQL,
  masterKey: Uint8Array,
  job: DeliveryJob,
  workerId: string,
  retryBackoffMs: number,
  deliver: NotificationDeliver,
): Promise<void> {
  const { channel, incident } = await loadContext(db, job);

  // Terminal, non-retryable configuration outcomes: disabled channel or unsubscribed event
  // (synthetic channel_test deliveries do not require channel_test in event_types).
  if (!channel || !channel.enabled || (job.event_type !== "channel_test" && !channel.event_types.includes(job.event_type))) {
    const errorCode = !channel ? "channel_deleted" : !channel.enabled ? "channel_disabled" : "event_not_subscribed";
    await db.begin((tx) => transitionDelivery(tx, job, {
      status: "failed",
      errorCode,
      leaseOwner: workerId,
      audit: {
        action: "notification.failed",
        data: { channelId: job.channel_id, eventType: job.event_type, errorCode, attempts: job.attempts, maxAttempts: job.max_attempts },
      },
    }));
    return;
  }

  let targetUrl: string;
  try {
    targetUrl = decryptEnvelope(notificationChannelAad(channel.id), channel.target_ciphertext, masterKey);
  } catch (error) {
    if (error instanceof ProviderCredentialError) {
      await db.begin((tx) => transitionDelivery(tx, job, {
        status: "failed",
        errorCode: "credential_unavailable",
        leaseOwner: workerId,
        audit: {
          action: "notification.failed",
          data: { channelId: job.channel_id, eventType: job.event_type, errorCode: "credential_unavailable", attempts: job.attempts, maxAttempts: job.max_attempts },
        },
      }));
      return;
    }
    throw error;
  }

  // Redact again at the egress boundary; the payload builder redacts once more.
  const event: NotificationEvent = {
    eventType: job.event_type,
    title: redactNotificationText(incident?.title ?? job.payload_summary, 200),
    summary: job.payload_summary,
    incidentId: job.incident_id,
    hostname: incident?.hostname ?? null,
    occurredAt: job.created_at.toISOString(),
  };

  try {
    const { httpStatus } = await deliver(targetUrl, channel.kind, event);
    const applied = await db.begin((tx) => transitionDelivery(tx, job, {
      status: "sent",
      httpStatus,
      leaseOwner: workerId,
      audit: {
        action: "notification.sent",
        data: { channelId: job.channel_id, eventType: job.event_type, httpStatus, attempts: job.attempts, maxAttempts: job.max_attempts },
      },
    }));
    if (applied) console.log("Notification sent", job.id, channel.target_host, job.event_type, httpStatus);
  } catch (error: unknown) {
    const failure = error instanceof NotificationDeliveryError
      ? { code: error.code, httpStatus: error.httpStatus ?? null }
      : { code: "worker_internal", httpStatus: null as number | null };
    const retryable = failure.code !== "worker_internal"
      ? isRetryableNotificationError(error)
      : true;
    if (retryable && job.attempts < job.max_attempts) {
      const delay = retryDelayMs(retryBackoffMs, job.attempts);
      await db.begin((tx) => transitionDelivery(tx, job, {
        status: "pending",
        httpStatus: failure.httpStatus,
        errorCode: failure.code,
        retryDelayMs: delay,
        leaseOwner: workerId,
        audit: {
          action: "notification.requeued",
          data: { channelId: job.channel_id, eventType: job.event_type, errorCode: failure.code, httpStatus: failure.httpStatus, attempts: job.attempts, maxAttempts: job.max_attempts, retryDelayMs: delay },
        },
      }));
      return;
    }
    await db.begin((tx) => transitionDelivery(tx, job, {
      status: "failed",
      httpStatus: failure.httpStatus,
      errorCode: failure.code,
      leaseOwner: workerId,
      audit: {
        action: "notification.failed",
        data: { channelId: job.channel_id, eventType: job.event_type, errorCode: failure.code, httpStatus: failure.httpStatus, attempts: job.attempts, maxAttempts: job.max_attempts },
      },
    }));
    console.error("Notification failed", job.id, channel.target_host, job.event_type, failure.code, failure.httpStatus);
  }
}

/**
 * One dispatcher tick: recover expired leases, then claim and process up to `batch` due
 * pending deliveries. Returns the number of deliveries processed. Importing this module
 * never starts a polling loop; apps/worker/src/index.ts drives the ticks and honors
 * graceful shutdown between them.
 */
export async function runNotificationDispatch(
  db: SQL,
  masterKey: Uint8Array | null,
  options: NotificationDispatchOptions = {},
): Promise<number> {
  const workerId = resolveWorkerId(options.workerId);
  const leaseMs = boundedMs(options.leaseMs, DEFAULT_LEASE_MS, MAX_LEASE_MS);
  const retryBackoffMs = boundedMs(options.retryBackoffMs, DEFAULT_RETRY_BACKOFF_MS, MAX_BACKOFF_MS);
  const batch = boundedBatch(options.batch);
  const deliver = options.deliver ?? deliverNotification;

  await recoverExpiredNotificationLeases(db, { retryBackoffMs });
  // Without the master key no target can be opened; leave rows pending (fail closed).
  if (!masterKey) return 0;

  const claimed = await db.begin(async (tx) => {
    return tx<DeliveryJob[]>`UPDATE notification_deliveries SET
        status='running',
        attempts=attempts+1,
        lease_owner=${workerId},
        lease_expires_at=NOW()+${leaseMs} * INTERVAL '1 millisecond',
        next_attempt_at=NULL
      WHERE id IN (
        SELECT id FROM notification_deliveries
        WHERE status='pending' AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
        ORDER BY created_at,id
        LIMIT ${batch}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id,channel_id,incident_id,event_type,dedup_key,payload_summary,attempts,max_attempts,created_at`;
  });

  for (const job of claimed) {
    await processDelivery(db, masterKey, job, workerId, retryBackoffMs, deliver);
  }
  return claimed.length;
}

// Re-exported so tests and callers can build the exact outbound body the dispatcher sends.
export { buildNotificationPayload };
