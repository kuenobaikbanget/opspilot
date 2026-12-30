/**
 * Outbound alert notification contract shared by Hub, Worker and Web (Phase 5, PR 2).
 *
 * Channels deliver incidents/events to operator-owned HTTPS webhooks. The webhook URL
 * (which usually embeds a secret token in its path) is stored only as an AES-256-GCM
 * envelope server-side; API DTOs carry `targetHost` (the URL hostname) instead, so the
 * stored URL is never re-displayed or returned. SSRF/egress policy (HTTPS-only, public
 * destinations only) is enforced server-side in packages/ai, never here.
 */

export const NOTIFICATION_CHANNEL_KINDS = ["webhook", "slack", "discord"] as const;
export type NotificationChannelKind = (typeof NOTIFICATION_CHANNEL_KINDS)[number];

/** Event types a channel can subscribe to; `channel_test` is reserved for synthetic tests. */
export const NOTIFICATION_EVENT_TYPES = [
  "threshold_breach",
  "config_drift",
  "endpoint_down",
  "incident_created",
  "channel_test",
  "security_alert",
] as const;
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

export const NOTIFICATION_CHANNEL_NAME_MAX = 80;
export const NOTIFICATION_TARGET_URL_MAX = 2048;
export const NOTIFICATION_EVENT_TYPES_MAX = 8;
export const NOTIFICATION_CHANNEL_LIMIT = 25;

export type NotificationChannel = {
  id: string;
  name: string;
  kind: NotificationChannelKind;
  enabled: boolean;
  /** Non-secret display label (URL hostname). Never the URL, never the ciphertext. */
  targetHost: string;
  eventTypes: NotificationEventType[];
  lastTestStatus: "queued" | "running" | "sent" | "failed" | null;
  lastTestAt: string | null;
  lastTestErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateNotificationChannelRequest = {
  name: string;
  kind: NotificationChannelKind;
  targetUrl: string;
  eventTypes: NotificationEventType[];
  enabled?: boolean;
};
export type UpdateNotificationChannelRequest = Partial<CreateNotificationChannelRequest>;

export type NotificationDeliveryStatus = "pending" | "running" | "sent" | "failed";

export type NotificationDelivery = {
  id: string;
  channelId: string;
  channelName: string;
  channelKind: NotificationChannelKind;
  incidentId: string | null;
  eventType: NotificationEventType;
  dedupKey: string;
  /** Redacted, non-secret summary; the full payload is never stored or returned. */
  payloadSummary: string;
  status: NotificationDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastHttpStatus: number | null;
  lastErrorCode: string | null;
  createdAt: string;
  sentAt: string | null;
};

export function isNotificationChannelKind(value: unknown): value is NotificationChannelKind {
  return (NOTIFICATION_CHANNEL_KINDS as readonly unknown[]).includes(value);
}

export function isNotificationEventType(value: unknown): value is NotificationEventType {
  return (NOTIFICATION_EVENT_TYPES as readonly unknown[]).includes(value);
}

export function isNotificationDeliveryStatus(value: unknown): value is NotificationDeliveryStatus {
  return value === "pending" || value === "running" || value === "sent" || value === "failed";
}

function requestObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

/** Validates a deduplicated 1..8 element event-type array; returns null on any violation. */
export function parseNotificationEventTypes(value: unknown): NotificationEventType[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > NOTIFICATION_EVENT_TYPES_MAX) return null;
  const parsed: NotificationEventType[] = [];
  for (const item of value) {
    if (!isNotificationEventType(item) || parsed.includes(item)) return null;
    parsed.push(item);
  }
  return parsed;
}

const channelFields = ["name", "kind", "targetUrl", "eventTypes", "enabled"] as const;

/** Strict structural validation for channel updates; server-side URL policy is applied separately. */
export function parseUpdateNotificationChannelRequest(value: unknown): UpdateNotificationChannelRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !(channelFields as readonly string[]).includes(key))) return null;
  const result: UpdateNotificationChannelRequest = {};
  for (const key of channelFields) {
    if (!Object.hasOwn(value, key)) continue;
    const input = value[key];
    if (key === "enabled") {
      if (typeof input !== "boolean") return null;
      result.enabled = input;
    } else if (key === "kind") {
      if (!isNotificationChannelKind(input)) return null;
      result.kind = input;
    } else if (key === "eventTypes") {
      const parsed = parseNotificationEventTypes(input);
      if (!parsed) return null;
      result.eventTypes = parsed;
    } else {
      const max = key === "name" ? NOTIFICATION_CHANNEL_NAME_MAX : NOTIFICATION_TARGET_URL_MAX;
      const parsed = trimmedString(input, max);
      // Webhook URLs commonly carry a secret token in the path: no whitespace/control chars.
      if (parsed === null || (key === "targetUrl" && /[\s\p{Cc}]/u.test(parsed))) return null;
      result[key] = parsed;
    }
  }
  return result;
}

export function parseCreateNotificationChannelRequest(value: unknown): CreateNotificationChannelRequest | null {
  const parsed = parseUpdateNotificationChannelRequest(value);
  if (!parsed || !["name", "kind", "targetUrl", "eventTypes"].every((key) => Object.hasOwn(parsed, key))) return null;
  return parsed as CreateNotificationChannelRequest;
}

/**
 * Maps an incident category to the notification event type used for enqueueing.
 * Security-event escalations open incidents with category `security_<category>`
 * (see apps/hub/src/security.ts); any `security_*` category routes to
 * `security_alert` so channels subscribed to measured security signals are notified.
 */
export function eventTypeForIncidentCategory(category: string): NotificationEventType {
  if (category === "cpu" || category === "memory" || category === "disk") return "threshold_breach";
  if (category === "config_drift") return "config_drift";
  if (category.startsWith("security_")) return "security_alert";
  return "incident_created";
}
