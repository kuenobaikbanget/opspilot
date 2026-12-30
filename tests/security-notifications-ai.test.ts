import { expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  ALLOWED_TOOLS,
  CHAT_DB_READ_TOOLS,
  CHAT_READ_ONLY_TOOLS,
  NOTIFICATION_EVENT_TYPES,
  eventTypeForIncidentCategory,
  isChatReadOnlyTool,
  parseNotificationEventTypes,
} from "../packages/contracts/src/index";
import { planInvestigationTools } from "../packages/contracts/src/host-lifecycle";
import {
  CHAT_TOOL_DEFINITIONS,
  MAX_TOOL_OUTPUT_CHARS,
  getToolDefinitionsForThread,
} from "../apps/hub/src/chat-tools";
import {
  SECURITY_ALERT_DEDUP_COOLDOWN_SECONDS,
  enqueueHubSecurityAlertNotification,
  hubSecurityAlertDedupKey,
} from "../apps/hub/src/notification-enqueue";
import { CITATION_PARAM_BY_KIND, citationHref } from "../apps/web/lib/citation-links";

/**
 * Unit tests (no database) for the Stage 2 security alert notifications &
 * AI assistant integration: contracts, dedup keys, fail-safe enqueue, tool
 * definitions, investigation planning and citation deep links.
 */

const EVENT_ID = "3f6976c5-a671-489a-aa51-0537e6e86541";
const NOW = new Date("2026-12-07T12:00:00.000Z");

// ---------------------------------------------------------------------------
// Contracts: notification event types
// ---------------------------------------------------------------------------

test("NOTIFICATION_EVENT_TYPES includes security_alert and parsers accept it", () => {
  expect(NOTIFICATION_EVENT_TYPES).toContain("security_alert");
  expect(NOTIFICATION_EVENT_TYPES).toEqual([
    "threshold_breach",
    "config_drift",
    "endpoint_down",
    "incident_created",
    "channel_test",
    "security_alert",
  ]);
  expect(parseNotificationEventTypes(["security_alert"])).toEqual(["security_alert"]);
  expect(parseNotificationEventTypes(["security_alert", "incident_created"])).toEqual(["security_alert", "incident_created"]);
  // Still strict: unknown types and duplicates are rejected.
  expect(parseNotificationEventTypes(["security_alert", "security_alert"])).toBeNull();
  expect(parseNotificationEventTypes(["security_alert", "nope"])).toBeNull();
});

test("eventTypeForIncidentCategory routes security_* categories to security_alert", () => {
  expect(eventTypeForIncidentCategory("security_ssh_bruteforce")).toBe("security_alert");
  expect(eventTypeForIncidentCategory("security_auth_failure")).toBe("security_alert");
  expect(eventTypeForIncidentCategory("security_port_exposed")).toBe("security_alert");
  expect(eventTypeForIncidentCategory("security_")).toBe("security_alert");
  // Existing mappings are unchanged.
  expect(eventTypeForIncidentCategory("cpu")).toBe("threshold_breach");
  expect(eventTypeForIncidentCategory("memory")).toBe("threshold_breach");
  expect(eventTypeForIncidentCategory("disk")).toBe("threshold_breach");
  expect(eventTypeForIncidentCategory("config_drift")).toBe("config_drift");
  expect(eventTypeForIncidentCategory("manual")).toBe("incident_created");
  expect(eventTypeForIncidentCategory("security")).toBe("incident_created");
});

// ---------------------------------------------------------------------------
// Contracts: chat tool allowlist
// ---------------------------------------------------------------------------

test("security chat tools are on the read-only allowlist (and nothing shell-like is)", () => {
  expect(CHAT_DB_READ_TOOLS).toContain("list_security_events");
  expect(CHAT_DB_READ_TOOLS).toContain("get_security_summary");
  expect(CHAT_READ_ONLY_TOOLS).toContain("list_security_events");
  expect(CHAT_READ_ONLY_TOOLS).toContain("get_security_summary");
  expect(isChatReadOnlyTool("list_security_events")).toBe(true);
  expect(isChatReadOnlyTool("get_security_summary")).toBe(true);
  for (const tool of ["shell", "exec_shell", "run_command", "bash", "sudo", "list_security_events; DROP TABLE agents"]) {
    expect(isChatReadOnlyTool(tool)).toBe(false);
  }
});

test("tool definitions expose list_security_events and get_security_summary with strict schemas", () => {
  const restricted = getToolDefinitionsForThread(false);
  const names = restricted.map((d) => d.name);
  expect(names).toContain("list_security_events");
  expect(names).toContain("get_security_summary");
  expect(restricted).toHaveLength(CHAT_DB_READ_TOOLS.length);
  // Live agent tools stay excluded without the thread gate.
  expect(names).not.toContain("service_status");

  const list = CHAT_TOOL_DEFINITIONS.find((d) => d.name === "list_security_events")!;
  expect(list).toBeDefined();
  expect(list.parameters.additionalProperties).toBe(false);
  expect(list.parameters.required).toEqual([]);
  expect(Object.keys(list.parameters.properties).sort()).toEqual(["hostId", "limit", "severity", "source"]);
  expect(list.parameters.properties.severity?.enum).toEqual(["low", "medium", "high", "critical"]);
  expect(list.parameters.properties.source?.enum).toEqual([
    "hub_auth",
    "agent_port_drift",
    "agent_fim",
    "ids_fail2ban",
    "ids_crowdsec",
  ]);
  expect(list.parameters.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 30 });

  const summary = CHAT_TOOL_DEFINITIONS.find((d) => d.name === "get_security_summary")!;
  expect(summary).toBeDefined();
  expect(summary.parameters.additionalProperties).toBe(false);
  expect(summary.parameters.required).toEqual([]);
  expect(Object.keys(summary.parameters.properties)).toEqual(["hours"]);
  expect(summary.parameters.properties.hours).toMatchObject({ type: "integer", minimum: 1, maximum: 720 });

  // The full registry is exactly the read-only union; no shell tool exists.
  expect(CHAT_TOOL_DEFINITIONS.map((d) => d.name).sort()).toEqual([...CHAT_READ_ONLY_TOOLS].sort());
  expect(getToolDefinitionsForThread(true)).toHaveLength(CHAT_READ_ONLY_TOOLS.length);
});

// ---------------------------------------------------------------------------
// Hub-level security alert dedup keys
// ---------------------------------------------------------------------------

test("hubSecurityAlertDedupKey is stable within a cooldown bucket and rolls over across buckets", () => {
  const cooldown = 900;
  const a = hubSecurityAlertDedupKey("hub_auth", "auth_failure", "admin_login_failed", "203.0.113.9", NOW, cooldown);
  const sameBucket = hubSecurityAlertDedupKey("hub_auth", "auth_failure", "admin_login_failed", "203.0.113.9", new Date(NOW.getTime() + 60_000), cooldown);
  expect(a).toBe(sameBucket);
  expect(a).toBe(`security_alert:hub_auth:auth_failure:admin_login_failed:203.0.113.9:${Math.floor(NOW.getTime() / (cooldown * 1000))}`);

  const nextBucket = hubSecurityAlertDedupKey("hub_auth", "auth_failure", "admin_login_failed", "203.0.113.9", new Date(NOW.getTime() + cooldown * 1000), cooldown);
  expect(nextBucket).not.toBe(a);

  // Different tuple -> different key (per source/category/rule/ip).
  expect(hubSecurityAlertDedupKey("hub_auth", "auth_failure", "admin_login_rate_limited", "203.0.113.9", NOW, cooldown)).not.toBe(a);
  expect(hubSecurityAlertDedupKey("ids_fail2ban", "auth_failure", "admin_login_failed", "203.0.113.9", NOW, cooldown)).not.toBe(a);
  expect(hubSecurityAlertDedupKey("hub_auth", "agent_auth_failure", "admin_login_failed", "203.0.113.9", NOW, cooldown)).not.toBe(a);
  expect(hubSecurityAlertDedupKey("hub_auth", "auth_failure", "admin_login_failed", "203.0.113.10", NOW, cooldown)).not.toBe(a);
  // Null src_ip uses a distinct placeholder.
  expect(hubSecurityAlertDedupKey("hub_auth", "auth_failure", "admin_login_failed", null, NOW, cooldown)).toContain(":-:");
});

test("hubSecurityAlertDedupKey disables bucketing at cooldown 0 and stays within the 200-char bound", () => {
  const first = hubSecurityAlertDedupKey("hub_auth", "auth_failure", "rule", null, NOW, 0);
  const later = hubSecurityAlertDedupKey("hub_auth", "auth_failure", "rule", null, new Date(NOW.getTime() + 1), 0);
  expect(first).not.toBe(later);

  // Worst-case inputs: max-length source/category/rule/ip plus a 13-digit bucket.
  const extreme = hubSecurityAlertDedupKey(
    "x".repeat(64),
    "y".repeat(64),
    "r".repeat(500),
    "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
    NOW,
    0,
  );
  expect(extreme.length).toBeLessThanOrEqual(200);
  expect(extreme.startsWith("security_alert:")).toBe(true);
  // Long rule names that share a 64-char prefix still get distinct keys (hash suffix).
  const prefix = "r".repeat(100);
  const ruleA = hubSecurityAlertDedupKey("hub_auth", "auth_failure", `${prefix}A`, null, NOW, 900);
  const ruleB = hubSecurityAlertDedupKey("hub_auth", "auth_failure", `${prefix}B`, null, NOW, 900);
  expect(ruleA).not.toBe(ruleB);
  expect(ruleA.length).toBeLessThanOrEqual(200);
  // Separators and shell metacharacters are sanitized out of segments.
  const nasty = hubSecurityAlertDedupKey("hub_auth", "auth_failure", "rule; DROP TABLE agents; --", "203.0.113.9", NOW, 900);
  expect(nasty).not.toContain(";");
  expect(nasty).not.toContain(" ");
  expect(nasty.length).toBeLessThanOrEqual(200);
  expect(SECURITY_ALERT_DEDUP_COOLDOWN_SECONDS).toBe(900);
});

// ---------------------------------------------------------------------------
// Fail-safe enqueue
// ---------------------------------------------------------------------------

/** A fake SQL tag that records the call and returns scripted rows. */
function fakeExecutor(script: (strings: TemplateStringsArray, values: unknown[]) => unknown[]) {
  const calls: { text: string; values: unknown[] }[] = [];
  const executor = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join("?"), values });
    return script(strings, values);
  }) as unknown as SQL;
  return { executor, calls };
}

test("enqueueHubSecurityAlertNotification enqueues a security_alert delivery with the dedup key", async () => {
  const { executor, calls } = fakeExecutor(() => [{ id: "delivery-1" }, { id: "delivery-2" }]);
  const inserted = await enqueueHubSecurityAlertNotification(executor, {
    source: "hub_auth",
    category: "auth_failure",
    ruleName: "admin_login_rate_limited",
    srcIp: "203.0.113.9",
    severity: "high",
    summary: "Admin login rate limit triggered",
    eventId: EVENT_ID,
    now: NOW,
    cooldownSeconds: 900,
  });
  expect(inserted).toBe(2);
  expect(calls).toHaveLength(1);
  const values = calls[0]!.values;
  expect(values).toContain("security_alert");
  expect(values).toContain(hubSecurityAlertDedupKey("hub_auth", "auth_failure", "admin_login_rate_limited", "203.0.113.9", NOW, 900));
  const summary = values.find((v): v is string => typeof v === "string" && v.startsWith("Security alert (high)"));
  expect(summary).toBeDefined();
  expect(summary).toContain("admin_login_rate_limited");
  expect(summary).toContain(EVENT_ID);
  expect(summary).toContain("src=203.0.113.9");
});

test("enqueueHubSecurityAlertNotification redacts srcIp in the payload when redactPii is on", async () => {
  const { executor, calls } = fakeExecutor(() => [{ id: "delivery-1" }]);
  await enqueueHubSecurityAlertNotification(executor, {
    source: "hub_auth",
    category: "auth_failure",
    ruleName: "admin_login_failed",
    srcIp: "203.0.113.9",
    severity: "high",
    summary: "Admin login failed from [REDACTED_IP]",
    eventId: EVENT_ID,
    now: NOW,
    cooldownSeconds: 900,
    redactPii: true,
  });
  const values = calls[0]!.values;
  const summary = values.find((v): v is string => typeof v === "string" && v.startsWith("Security alert (high)"));
  expect(summary).toBeDefined();
  expect(summary).toContain("src=[REDACTED_IP]");
  expect(summary).not.toContain("203.0.113.9");
  // Dedup still keys on the raw source IP so distinct attackers do not collapse.
  expect(values).toContain(hubSecurityAlertDedupKey("hub_auth", "auth_failure", "admin_login_failed", "203.0.113.9", NOW, 900));
});

test("enqueueHubSecurityAlertNotification is fail-safe: a broken executor never throws", async () => {
  const broken = (async () => {
    throw new Error("connection reset");
  }) as unknown as SQL;
  const result = await enqueueHubSecurityAlertNotification(broken, {
    source: "hub_auth",
    category: "auth_failure",
    ruleName: "admin_login_failed",
    srcIp: null,
    severity: "critical",
    summary: "Admin login failed",
    now: NOW,
  });
  expect(result).toBe(0);
});

// ---------------------------------------------------------------------------
// Investigation planning for security_* incident categories
// ---------------------------------------------------------------------------

test("planInvestigationTools handles security_* categories with allowlisted read-only tools only", () => {
  const plan = planInvestigationTools("security_ssh_bruteforce", []);
  expect(plan).toEqual([["listening_ports"], ["top_processes"]]);
  // No disk/OOM probes for security categories, unlike generic incidents.
  expect(plan.some(([tool]) => tool === "disk_usage" || tool === "oom_events")).toBe(false);
  // Generic categories keep the full generic plan.
  expect(planInvestigationTools("manual", [])).toEqual([["disk_usage"], ["listening_ports"], ["top_processes"], ["oom_events"]]);

  const withServices = planInvestigationTools("security_config_tamper", [
    { name: "sshd.service", runtime: "systemd" },
    { name: "web-1", runtime: "docker" },
  ]);
  expect(withServices).toContainEqual(["service_status", "sshd.service"]);
  expect(withServices).toContainEqual(["recent_logs", "sshd.service"]);
  expect(withServices).toContainEqual(["docker_status"]);
  expect(withServices).toContainEqual(["docker_logs", "web-1"]);
  // Every planned tool is on the existing read-only diagnostic allowlist.
  for (const [tool] of withServices) {
    expect(ALLOWED_TOOLS as readonly string[]).toContain(tool);
  }
});

// ---------------------------------------------------------------------------
// Citation deep links for security_event
// ---------------------------------------------------------------------------

test("citationHref deep-links security_event citations to /security?event=<uuid>", () => {
  expect(CITATION_PARAM_BY_KIND.security_event).toBe("event");
  expect(citationHref({ kind: "security_event", id: EVENT_ID })).toBe(`/security?event=${EVENT_ID}`);
  expect(citationHref({ kind: "security_event", id: EVENT_ID.toUpperCase() })).toBe(`/security?event=${EVENT_ID.toUpperCase()}`);
});

test("citationHref falls back to /security for malformed security_event ids", () => {
  for (const id of ["", "not-a-uuid", "javascript:alert(1)", "../../etc/passwd", `${EVENT_ID}:extra`, "x".repeat(200)]) {
    expect(citationHref({ kind: "security_event", id })).toBe("/security");
  }
  // Other kinds are unaffected.
  expect(citationHref({ kind: "host", id: EVENT_ID })).toBe(`/hosts?host=${EVENT_ID}`);
  expect(citationHref({ kind: "tool", id: "list_security_events" })).toBeNull();
});

test("MAX_TOOL_OUTPUT_CHARS bound is unchanged for the new tools", () => {
  expect(MAX_TOOL_OUTPUT_CHARS).toBe(8000);
});
