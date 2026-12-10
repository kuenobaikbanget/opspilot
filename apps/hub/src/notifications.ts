import type { SQL } from "bun";
import {
  NOTIFICATION_CHANNEL_LIMIT,
  parseCreateNotificationChannelRequest,
  parseUpdateNotificationChannelRequest,
  isNotificationDeliveryStatus,
  type NotificationChannel,
  type NotificationDelivery,
  type NotificationEventType,
} from "@opspilot/contracts";
import { LIST_MAX_LIMIT, parseListQuery } from "@opspilot/contracts/host-lifecycle";
import {
  decryptEnvelope,
  encryptEnvelope,
  ProviderCredentialError,
  readProviderMasterKey,
} from "@opspilot/ai/credentials";
import {
  notificationChannelAad,
  notificationTargetHost,
  redactNotificationText,
  validateNotificationTargetUrl,
} from "@opspilot/ai/notifications";
import { audit, db } from "./db";
import { aiOrigin, apiError, invalid, j, jsonBody, urlUUID } from "./http";

/**
 * Admin HTTP for outbound alert notification channels and deliveries (Phase 5, PR 2).
 * Called only behind the shared guards in index.ts: admin session (`authenticateRequest`),
 * exact ALLOWED_ORIGIN on state-changing requests, CSRF header, and the admin-write
 * rate limiter (plus a dedicated limiter on the test route).
 *
 * Secret handling: the webhook URL is stored only as an AES-256-GCM envelope AAD-bound
 * to the channel id. No route, DTO, audit event or log ever contains the plaintext URL
 * or the ciphertext; the UI and audits only ever see `target_host` (the URL hostname).
 */

const channelAad = notificationChannelAad;

type ChannelRow = {
  id: string;
  name: string;
  kind: "webhook" | "slack" | "discord";
  enabled: boolean;
  target_ciphertext: string;
  target_host: string;
  event_types: string[];
  last_test_status: "queued" | "running" | "sent" | "failed" | null;
  last_test_at: Date | null;
  last_test_error_code: string | null;
  created_at: Date;
  updated_at: Date;
};

type DeliveryRow = {
  id: string;
  channel_id: string;
  channel_name: string;
  channel_kind: "webhook" | "slack" | "discord";
  incident_id: string | null;
  event_type: string;
  dedup_key: string;
  payload_summary: string;
  status: "pending" | "running" | "sent" | "failed";
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  next_attempt_at: Date | null;
  last_http_status: number | null;
  last_error_code: string | null;
  created_at: Date;
  sent_at: Date | null;
};

/** Public DTO: never includes target_ciphertext or the plaintext webhook URL. */
function channelDto(row: ChannelRow): NotificationChannel {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled,
    targetHost: row.target_host,
    eventTypes: row.event_types as NotificationChannel["eventTypes"],
    lastTestStatus: row.last_test_status,
    lastTestAt: row.last_test_at?.toISOString() ?? null,
    lastTestErrorCode: row.last_test_error_code,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function deliveryDto(row: DeliveryRow): NotificationDelivery {
  return {
    id: row.id,
    channelId: row.channel_id,
    channelName: row.channel_name,
    channelKind: row.channel_kind,
    incidentId: row.incident_id,
    eventType: row.event_type as NotificationDelivery["eventType"],
    dedupKey: row.dedup_key,
    payloadSummary: row.payload_summary,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at?.toISOString() ?? null,
    lastHttpStatus: row.last_http_status,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at.toISOString(),
    sentAt: row.sent_at?.toISOString() ?? null,
  };
}

/** Channel mutations are serialized so concurrent creates cannot exceed the channel limit. */
const CHANNEL_LOCK = 73460714;

// Event types come from a fixed allowlist (contract parser), so a Postgres array literal is safe to bind.
const eventTypesLiteral = (eventTypes: readonly string[]) => `{${eventTypes.join(",")}}`;

/** Called only behind the shared admin authentication guard. */
export async function notificationRoutes(req: Request, path: string, method: string): Promise<Response | null> {
  const collection = path === "/api/notifications/channels";
  const member = path.match(/^\/api\/notifications\/channels\/([^/]+)(\/test)?$/);
  const deliveries = path === "/api/notifications/deliveries";

  if (collection && method === "GET") {
    const rows = await db<ChannelRow[]>`SELECT id,name,kind,enabled,target_host,event_types,last_test_status,last_test_at,last_test_error_code,created_at,updated_at
      FROM notification_channels ORDER BY created_at,id LIMIT 100`;
    return j({ channels: rows.map(channelDto), encryptionConfigured: readProviderMasterKey(process.env) !== null });
  }

  if (deliveries && method === "GET") {
    const params = new URL(req.url).searchParams;
    const page = parseListQuery(params);
    if (!page) return apiError(`limit must be an integer between 1 and ${LIST_MAX_LIMIT} and offset a non-negative integer`, "invalid_request");
    const channelId = params.get("channelId");
    if (channelId !== null && !urlUUID(channelId)) return apiError("Invalid channelId", "invalid_request");
    const status = params.get("status");
    if (status !== null && !isNotificationDeliveryStatus(status)) return apiError("Invalid status filter", "invalid_request");
    const rows = await db<DeliveryRow[]>`SELECT d.id,d.channel_id,c.name AS channel_name,c.kind AS channel_kind,d.incident_id,d.event_type,d.dedup_key,d.payload_summary,
        d.status,d.attempts,d.max_attempts,d.lease_owner,d.lease_expires_at,d.next_attempt_at,d.last_http_status,d.last_error_code,d.created_at,d.sent_at
      FROM notification_deliveries d JOIN notification_channels c ON c.id=d.channel_id
      WHERE (${channelId ?? null}::uuid IS NULL OR d.channel_id=${channelId ?? null})
        AND (${status ?? null}::text IS NULL OR d.status=${status ?? null})
      ORDER BY d.created_at DESC LIMIT ${page.limit} OFFSET ${page.offset}`;
    return j({ deliveries: rows.map(deliveryDto) });
  }

  if (!collection && !member) return null;
  if (!((collection && method === "POST") || (member && !member[2] && (method === "PATCH" || method === "DELETE")) ||
      (member && member[2] && method === "POST"))) return null;

  // Exact-origin enforcement on top of the router-wide check (defense in depth for writes).
  const forbidden = aiOrigin(req);
  if (forbidden) return forbidden;
  if (member && !urlUUID(member[1])) return apiError("Invalid channel id", "invalid_request");
  const masterKey = readProviderMasterKey(process.env);
  if (!masterKey) return apiError("Notification encryption is unavailable", "credential_unavailable", 503);

  try {
    if (collection && method === "POST") {
      const data = parseCreateNotificationChannelRequest(await jsonBody(req));
      if (!data) return apiError("Invalid channel request", "invalid_request");
      // SSRF policy: HTTPS-only, public destinations only; loopback/private/metadata rejected.
      const targetUrl = validateNotificationTargetUrl(data.targetUrl);
      if (!targetUrl) return apiError("targetUrl must be a public HTTPS URL without credentials, query or fragment", "invalid_target", 400);
      const id = crypto.randomUUID();
      const ciphertext = encryptEnvelope(channelAad(id), targetUrl, masterKey);
      return await db.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${CHANNEL_LOCK})`;
        const [count] = await tx<{ count: number }[]>`SELECT COUNT(*)::integer AS count FROM notification_channels`;
        if (count.count >= NOTIFICATION_CHANNEL_LIMIT) return apiError("Channel limit reached", "channel_limit", 409);
        const [row] = await tx<ChannelRow[]>`INSERT INTO notification_channels(id,name,kind,enabled,target_ciphertext,target_host,event_types)
          VALUES(${id},${data.name},${data.kind},${data.enabled ?? true},${ciphertext},${notificationTargetHost(targetUrl)},${eventTypesLiteral(data.eventTypes)}::text[])
          RETURNING id,name,kind,enabled,target_host,event_types,last_test_status,last_test_at,last_test_error_code,created_at,updated_at`;
        await audit("notification.channel.created", id, {
          name: row.name, kind: row.kind, targetHost: row.target_host, eventTypes: row.event_types, enabled: row.enabled,
        }, tx);
        return j({ channel: channelDto(row) }, 201);
      });
    }

    const id = member![1].toLowerCase();

    if (method === "DELETE") {
      if (req.body !== null) {
        const data = await jsonBody(req);
        if (Object.keys(data).length) return apiError("Invalid channel delete request", "invalid_request");
      }
      return await db.begin(async (tx) => {
        const [row] = await tx<ChannelRow[]>`SELECT * FROM notification_channels WHERE id=${id} FOR UPDATE`;
        if (!row) return apiError("Channel not found", "channel_unavailable", 404);
        await tx`DELETE FROM notification_channels WHERE id=${id}`;
        await audit("notification.channel.deleted", id, { name: row.name, kind: row.kind, targetHost: row.target_host }, tx);
        return j({ ok: true });
      });
    }

    if (method === "PATCH") {
      const data = parseUpdateNotificationChannelRequest(await jsonBody(req));
      if (!data) return apiError("Invalid channel request", "invalid_request");
      let nextTargetUrl: string | null = null;
      if (data.targetUrl !== undefined) {
        nextTargetUrl = validateNotificationTargetUrl(data.targetUrl);
        if (!nextTargetUrl) return apiError("targetUrl must be a public HTTPS URL without credentials, query or fragment", "invalid_target", 400);
      }
      return await db.begin(async (tx) => {
        const [row] = await tx<ChannelRow[]>`SELECT * FROM notification_channels WHERE id=${id} FOR UPDATE`;
        if (!row) return apiError("Channel not found", "channel_unavailable", 404);
        const name = data.name ?? row.name;
        const kind = data.kind ?? row.kind;
        const enabled = data.enabled ?? row.enabled;
        const eventTypes = data.eventTypes ?? (row.event_types as NotificationEventType[]);
        const ciphertext = nextTargetUrl === null ? row.target_ciphertext : encryptEnvelope(channelAad(id), nextTargetUrl, masterKey);
        const targetHost = nextTargetUrl === null ? row.target_host : notificationTargetHost(nextTargetUrl);
        const changedFields = [
          ...(name !== row.name ? ["name"] : []),
          ...(kind !== row.kind ? ["kind"] : []),
          ...(enabled !== row.enabled ? ["enabled"] : []),
          ...(data.eventTypes !== undefined && data.eventTypes.join(",") !== row.event_types.join(",") ? ["eventTypes"] : []),
          ...(nextTargetUrl !== null ? ["targetUrl"] : []),
        ];
        if (!changedFields.length) return j({ channel: channelDto(row) });
        const [updated] = await tx<ChannelRow[]>`UPDATE notification_channels SET name=${name},kind=${kind},enabled=${enabled},
          event_types=${eventTypesLiteral(eventTypes)}::text[],target_ciphertext=${ciphertext},target_host=${targetHost},
          last_test_status=NULL,last_test_at=NULL,last_test_error_code=NULL,updated_at=NOW()
          WHERE id=${id} RETURNING *`;
        // The audit records field names and the non-secret host only — never the URL.
        await audit("notification.channel.updated", id, { name: updated.name, kind: updated.kind, targetHost: updated.target_host, changedFields }, tx);
        return j({ channel: channelDto(updated) });
      });
    }

    // POST /api/notifications/channels/:id/test — queue a bounded synthetic test delivery.
    const data = await jsonBody(req);
    if (Object.keys(data).length) return apiError("Invalid channel test request", "invalid_request");
    return await db.begin(async (tx) => {
      const [row] = await tx<ChannelRow[]>`SELECT * FROM notification_channels WHERE id=${id} FOR UPDATE`;
      if (!row) return apiError("Channel not found", "channel_unavailable", 404);
      if (!row.enabled) return apiError("Channel is disabled", "channel_disabled", 409);
      try {
        decryptEnvelope(channelAad(id), row.target_ciphertext, masterKey);
      } catch (error) {
        if (error instanceof ProviderCredentialError) {
          return apiError("Notification encryption is unavailable", "credential_unavailable", 503);
        }
        throw error;
      }
      const active = await tx<{ id: string }[]>`SELECT id FROM notification_deliveries
        WHERE channel_id=${id} AND event_type='channel_test' AND status IN ('pending','running')
        LIMIT 1`;
      if (active.length) return apiError("A channel test is already queued", "test_in_progress", 409);
      const deliveryId = crypto.randomUUID();
      const summary = redactNotificationText(`Synthetic channel test for ${row.name} (${row.kind})`);
      await tx`INSERT INTO notification_deliveries(
          id,channel_id,event_type,dedup_key,payload_summary
        ) VALUES(${deliveryId},${id},'channel_test',${`channel_test:${id}:${deliveryId}`},${summary})`;
      await tx`UPDATE notification_channels SET last_test_status='queued',last_test_at=NOW(),last_test_error_code=NULL WHERE id=${id}`;
      await audit("notification.test_queued", id, { kind: row.kind, targetHost: row.target_host, deliveryId }, tx);
      return j({ id: deliveryId, channelId: id, status: "queued" }, 202);
    });
  } catch (error) {
    if (error instanceof ProviderCredentialError) {
      return apiError("Notification encryption is unavailable", "credential_unavailable", 503);
    }
    throw error;
  }
}
