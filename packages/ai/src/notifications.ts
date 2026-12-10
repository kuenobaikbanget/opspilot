import { lookup } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { NOTIFICATION_TARGET_URL_MAX, type NotificationChannelKind, type NotificationEventType } from "@opspilot/contracts";
import { bindingAad, ProviderCredentialError } from "./credentials";
import { resolvePinnedAddress, validateEndpointTargetUrl, type PinnedAddress } from "./egress";
import { redactText, redactValue } from "./redaction";

/**
 * Outbound alert notification egress (Phase 5, PR 2).
 *
 * Every delivery goes through the same SSRF defenses as provider/endpoint egress:
 * HTTPS-only public targets (no loopback/private/link-local/metadata, IPv4 and IPv6
 * including mapped forms), DNS resolved once with every answer validated, the socket
 * pinned to one validated address (DNS-rebinding defense), no redirects, strict
 * timeouts and response-size bounds, TLS verification always on
 * (NODE_TLS_REJECT_UNAUTHORIZED=0 fails closed). There is no generic URL-fetch tool:
 * this transport is only ever called with stored, admin-configured channel targets.
 *
 * All incident/message text passes through the redaction pipeline before egress, so
 * secrets embedded in titles or summaries never leave the host.
 */

export const NOTIFICATION_TOTAL_TIMEOUT_MS = 10_000;
export const NOTIFICATION_CONNECT_TIMEOUT_MS = 5_000;
export const NOTIFICATION_MAX_HEADER_BYTES = 16 * 1024;
/** Response bodies are never stored; reads stop after this cap. */
export const NOTIFICATION_MAX_RESPONSE_BYTES = 64 * 1024;
/** Outbound payloads are small; anything larger is truncated before serialization. */
export const NOTIFICATION_MAX_PAYLOAD_BYTES = 16 * 1024;
export const NOTIFICATION_TITLE_MAX = 200;
export const NOTIFICATION_SUMMARY_MAX = 1000;

export type NotificationDeliveryErrorCode =
  | "invalid_endpoint" | "endpoint_not_public" | "dns_failed" | "timeout"
  | "response_too_large" | "payload_too_large" | "redirect_not_allowed" | "http_error" | "network"
  | "tls_verification_disabled" | "unsafe_configuration";

const messages: Record<NotificationDeliveryErrorCode, string> = {
  invalid_endpoint: "Invalid notification target URL.",
  endpoint_not_public: "Notification target must use public HTTPS.",
  dns_failed: "Notification target DNS resolution failed.",
  timeout: "Notification delivery timed out.",
  response_too_large: "Notification response exceeded the size limit.",
  payload_too_large: "Notification payload exceeded the size limit.",
  redirect_not_allowed: "Notification target redirects are not allowed.",
  http_error: "Notification target returned an HTTP error.",
  network: "Notification delivery connection failed.",
  tls_verification_disabled: "TLS verification is disabled; refusing to send.",
  unsafe_configuration: "Unsafe notification transport configuration.",
};

/** Contains only allowlisted information; never retain upstream exceptions or bodies. */
export class NotificationDeliveryError extends Error {
  constructor(public readonly code: NotificationDeliveryErrorCode, public readonly httpStatus?: number) {
    super(messages[code]);
    this.name = "NotificationDeliveryError";
  }
}

/** One notification event headed outbound. All text is redacted again before serialization. */
export type NotificationEvent = {
  eventType: NotificationEventType;
  title: string;
  summary: string;
  incidentId?: string | null;
  hostname?: string | null;
  occurredAt: string;
};

export type NotificationPayload = Record<string, unknown>;

/**
 * Validates an operator-supplied notification webhook URL against the SSRF/egress
 * policy. Stricter than endpoint monitors: HTTPS-only (webhooks are always HTTPS),
 * no credentials/fragment/query, public IP literals only, bounded length.
 */
export function validateNotificationTargetUrl(
  raw: string,
  options: { allowLoopback?: boolean } = {},
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > NOTIFICATION_TARGET_URL_MAX) return null;
  const normalized = validateEndpointTargetUrl(trimmed, { allowLoopbackMock: options.allowLoopback === true });
  if (!normalized) return null;
  const parsed = new URL(normalized);
  if (parsed.protocol !== "https:") return null;
  return parsed.toString();
}

/** Display-safe host label for storage in `target_host`, audits and UI. */
export function notificationTargetHost(url: string): string {
  return new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

/** AAD domain separating notification-channel envelopes from provider-key envelopes. */
export const NOTIFICATION_CHANNEL_AAD_DOMAIN = "notification-channel";

/**
 * AAD binding for a stored channel webhook URL: `opspilot:notification-channel:v1:<id>`.
 * A channel envelope can never be opened under the provider-key domain (or another id).
 */
export function notificationChannelAad(channelId: string): Buffer {
  try {
    return bindingAad(NOTIFICATION_CHANNEL_AAD_DOMAIN, channelId);
  } catch (error) {
    if (error instanceof ProviderCredentialError) throw error;
    throw new ProviderCredentialError();
  }
}

function boundedText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

/**
 * Builds the outbound JSON body for one event in the channel's native format:
 * generic JSON for `webhook`, Slack webhook JSON for `slack`, Discord webhook JSON
 * for `discord`. Every string passes through the redaction pipeline (defense in
 * depth — callers also redact before enqueueing), and the serialized payload is
 * bounded to NOTIFICATION_MAX_PAYLOAD_BYTES.
 */
export function buildNotificationPayload(kind: NotificationChannelKind, event: NotificationEvent): NotificationPayload {
  // Defense in depth: the event object is redacted wholesale before formatting, so a
  // secret embedded in any field cannot reach the wire even if the caller forgot.
  const clean = redactValue({
    eventType: event.eventType,
    title: boundedText(event.title, NOTIFICATION_TITLE_MAX),
    summary: boundedText(event.summary, NOTIFICATION_SUMMARY_MAX),
    incidentId: event.incidentId ?? null,
    hostname: event.hostname ?? null,
    occurredAt: event.occurredAt,
  }).value as Record<string, unknown>;
  const title = String(clean.title);
  const summary = String(clean.summary);
  const meta = [
    `event: ${String(clean.eventType)}`,
    clean.incidentId ? `incident: ${String(clean.incidentId)}` : null,
    clean.hostname ? `host: ${String(clean.hostname)}` : null,
    `at: ${String(clean.occurredAt)}`,
  ].filter(Boolean).join(" · ");

  if (kind === "slack") {
    return {
      text: `[${String(clean.eventType)}] ${title}`,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `*${title}*` } },
        { type: "section", text: { type: "mrkdwn", text: summary } },
        { type: "context", elements: [{ type: "mrkdwn", text: meta }] },
      ],
    };
  }
  if (kind === "discord") {
    return {
      content: `**[${String(clean.eventType)}]** ${title}`,
      embeds: [{
        title,
        description: summary,
        color: 15158332,
        fields: [{ name: "Details", value: meta, inline: false }],
        timestamp: String(clean.occurredAt),
      }],
    };
  }
  return {
    type: "opspilot.notification",
    version: 1,
    event: clean.eventType,
    title,
    summary,
    incident_id: clean.incidentId ?? null,
    hostname: clean.hostname ?? null,
    occurred_at: clean.occurredAt,
  };
}

/** Serializes a payload, enforcing the outbound size bound (summary is shortened first). */
export function serializeNotificationPayload(payload: NotificationPayload): string {
  let body = JSON.stringify(payload);
  if (body.length > NOTIFICATION_MAX_PAYLOAD_BYTES) {
    const summary = payload.summary ?? (payload.embeds as { description?: string }[] | undefined)?.[0]?.description;
    if (typeof summary === "string" && summary.length > 200) {
      const trimmed = { ...payload };
      if (typeof trimmed.summary === "string") trimmed.summary = `${summary.slice(0, 200)}…`;
      if (Array.isArray(trimmed.embeds)) trimmed.embeds = [{ ...(trimmed.embeds[0] as object), description: `${summary.slice(0, 200)}…` }];
      body = JSON.stringify(trimmed);
    }
    if (body.length > NOTIFICATION_MAX_PAYLOAD_BYTES) {
      throw new NotificationDeliveryError("payload_too_large");
    }
  }
  return body;
}

export type NotificationDeliver = (
  targetUrl: string,
  kind: NotificationChannelKind,
  event: NotificationEvent,
) => Promise<{ httpStatus: number }>;

export type NotificationDeliveryDeps = {
  resolve?: typeof lookup;
  request?: typeof request;
  totalTimeoutMs?: number;
  connectTimeoutMs?: number;
};

/** Injection exists only in code for isolated tests; never via runtime configuration. */
export function createNotificationDelivery(deps: NotificationDeliveryDeps = {}): NotificationDeliver {
  const resolve = deps.resolve ?? lookup;
  const send = deps.request ?? request;
  const totalTimeoutMs = deps.totalTimeoutMs ?? NOTIFICATION_TOTAL_TIMEOUT_MS;
  const connectTimeoutMs = deps.connectTimeoutMs ?? NOTIFICATION_CONNECT_TIMEOUT_MS;

  return (targetUrl, kind, event) => {
    const { promise, resolve: done, reject } = Promise.withResolvers<{ httpStatus: number }>();
    // TLS verification must never be disabled through the environment: fail closed.
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
      reject(new NotificationDeliveryError("tls_verification_disabled"));
      return promise;
    }
    let req: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    let connectTimer: NodeJS.Timeout | undefined;
    let finished = false;
    const totalTimer = setTimeout(() => finish(new NotificationDeliveryError("timeout")), totalTimeoutMs);
    const finish = (error?: NotificationDeliveryError, value?: { httpStatus: number }) => {
      if (finished) return;
      finished = true;
      clearTimeout(totalTimer);
      clearTimeout(connectTimer);
      if (error) {
        response?.destroy();
        req?.destroy();
        reject(error);
      } else {
        done(value!);
      }
    };
    void (async () => {
      try {
        const normalized = validateNotificationTargetUrl(targetUrl);
        if (!normalized) throw new NotificationDeliveryError("invalid_endpoint");
        const url = new URL(normalized);
        const hostname = url.hostname.replace(/^\[|\]$/g, "");
        // Re-validate the host and pin the socket to one DNS answer that passed the
        // public-address policy for every answer (DNS-rebinding defense).
        let pinned: PinnedAddress;
        if (isIP(hostname)) {
          // IP literals were already classified by validateNotificationTargetUrl above.
          pinned = { address: hostname, family: isIP(hostname) === 6 ? 6 : 4 };
        } else {
          const resolved = await resolvePinnedAddress(hostname, resolve);
          if (!resolved) throw new NotificationDeliveryError("dns_failed");
          pinned = resolved;
        }
        if (finished) return;
        const payload = serializeNotificationPayload(buildNotificationPayload(kind, event));
        const options: RequestOptions & { autoSelectFamily: false } = {
          method: "POST",
          agent: false,
          family: pinned.family,
          autoSelectFamily: false,
          rejectUnauthorized: true,
          servername: isIP(hostname) ? "" : hostname,
          maxHeaderSize: NOTIFICATION_MAX_HEADER_BYTES,
          lookup: (_host, lookupOptions, callback) => {
            if (typeof lookupOptions === "object" && lookupOptions.all) callback(null, [pinned]);
            else callback(null, pinned.address, pinned.family);
          },
          headers: {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Accept-Encoding": "identity",
            "User-Agent": "opspilot-notifications/1.0",
            "Content-Length": Buffer.byteLength(payload),
          },
        };
        req = send(url, options, (res) => {
          response = res;
          const status = res.statusCode || 0;
          // Webhook deliveries never follow redirects; a 3xx is a policy failure.
          if (status >= 300 && status < 400) { finish(new NotificationDeliveryError("redirect_not_allowed", status)); return; }
          if (status < 200 || status >= 300) { finish(new NotificationDeliveryError("http_error", status)); return; }
          const encoding = res.headers["content-encoding"];
          if (encoding && encoding.toLowerCase() !== "identity") { finish(new NotificationDeliveryError("network")); return; }
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            if (finished) return;
            size += chunk.length;
            if (size > NOTIFICATION_MAX_RESPONSE_BYTES) finish(new NotificationDeliveryError("response_too_large", status));
          });
          res.on("end", () => finish(undefined, { httpStatus: status }));
          res.on("aborted", () => finish(new NotificationDeliveryError("network", status)));
          res.on("error", () => finish(new NotificationDeliveryError("network", status)));
        });
        req.on("socket", (socket) => {
          connectTimer = setTimeout(() => finish(new NotificationDeliveryError("timeout")), connectTimeoutMs);
          socket.once("secureConnect", () => clearTimeout(connectTimer));
        });
        req.on("error", (error: NodeJS.ErrnoException) => finish(new NotificationDeliveryError(
          error.code === "HPE_HEADER_OVERFLOW" ? "response_too_large" : "network",
        )));
        req.end(payload);
      } catch (error) {
        finish(error instanceof NotificationDeliveryError ? error : new NotificationDeliveryError("network"));
      }
    })();
    return promise;
  };
}

export const deliverNotification: NotificationDeliver = createNotificationDelivery();

/**
 * Conservative retry policy: only transient failures (timeouts, network/DNS, HTTP 429
 * and 5xx) are retried with backoff; deterministic failures (blocked targets, 4xx,
 * redirects, disabled TLS) terminalize immediately. Exported for the Worker and tests.
 */
export function isRetryableNotificationError(error: unknown): boolean {
  if (!(error instanceof NotificationDeliveryError)) return false;
  switch (error.code) {
    case "timeout":
    case "network":
    case "dns_failed":
      return true;
    case "http_error":
      return error.httpStatus === 429 || (error.httpStatus !== undefined && error.httpStatus >= 500);
    default:
      return false;
  }
}

/** Redacts free text for storage in `payload_summary` / use in notification titles. */
export function redactNotificationText(text: string, max = NOTIFICATION_SUMMARY_MAX): string {
  return redactText(text).text.slice(0, max);
}
