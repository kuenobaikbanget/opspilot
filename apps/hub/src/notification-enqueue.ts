import type { SQL } from "bun";
import { redactText } from "@opspilot/ai";
import { redactNotificationText } from "@opspilot/ai/notifications";
import {
  eventTypeForIncidentCategory,
  type NotificationEventType,
  type SecurityEventCategory,
  type SecurityEventSource,
  type SecuritySeverity,
} from "@opspilot/contracts";

/**
 * Durable enqueueing of outbound alert notifications (Phase 5, PR 2).
 *
 * This module intentionally does not import `./db`: callers pass the pool or the
 * transaction they already hold, so incident creation stays transactional and unit
 * tests can load it without `DATABASE_URL`.
 *
 * Every enqueued `payload_summary` passes through the redaction pipeline before it is
 * stored, and `dedup_key` feeds the partial unique index on
 * notification_deliveries(channel_id, dedup_key) WHERE status IN ('pending','running','sent'),
 * so alert floods cannot spam a channel while a matching delivery is outstanding.
 */

export type NotificationEnqueueEvent = {
  eventType: NotificationEventType;
  incidentId?: string | null;
  /** Bounded deduplication/cooldown key, unique per logical alert (e.g. `threshold_breach:<incidentId>`). */
  dedupKey: string;
  /** Human-readable, will be redacted before storage; never store raw secrets here. */
  payloadSummary: string;
};

/**
 * Inserts one pending delivery per enabled channel subscribed to `eventType`.
 * Returns the number of rows actually inserted (duplicates are silently skipped).
 */
export async function enqueueNotificationDeliveries(
  executor: SQL,
  event: NotificationEnqueueEvent,
): Promise<number> {
  if (!event.dedupKey || event.dedupKey.length > 200) {
    throw new Error("dedup_key must be 1-200 characters");
  }
  const summary = redactNotificationText(event.payloadSummary);
  const rows = await executor<{ id: string }[]>`INSERT INTO notification_deliveries(
      channel_id,incident_id,event_type,dedup_key,payload_summary
    )
    SELECT id,${event.incidentId ?? null},${event.eventType},${event.dedupKey},${summary}
    FROM notification_channels
    WHERE enabled AND ${event.eventType} = ANY(event_types)
    ON CONFLICT (channel_id, dedup_key) WHERE status IN ('pending','running','sent') DO NOTHING
    RETURNING id`;
  return rows.length;
}

/** Enqueues notifications for a freshly created incident; call inside the incident's transaction. */
export async function enqueueIncidentNotifications(
  executor: SQL,
  incidentId: string,
  category: string,
  title: string,
): Promise<number> {
  const eventType = eventTypeForIncidentCategory(category);
  return enqueueNotificationDeliveries(executor, {
    eventType,
    incidentId,
    dedupKey: `${eventType}:${incidentId}`,
    payloadSummary: title,
  });
}

/** Dedup key for endpoint-down flapping: at most one alert per monitor per UTC day. */
export function endpointDownDedupKey(monitorId: string, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `endpoint_down:${monitorId}:${day}`;
}

// ---------------------------------------------------------------------------
// Hub-level security alert notifications (security_alert event type)
// ---------------------------------------------------------------------------

/** Default cooldown bucket for Hub-level security alert dedup (matches the escalation default). */
export const SECURITY_ALERT_DEDUP_COOLDOWN_SECONDS = 900;
/** Hard bound from the notification_deliveries.dedup_key CHECK constraint. */
const DEDUP_KEY_MAX_CHARS = 200;
/** Segments are sanitized to this alphabet so keys stay readable and separator-safe. */
const DEDUP_SEGMENT_UNSAFE = /[^A-Za-z0-9._-]+/g;

function dedupSegment(value: string, max: number): string {
  return value.replace(DEDUP_SEGMENT_UNSAFE, "_").slice(0, max);
}

/**
 * Rule-name segment: bounded to 64 chars; when truncation would merge distinct rule
 * names, an 8-char SHA-256 suffix of the FULL name keeps them distinguishable.
 */
function ruleNameSegment(ruleName: string): string {
  const sanitized = ruleName.replace(DEDUP_SEGMENT_UNSAFE, "_");
  if (sanitized.length <= 64) return sanitized;
  const digest = new Bun.CryptoHasher("sha256").update(ruleName).digest("hex").slice(0, 8);
  return `${sanitized.slice(0, 55)}~${digest}`;
}

/**
 * Cooldown-bucketed dedup key for Hub-level security alerts: at most one outstanding
 * notification per (source, category, rule_name, src_ip) per cooldown bucket, so an
 * auth-failure storm cannot spam channels while still re-notifying after the cooldown
 * rolls over. `cooldownSeconds <= 0` disables bucketing (the exact timestamp is used,
 * so every event gets its own key). The key never exceeds the 200-char dedup_key bound.
 */
export function hubSecurityAlertDedupKey(
  source: string,
  category: string,
  ruleName: string,
  srcIp: string | null,
  now: Date = new Date(),
  cooldownSeconds: number = SECURITY_ALERT_DEDUP_COOLDOWN_SECONDS,
): string {
  const cooldownMs = Number.isFinite(cooldownSeconds) && cooldownSeconds > 0 ? Math.trunc(cooldownSeconds) * 1000 : 0;
  const bucket = cooldownMs > 0 ? Math.floor(now.getTime() / cooldownMs) : now.getTime();
  const key = [
    "security_alert",
    dedupSegment(source, 24),
    dedupSegment(category, 24),
    ruleNameSegment(ruleName),
    srcIp === null || srcIp === "" ? "-" : dedupSegment(srcIp, 45),
    String(bucket),
  ].join(":");
  if (key.length <= DEDUP_KEY_MAX_CHARS) return key;
  // Defensive only: hash the tail so distinct inputs stay distinct within the bound.
  const digest = new Bun.CryptoHasher("sha256").update(key).digest("hex").slice(0, 16);
  return `${key.slice(0, DEDUP_KEY_MAX_CHARS - 17)}~${digest}`;
}

/** Input for one Hub-level security alert notification (measured signal, already redacted). */
export type HubSecurityAlertInput = {
  source: SecurityEventSource;
  category: SecurityEventCategory;
  ruleName: string;
  srcIp: string | null;
  /** Effective severity (after any auth-failure burst promotion). */
  severity: SecuritySeverity;
  /** Stored, already-redacted event summary. */
  summary: string;
  /** Security event UUID, included in the payload for operator traceability. */
  eventId?: string;
  now?: Date;
  cooldownSeconds?: number;
  /** When true, the outbound payload redacts srcIp; the dedup key still uses the raw value. */
  redactPii?: boolean;
};

/** Payload-safe source IP: raw when PII redaction is off, otherwise the IP placeholder. */
function payloadSrcIp(srcIp: string | null, redactPii: boolean): string | null {
  if (srcIp === null || srcIp === "") return srcIp;
  if (!redactPii) return srcIp;
  return redactText(srcIp, { redactIp: true }).text;
}

/**
 * Enqueues `security_alert` deliveries for a Hub-level (agent_id IS NULL) high/critical
 * security event — these events never open host incidents, so without this hook
 * operators would never be paged for them. FAIL-SAFE: never throws; a notification
 * glitch must not break the auth/ingest path that recorded the event (returns 0).
 */
export async function enqueueHubSecurityAlertNotification(
  executor: SQL,
  input: HubSecurityAlertInput,
): Promise<number> {
  try {
    const dedupKey = hubSecurityAlertDedupKey(
      input.source,
      input.category,
      input.ruleName,
      input.srcIp,
      input.now ?? new Date(),
      input.cooldownSeconds ?? SECURITY_ALERT_DEDUP_COOLDOWN_SECONDS,
    );
    // redactNotificationText re-redacts and hard-caps at 1000 chars (the payload_summary
    // CHECK bound), so the composed summary can never violate the constraint.
    const displaySrcIp = payloadSrcIp(input.srcIp, input.redactPii === true);
    const payloadSummary = [
      `Security alert (${input.severity}) [${input.source}/${input.category}]`,
      `rule=${input.ruleName}`,
      displaySrcIp !== null && displaySrcIp !== "" ? `src=${displaySrcIp}` : null,
      input.eventId ? `event=${input.eventId}` : null,
      input.summary,
    ]
      .filter((part): part is string => part !== null)
      .join(" ");
    return await enqueueNotificationDeliveries(executor, {
      eventType: "security_alert",
      incidentId: null,
      dedupKey,
      payloadSummary,
    });
  } catch (error) {
    console.error("hub security alert notification enqueue failed", error);
    return 0;
  }
}
