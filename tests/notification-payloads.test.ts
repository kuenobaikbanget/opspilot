import { expect, test } from "bun:test";
import {
  buildNotificationPayload,
  notificationTargetHost,
  serializeNotificationPayload,
  validateNotificationTargetUrl,
  NOTIFICATION_MAX_PAYLOAD_BYTES,
} from "../packages/ai/src/notifications";
import {
  parseCreateNotificationChannelRequest,
  parseNotificationEventTypes,
  parseUpdateNotificationChannelRequest,
  eventTypeForIncidentCategory,
  NOTIFICATION_EVENT_TYPES,
} from "../packages/contracts/src/notifications";

const event = {
  eventType: "threshold_breach" as const,
  title: "DISK threshold exceeded",
  summary: "disk=96.2% >= 90% (2 consecutive samples) on host db-01",
  incidentId: "11111111-1111-4111-8111-111111111111",
  hostname: "db-01",
  occurredAt: "2026-01-02T03:04:05.000Z",
};

test("webhook payload is a generic JSON envelope with bounded fields", () => {
  const payload = buildNotificationPayload("webhook", event);
  expect(payload.type).toBe("opspilot.notification");
  expect(payload.version).toBe(1);
  expect(payload.event).toBe("threshold_breach");
  expect(payload.title).toBe("DISK threshold exceeded");
  expect(payload.summary).toContain("disk=96.2%");
  expect(payload.incident_id).toBe(event.incidentId);
  expect(payload.hostname).toBe("db-01");
  expect(payload.occurred_at).toBe(event.occurredAt);
  expect(JSON.stringify(payload).length).toBeLessThanOrEqual(NOTIFICATION_MAX_PAYLOAD_BYTES);
});

test("slack payload uses Slack webhook JSON (text + mrkdwn blocks)", () => {
  const payload = buildNotificationPayload("slack", event);
  expect(typeof payload.text).toBe("string");
  expect(String(payload.text)).toContain("threshold_breach");
  expect(String(payload.text)).toContain("DISK threshold exceeded");
  const blocks = payload.blocks as { type: string; text?: { type: string; text: string }; elements?: { text: string }[] }[];
  expect(Array.isArray(blocks)).toBe(true);
  expect(blocks.some(block => block.type === "section" && block.text?.type === "mrkdwn" && block.text.text.includes("DISK threshold exceeded"))).toBe(true);
  expect(blocks.some(block => block.type === "context" && block.elements?.some(element => element.text.includes("host: db-01")) === true)).toBe(true);
});

test("discord payload uses Discord webhook JSON (content + embeds)", () => {
  const payload = buildNotificationPayload("discord", event);
  expect(String(payload.content)).toContain("[threshold_breach]");
  const embeds = payload.embeds as { title: string; description: string; timestamp: string }[];
  expect(embeds[0].title).toBe("DISK threshold exceeded");
  expect(embeds[0].description).toContain("disk=96.2%");
  expect(embeds[0].timestamp).toBe(event.occurredAt);
});

test("secrets embedded in title/summary are redacted before serialization for every kind", () => {
  const dirty = {
    ...event,
    title: `Disk full; token xoxb-1234567890abcdef in logs`,
    summary: `aws key AKIAIOSFODNN7EXAMPLE and api_key = "sk-ant-secretsecretsecret"; jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`,
  };
  for (const kind of ["webhook", "slack", "discord"] as const) {
    const body = serializeNotificationPayload(buildNotificationPayload(kind, dirty));
    expect(body).not.toContain("xoxb-1234567890abcdef");
    expect(body).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(body).not.toContain("sk-ant-secretsecretsecret");
    expect(body).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
    expect(body).toContain("[REDACTED");
  }
});

test("URL credentials in event text are redacted before egress", () => {
  const body = serializeNotificationPayload(buildNotificationPayload("webhook", {
    ...event,
    summary: "probe https://user:supersecret@hooks.example.com/x failed",
  }));
  expect(body).not.toContain("supersecret");
  expect(body).toContain("[REDACTED]:[REDACTED]@");
});

test("oversized summaries are truncated so the serialized payload stays bounded", () => {
  const big = { ...event, summary: "x".repeat(100_000) };
  const body = serializeNotificationPayload(buildNotificationPayload("webhook", big));
  expect(body.length).toBeLessThanOrEqual(NOTIFICATION_MAX_PAYLOAD_BYTES + 2000);
  expect(body).toContain("xxx");
});

test("validateNotificationTargetUrl accepts only public HTTPS URLs without credentials/query/fragment", () => {
  expect(validateNotificationTargetUrl("https://hooks.slack.com/services/T00/B00/xxx")).toBe("https://hooks.slack.com/services/T00/B00/xxx");
  expect(validateNotificationTargetUrl("https://discord.com/api/webhooks/123/abc")).toBe("https://discord.com/api/webhooks/123/abc");
  expect(validateNotificationTargetUrl("  https://example.com/hook  ")).toBe("https://example.com/hook");
  // Non-HTTPS rejected even though endpoint monitors allow http.
  expect(validateNotificationTargetUrl("http://hooks.slack.com/services/x")).toBeNull();
  expect(validateNotificationTargetUrl("ftp://example.com/hook")).toBeNull();
  // Credentials and fragment rejected; query strings are allowed (webhook tokens often live there,
  // and the URL is stored encrypted and never displayed).
  expect(validateNotificationTargetUrl("https://user:pass@example.com/hook")).toBeNull();
  expect(validateNotificationTargetUrl("https://example.com/hook?token=abc")).toBe("https://example.com/hook?token=abc");
  expect(validateNotificationTargetUrl("https://example.com/hook#frag")).toBeNull();
  // Garbage.
  expect(validateNotificationTargetUrl("")).toBeNull();
  expect(validateNotificationTargetUrl("not a url")).toBeNull();
  expect(validateNotificationTargetUrl("https://")).toBeNull();
  expect(validateNotificationTargetUrl(`https://example.com/${"a".repeat(2100)}`)).toBeNull();
});

test("SSRF matrix: loopback, private, CGNAT, link-local/metadata, reserved and IPv6 special ranges are rejected", () => {
  const rejected = [
    "https://127.0.0.1/hook",
    "https://127.1.2.3/hook",
    "https://localhost/hook",
    "https://foo.localhost/hook",
    "https://metadata.google.internal/hook",
    "https://10.0.0.5/hook",
    "https://10.255.255.255/hook",
    "https://172.16.0.1/hook",
    "https://192.168.1.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/hook",
    "https://0.0.0.0/hook",
    "https://224.0.0.1/hook",
    "https://240.0.0.1/hook",
    "https://192.0.2.1/hook",
    "https://198.51.100.1/hook",
    "https://203.0.113.1/hook",
    // IPv6: loopback, ULA, link-local, unspecified, documentation, mapped/NAT64 IPv4.
    "https://[::1]/hook",
    "https://[fc00::1]/hook",
    "https://[fd12:3456:789a::1]/hook",
    "https://[fe80::1]/hook",
    "https://[::]/hook",
    "https://[2001:db8::1]/hook",
    "https://[::ffff:10.0.0.1]/hook",
    "https://[::ffff:169.254.169.254]/hook",
    "https://[::ffff:7f00:1]/hook",
    "https://[64:ff9b::10.0.0.1]/hook",
    "https://[2002:0a00:0001::1]/hook",
  ];
  for (const url of rejected) {
    expect(validateNotificationTargetUrl(url)).toBeNull();
  }
  // Public literals and names pass.
  expect(validateNotificationTargetUrl("https://8.8.8.8/hook")).toBe("https://8.8.8.8/hook");
  expect(validateNotificationTargetUrl("https://[2606:4700:4700::1111]/hook")).toBe("https://[2606:4700:4700::1111]/hook");
  expect(validateNotificationTargetUrl("https://hooks.slack.com/services/T/B/X")).not.toBeNull();
});

test("loopback is rejected by default and only allowed via the explicit test-only option", () => {
  expect(validateNotificationTargetUrl("https://127.0.0.1/hook", { allowLoopback: false })).toBeNull();
  expect(validateNotificationTargetUrl("https://127.0.0.1/hook", { allowLoopback: true })).toBe("https://127.0.0.1/hook");
});

test("notificationTargetHost returns the bare hostname for display", () => {
  expect(notificationTargetHost("https://hooks.slack.com/services/T/B/X")).toBe("hooks.slack.com");
  expect(notificationTargetHost("https://[2606:4700:4700::1111]:8443/hook")).toBe("2606:4700:4700::1111");
});

test("contract parsers strictly validate channel requests", () => {
  expect(parseNotificationEventTypes(["threshold_breach", "config_drift"])).toEqual(["threshold_breach", "config_drift"]);
  expect(parseNotificationEventTypes([])).toBeNull();
  expect(parseNotificationEventTypes(["nope"])).toBeNull();
  expect(parseNotificationEventTypes(["config_drift", "config_drift"])).toBeNull();
  // More than 8 raw entries are rejected even before dedup considerations.
  expect(parseNotificationEventTypes(Array.from({ length: 9 }, () => "config_drift"))).toBeNull();
  expect(NOTIFICATION_EVENT_TYPES.length).toBeGreaterThan(0);

  const create = parseCreateNotificationChannelRequest({ name: "Slack alerts", kind: "slack", targetUrl: "https://hooks.slack.com/services/T/B/X", eventTypes: ["config_drift"], enabled: true });
  expect(create).toEqual({ name: "Slack alerts", kind: "slack", targetUrl: "https://hooks.slack.com/services/T/B/X", eventTypes: ["config_drift"], enabled: true });
  // Missing required field / unknown key / wrong type all rejected.
  expect(parseCreateNotificationChannelRequest({ name: "x", kind: "slack", eventTypes: ["config_drift"] })).toBeNull();
  expect(parseCreateNotificationChannelRequest({ name: "x", kind: "pagerduty", targetUrl: "https://x.example/", eventTypes: ["config_drift"] })).toBeNull();
  expect(parseCreateNotificationChannelRequest({ name: "x", kind: "slack", targetUrl: "https://x.example/", eventTypes: ["config_drift"], extra: 1 })).toBeNull();
  expect(parseCreateNotificationChannelRequest({ name: "x", kind: "slack", targetUrl: "https://x.example/a b", eventTypes: ["config_drift"] })).toBeNull();
  expect(parseCreateNotificationChannelRequest({ name: "x", kind: "slack", targetUrl: "https://x.example/", eventTypes: "config_drift" })).toBeNull();

  expect(parseUpdateNotificationChannelRequest({ enabled: false })).toEqual({ enabled: false });
  expect(parseUpdateNotificationChannelRequest({})).toBeNull();
  expect(parseUpdateNotificationChannelRequest(null)).toBeNull();
  expect(parseUpdateNotificationChannelRequest({ enabled: "yes" })).toBeNull();
});

test("incident categories map to notification event types", () => {
  expect(eventTypeForIncidentCategory("cpu")).toBe("threshold_breach");
  expect(eventTypeForIncidentCategory("memory")).toBe("threshold_breach");
  expect(eventTypeForIncidentCategory("disk")).toBe("threshold_breach");
  expect(eventTypeForIncidentCategory("config_drift")).toBe("config_drift");
  expect(eventTypeForIncidentCategory("manual")).toBe("incident_created");
});
