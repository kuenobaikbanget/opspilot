import { expect, test } from "bun:test";
import {
  AGENT_CAPABILITIES,
  MAX_SECURITY_EVENTS_BYTES,
  MAX_SECURITY_EVENTS_PER_BATCH,
  MAX_SECURITY_TRIAGE_NOTE_CHARS,
  SECURITY_TRIAGE_STATUSES,
  parseAgentCapabilities,
  parseAgentHello,
  parseSecurityEventsFrame,
  parseTriageSecurityEventRequest,
  negotiateCapabilities,
  type AgentSecurityEventItem,
} from "../packages/contracts/src/index";

/**
 * Stage 1 IDS & security monitoring wire contracts: strict `security_events` frame
 * validation (bounded batches, agent-safe sources, flat details, canonical timestamps)
 * and the opt-in ack-gated `security_events` capability negotiation.
 */

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

function validItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: "ids_fail2ban",
    category: "ssh_bruteforce",
    severity: "high",
    ruleName: "sshd_bruteforce",
    srcIp: "192.0.2.10",
    targetService: "sshd",
    eventCount: 5,
    windowSeconds: 60,
    summary: "5 failed SSH logins",
    details: { port: 22, blocked: true, note: "jail sshd" },
    observedAt: iso(NOW - 60_000),
    ...overrides,
  };
}

function frameWith(item: Record<string, unknown>): Record<string, unknown> {
  return { type: "security_events", events: [item] };
}

test("parseSecurityEventsFrame accepts a valid batch and normalizes trimmed strings", () => {
  const parsed = parseSecurityEventsFrame(frameWith(validItem({ ruleName: "  sshd_bruteforce  ", summary: " 5 failed SSH logins " })), NOW);
  expect(parsed).not.toBeNull();
  expect(parsed!.type).toBe("security_events");
  expect(parsed!.events).toHaveLength(1);
  const item = parsed!.events[0];
  expect(item.ruleName).toBe("sshd_bruteforce");
  expect(item.summary).toBe("5 failed SSH logins");
  expect(item.source).toBe("ids_fail2ban");
  expect(item.srcIp).toBe("192.0.2.10");
  expect(item.details).toEqual({ port: 22, blocked: true, note: "jail sshd" });
});

test("parseSecurityEventsFrame accepts every agent source, category and severity", () => {
  for (const source of ["agent_port_drift", "agent_fim", "ids_fail2ban", "ids_crowdsec"]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ source })), NOW)).not.toBeNull();
  }
  for (const category of ["auth_failure", "agent_auth_failure", "port_exposed", "config_tamper", "ssh_bruteforce", "web_scan", "web_exploit", "ban_action", "runtime_alert", "other"]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ category })), NOW)).not.toBeNull();
  }
  for (const severity of ["low", "medium", "high", "critical"]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ severity })), NOW)).not.toBeNull();
  }
});

test("parseSecurityEventsFrame accepts null srcIp/targetService and IPv6 addresses", () => {
  expect(parseSecurityEventsFrame(frameWith(validItem({ srcIp: null, targetService: null })), NOW)).not.toBeNull();
  for (const ip of ["::1", "::", "2001:db8::1", "2001:0db8:0000:0000:0000:0000:0000:0001", "::ffff:192.0.2.1", "fe80::1%eth0"]) {
    const parsed = parseSecurityEventsFrame(frameWith(validItem({ srcIp: ip })), NOW);
    if (ip.includes("%")) {
      // Zone identifiers are not plain addresses.
      expect(parsed).toBeNull();
    } else {
      expect(parsed).not.toBeNull();
    }
  }
});

test("parseSecurityEventsFrame rejects spoofed hub_auth source and unknown sources", () => {
  expect(parseSecurityEventsFrame(frameWith(validItem({ source: "hub_auth" })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ source: "agent_shell" })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ source: 42 })), NOW)).toBeNull();
});

test("parseSecurityEventsFrame rejects wrong type, missing keys and unknown extra keys", () => {
  expect(parseSecurityEventsFrame({ type: "telemetry", events: [] }, NOW)).toBeNull();
  expect(parseSecurityEventsFrame({ type: "security_events" }, NOW)).toBeNull();
  expect(parseSecurityEventsFrame({ type: "security_events", events: [validItem()], extra: 1 }, NOW)).toBeNull();
  expect(parseSecurityEventsFrame({ type: "security_events", events: [validItem()], seq: 1 }, NOW)).toBeNull();
  const { summary: _omit, ...missingSummary } = validItem();
  expect(parseSecurityEventsFrame(frameWith(missingSummary), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith({ ...validItem(), unexpected: true }), NOW)).toBeNull();
  expect(parseSecurityEventsFrame("nope", NOW)).toBeNull();
  expect(parseSecurityEventsFrame(null, NOW)).toBeNull();
});

test("parseSecurityEventsFrame rejects empty and oversized batches", () => {
  expect(parseSecurityEventsFrame({ type: "security_events", events: [] }, NOW)).toBeNull();
  expect(parseSecurityEventsFrame({ type: "security_events", events: "not-an-array" }, NOW)).toBeNull();
  const oversized = Array.from({ length: MAX_SECURITY_EVENTS_PER_BATCH + 1 }, () => validItem());
  expect(parseSecurityEventsFrame({ type: "security_events", events: oversized }, NOW)).toBeNull();
  const atMax = Array.from({ length: MAX_SECURITY_EVENTS_PER_BATCH }, () => validItem());
  expect(parseSecurityEventsFrame({ type: "security_events", events: atMax }, NOW)).not.toBeNull();
});

test("parseSecurityEventsFrame rejects frames over the byte cap", () => {
  const bigSummary = "x".repeat(500);
  const items = Array.from({ length: MAX_SECURITY_EVENTS_PER_BATCH }, () =>
    validItem({ summary: bigSummary, details: { pad: "y".repeat(256) } }),
  );
  const frame = { type: "security_events", events: items };
  expect(JSON.stringify(frame).length).toBeGreaterThan(MAX_SECURITY_EVENTS_BYTES);
  expect(parseSecurityEventsFrame(frame, NOW)).toBeNull();
});

test("parseSecurityEventsFrame rejects nested or oversized details", () => {
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: { a: { nested: 1 } } })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: { a: [1, 2] } })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: "flat" })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: null })), NOW)).toBeNull();
  const tooManyKeys = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]));
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: tooManyKeys })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: { ["k".repeat(65)]: "v" } })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: { k: "v".repeat(257) } })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: { k: Number.NaN } })), NOW)).toBeNull();
  // Boundary values are accepted.
  const maxKeys = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, "v".repeat(256)]));
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: maxKeys })), NOW)).not.toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ details: { k: null, n: 1.5, b: false } })), NOW)).not.toBeNull();
});

test("parseSecurityEventsFrame rejects invalid IPs", () => {
  for (const ip of ["999.1.1.1", "1.2.3", "1.2.3.4.5", "not-an-ip", "1.2.3.04", "", "12:30:45", "2001:db8:::1", "1::2::3", "1:2:3:4:5:6:7:8:9", "192.0.2.1/24", "x".repeat(65)]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ srcIp: ip })), NOW)).toBeNull();
  }
});

test("parseSecurityEventsFrame rejects out-of-range scalars and strings", () => {
  for (const eventCount of [0, -1, 1.5, 1_000_001, Number.MAX_SAFE_INTEGER + 1, "5"]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ eventCount })), NOW)).toBeNull();
  }
  for (const windowSeconds of [-1, 1.5, 86_401, "60"]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ windowSeconds })), NOW)).toBeNull();
  }
  expect(parseSecurityEventsFrame(frameWith(validItem({ eventCount: 1_000_000, windowSeconds: 86_400 })), NOW)).not.toBeNull();
  for (const ruleName of ["", "   ", "x".repeat(121), 42]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ ruleName })), NOW)).toBeNull();
  }
  for (const summary of ["", "  ", "x".repeat(501), null]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ summary })), NOW)).toBeNull();
  }
  expect(parseSecurityEventsFrame(frameWith(validItem({ targetService: "x".repeat(101) })), NOW)).toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ targetService: "" })), NOW)).toBeNull();
  for (const severity of ["informational", "HIGH", 1]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ severity })), NOW)).toBeNull();
  }
  for (const category of ["bruteforce", "SSH", 1]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ category })), NOW)).toBeNull();
  }
});

test("parseSecurityEventsFrame enforces the canonical timestamp window (15 min past, 5 s future skew)", () => {
  // 15 minutes past exactly is accepted; one ms older is rejected.
  expect(parseSecurityEventsFrame(frameWith(validItem({ observedAt: iso(NOW - 15 * 60_000) })), NOW)).not.toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ observedAt: iso(NOW - 15 * 60_000 - 1) })), NOW)).toBeNull();
  // Future skew beyond 5 s is rejected.
  expect(parseSecurityEventsFrame(frameWith(validItem({ observedAt: iso(NOW + 5_000) })), NOW)).not.toBeNull();
  expect(parseSecurityEventsFrame(frameWith(validItem({ observedAt: iso(NOW + 5_001) })), NOW)).toBeNull();
  // Non-canonical formats are rejected.
  for (const observedAt of ["2026-01-15 12:00:00", "2026-01-15T12:00:00", "2026-01-15T12:00:00+00:00", "15/01/2026", 1_700_000_000_000, null]) {
    expect(parseSecurityEventsFrame(frameWith(validItem({ observedAt })), NOW)).toBeNull();
  }
});

test("security_events is an opt-in ack-gated capability like config_diffs", () => {
  expect(AGENT_CAPABILITIES).toContain("security_events");
  // Enrollment-style strict parsing accepts the new name and still rejects unknown ones.
  expect(parseAgentCapabilities(["telemetry", "security_events"])).toEqual(["telemetry", "security_events"]);
  expect(parseAgentCapabilities(["security_events", "security_events"])).toBeNull();
  expect(parseAgentCapabilities(["shell"])).toBeNull();
  // Hello filters to the known set and negotiation intersects in canonical order.
  const hello = parseAgentHello({
    type: "hello",
    protocolVersion: 3,
    agentVersion: "0.1.0",
    capabilities: ["security_events", "telemetry", "unknown_cap"],
  });
  expect(hello?.capabilities).toEqual(["security_events", "telemetry"]);
  expect(negotiateCapabilities(hello!.capabilities)).toEqual(["telemetry", "security_events"]);
  expect(negotiateCapabilities(["telemetry"])).not.toContain("security_events");
});

test("parsed items satisfy the AgentSecurityEventItem shape", () => {
  const parsed = parseSecurityEventsFrame(frameWith(validItem()), NOW);
  const item: AgentSecurityEventItem = parsed!.events[0];
  expect(item.eventCount).toBe(5);
  expect(item.windowSeconds).toBe(60);
  expect(item.observedAt).toBe(iso(NOW - 60_000));
});

// ---------------------------------------------------------------------------
// Triage request contract (POST /api/security/events/:id/triage)
// ---------------------------------------------------------------------------

test("SECURITY_TRIAGE_STATUSES and MAX_SECURITY_TRIAGE_NOTE_CHARS are exported", () => {
  expect(SECURITY_TRIAGE_STATUSES).toEqual(["open", "acknowledged", "dismissed"]);
  expect(MAX_SECURITY_TRIAGE_NOTE_CHARS).toBe(500);
});

test("parseTriageSecurityEventRequest accepts valid statuses with and without note", () => {
  for (const status of ["open", "acknowledged", "dismissed"]) {
    const parsed = parseTriageSecurityEventRequest({ status });
    expect(parsed).not.toBeNull();
    expect(parsed!.status).toBe(status);
    expect(parsed!.note).toBeUndefined();
  }
  const withNote = parseTriageSecurityEventRequest({ status: "acknowledged", note: "  Investigating with host owner  " });
  expect(withNote).not.toBeNull();
  expect(withNote!.status).toBe("acknowledged");
  expect(withNote!.note).toBe("Investigating with host owner");
  // Boundary: exactly 500 chars is accepted.
  const maxNote = parseTriageSecurityEventRequest({ status: "dismissed", note: "x".repeat(500) });
  expect(maxNote).not.toBeNull();
  expect(maxNote!.note).toHaveLength(500);
});

test("parseTriageSecurityEventRequest rejects unknown keys, invalid status and bad notes", () => {
  // Unknown keys are rejected, never ignored.
  expect(parseTriageSecurityEventRequest({ status: "open", extra: 1 })).toBeNull();
  expect(parseTriageSecurityEventRequest({ status: "open", note: "ok", unexpected: true })).toBeNull();
  // Missing status.
  expect(parseTriageSecurityEventRequest({})).toBeNull();
  expect(parseTriageSecurityEventRequest({ note: "hello" })).toBeNull();
  // Invalid status values.
  for (const status of ["Open", "OPEN", "resolved", "escalated", "", 1, null, true]) {
    expect(parseTriageSecurityEventRequest({ status })).toBeNull();
  }
  // Non-object bodies.
  expect(parseTriageSecurityEventRequest(null)).toBeNull();
  expect(parseTriageSecurityEventRequest("open")).toBeNull();
  expect(parseTriageSecurityEventRequest(42)).toBeNull();
  expect(parseTriageSecurityEventRequest(["open"])).toBeNull();
  // Note must be a non-empty string within the bound.
  expect(parseTriageSecurityEventRequest({ status: "open", note: "" })).toBeNull();
  expect(parseTriageSecurityEventRequest({ status: "open", note: "   " })).toBeNull();
  expect(parseTriageSecurityEventRequest({ status: "open", note: "x".repeat(501) })).toBeNull();
  expect(parseTriageSecurityEventRequest({ status: "open", note: 42 })).toBeNull();
  expect(parseTriageSecurityEventRequest({ status: "open", note: null })).toBeNull();
  expect(parseTriageSecurityEventRequest({ status: "open", note: ["a"] })).toBeNull();
});
