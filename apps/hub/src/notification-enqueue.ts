import type { SQL } from "bun";
import { redactNotificationText } from "@opspilot/ai/notifications";
import { eventTypeForIncidentCategory, type NotificationEventType } from "@opspilot/contracts";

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
