import { expect, mock, test } from "bun:test";

// Hub modules validate env at import time; the pools they create are never used here
// because db/agents are mocked below before host-lifecycle is imported.
process.env.DATABASE_URL = "postgres://opspilot:opspilot@127.0.0.1:5433/opspilot";
process.env.SESSION_SECRET = "opspilot-host-lifecycle-unit-session-secret";
process.env.NODE_ENV = "test";
process.env.ALLOWED_ORIGIN = "https://ops.example.test";

const {
  LIST_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  HOST_QUERY_MAX_LENGTH,
  MAX_SERVICE_STATUS_PROBES,
  RESOLUTION_MIN_LENGTH,
  RESOLUTION_MAX_LENGTH,
  escapeLike,
  parseHostListQuery,
  parseListQuery,
  parseResolveIncidentRequest,
  planInvestigationTools,
} = await import("../packages/contracts/src/host-lifecycle");
const { WS_CLOSE_AGENT_REVOKED } = await import("../packages/contracts/src/index");
const { sessionPermissions } = await import("../apps/web/components/session-manager");

const params = (entries: Record<string, string>) => ({
  get: (name: string) => (name in entries ? entries[name] : null),
});

// ---------------------------------------------------------------------------
// Contracts: list pagination parsing
// ---------------------------------------------------------------------------

test("parseListQuery applies defaults and accepts the full bounded range", () => {
  expect(parseListQuery(params({}))).toEqual({ limit: LIST_DEFAULT_LIMIT, offset: 0 });
  expect(LIST_DEFAULT_LIMIT).toBe(100);
  expect(LIST_MAX_LIMIT).toBe(200);
  expect(parseListQuery(params({ limit: "1" }))).toEqual({ limit: 1, offset: 0 });
  expect(parseListQuery(params({ limit: "200", offset: "40" }))).toEqual({ limit: 200, offset: 40 });
});

test("parseListQuery rejects out-of-range, fractional and non-numeric input", () => {
  for (const limit of ["0", "-1", "201", "1000", "1.5", "abc", "", " 10", "0x10"]) {
    expect(parseListQuery(params({ limit }))).toBeNull();
  }
  for (const offset of ["-1", "2.5", "nope", ""]) {
    expect(parseListQuery(params({ offset }))).toBeNull();
  }
  // Unknown extra parameters are ignored.
  expect(parseListQuery(params({ limit: "10", q: "web" }))).toEqual({ limit: 10, offset: 0 });
});

test("parseHostListQuery trims and bounds the hostname filter q", () => {
  expect(parseHostListQuery(params({}))).toEqual({ limit: 100, offset: 0, q: null });
  expect(parseHostListQuery(params({ q: "   " }))).toEqual({ limit: 100, offset: 0, q: null });
  expect(parseHostListQuery(params({ q: "  web-01  " }))).toEqual({ limit: 100, offset: 0, q: "web-01" });
  expect(parseHostListQuery(params({ q: "x".repeat(HOST_QUERY_MAX_LENGTH) }))?.q).toBe("x".repeat(HOST_QUERY_MAX_LENGTH));
  expect(parseHostListQuery(params({ q: "x".repeat(HOST_QUERY_MAX_LENGTH + 1) }))).toBeNull();
  expect(parseHostListQuery(params({ limit: "0", q: "web" }))).toBeNull();
});

test("escapeLike escapes LIKE metacharacters so filters match literally", () => {
  expect(escapeLike("plain-host")).toBe("plain-host");
  expect(escapeLike("100%_done\\now")).toBe("100\\%\\_done\\\\now");
});

// ---------------------------------------------------------------------------
// Contracts: resolve request with strict opt-in embedding consent
// ---------------------------------------------------------------------------

test("parseResolveIncidentRequest defaults embedding consent to false", () => {
  const resolution = "Restarted the failed unit and verified recovery.";
  expect(parseResolveIncidentRequest({ resolution })).toEqual({ resolution, embeddingConsent: false });
  expect(parseResolveIncidentRequest({ resolution, embeddingConsent: true })).toEqual({ resolution, embeddingConsent: true });
  // Only boolean true is honoured.
  expect(parseResolveIncidentRequest({ resolution, embeddingConsent: false })).toEqual({ resolution, embeddingConsent: false });
});

test("parseResolveIncidentRequest rejects invalid consent values, unknown keys and bad resolutions", () => {
  const resolution = "Restarted the failed unit and verified recovery.";
  expect(parseResolveIncidentRequest({ resolution, embeddingConsent: "yes" })).toBeNull();
  expect(parseResolveIncidentRequest({ resolution, embeddingConsent: 1 })).toBeNull();
  expect(parseResolveIncidentRequest({ resolution, consent: true })).toBeNull();
  expect(parseResolveIncidentRequest({})).toBeNull();
  expect(parseResolveIncidentRequest(null)).toBeNull();
  expect(parseResolveIncidentRequest([])).toBeNull();
  expect(parseResolveIncidentRequest("resolution")).toBeNull();
  expect(parseResolveIncidentRequest({ resolution: 42 })).toBeNull();
  expect(parseResolveIncidentRequest({ resolution: "short" })).toBeNull();
  expect(RESOLUTION_MIN_LENGTH).toBe(8);
  expect(parseResolveIncidentRequest({ resolution: "x".repeat(RESOLUTION_MAX_LENGTH + 1) })).toBeNull();
  expect(RESOLUTION_MAX_LENGTH).toBe(3000);
  // Whitespace is trimmed before the length check.
  expect(parseResolveIncidentRequest({ resolution: "  Restarted the unit.  " })).toEqual({
    resolution: "Restarted the unit.",
    embeddingConsent: false,
  });
});

// ---------------------------------------------------------------------------
// Contracts: smart investigation planning from observed services
// ---------------------------------------------------------------------------

test("planInvestigationTools probes disk usage only for disk incidents", () => {
  expect(planInvestigationTools("disk", [{ name: "nginx.service", runtime: "systemd" }])).toEqual([["disk_usage"]]);
});

test("planInvestigationTools never guesses a hardcoded service when nothing is observed", () => {
  const plan = planInvestigationTools("cpu", []);
  expect(plan).toEqual([["disk_usage"], ["listening_ports"]]);
  expect(plan.flat().some(tool => tool === "nginx")).toBe(false);
});

test("planInvestigationTools plans service_status for observed systemd units, bounded and deduplicated", () => {
  const services = [
    { name: "nginx.service", runtime: "systemd" },
    { name: "nginx.service", runtime: "systemd" },
    { name: "postgres.service", runtime: "systemd" },
    { name: "redis.service", runtime: "systemd" },
    { name: "backup.service", runtime: "systemd" },
    { name: "ignored", runtime: "process" },
  ];
  const plan = planInvestigationTools("memory", services);
  expect(plan.slice(0, 2)).toEqual([["disk_usage"], ["listening_ports"]]);
  const probed = plan.filter(([tool]) => tool === "service_status").map(([, unit]) => unit);
  expect(probed).toEqual(["nginx.service", "postgres.service", "redis.service"]);
  expect(probed.length).toBeLessThanOrEqual(MAX_SERVICE_STATUS_PROBES);
  expect(plan.some(([tool]) => tool === "docker_status")).toBe(false);
});

test("planInvestigationTools only includes docker_status when a docker workload was observed", () => {
  const withDocker = planInvestigationTools("cpu", [{ name: "storefront", runtime: "docker" }]);
  expect(withDocker).toContainEqual(["docker_status"]);
  expect(planInvestigationTools("cpu", [{ name: "storefront", runtime: "process" }]).some(([t]) => t === "docker_status")).toBe(false);
});

test("planInvestigationTools skips malformed or unsafe unit names", () => {
  const services = [
    { name: "rm -rf /.service", runtime: "systemd" },
    { name: "no-suffix", runtime: "systemd" },
    { name: `${"x".repeat(80)}.service`, runtime: "systemd" },
    { name: ".hidden.service", runtime: "systemd" },
    { name: "ok.service", runtime: "systemd" },
  ];
  const probed = planInvestigationTools("cpu", services).filter(([tool]) => tool === "service_status").map(([, unit]) => unit);
  expect(probed).toEqual(["ok.service"]);
});

// ---------------------------------------------------------------------------
// Hub: DELETE /api/hosts/:id guard and route (db + agents mocked)
// ---------------------------------------------------------------------------

const HUB = new URL("../apps/hub/src/", import.meta.url).pathname;
const VALID_ID = "a0000000-0000-4000-8000-0000000000a1";

type AuditCall = { action: string; targetId: string | null; data: object };
const auditCalls: AuditCall[] = [];
const dbStatements: string[] = [];
const socketClosures: { id: string; code: number; reason: string }[] = [];
let hostRow: { id: string; hostname: string } | null = { id: VALID_ID, hostname: "web-01" };

const events: string[] = [];

const fakeDb = Object.assign(
  (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const sql = strings.join("?");
    dbStatements.push(sql);
    events.push(`db:${sql.trim().split(/\s+/)[0]}`);
    if (/DELETE FROM agents WHERE id=/.test(sql) && /RETURNING/i.test(sql)) {
      const deleted = hostRow ? [{ ...hostRow }] : [];
      hostRow = null;
      return Promise.resolve(deleted);
    }
    return Promise.resolve([]);
  },
  { close: async () => {}, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeDb) },
);

mock.module(`${HUB}db.ts`, () => ({
  db: fakeDb,
  audit: async (action: string, targetId: string | null, data: object = {}) => {
    events.push(`audit:${action}`);
    auditCalls.push({ action, targetId, data });
  },
  hashSecret: (s: string) => `hashed:${s}`,
}));
mock.module(`${HUB}agents.ts`, () => ({
  closeAgentSocket: (id: string, code: number, reason: string) => {
    events.push("closeAgentSocket");
    socketClosures.push({ id, code, reason });
    return true;
  },
}));

const { guardDeleteHost, hostLifecycleRoutes } = await import(`${HUB}host-lifecycle.ts`);

const deleteRequest = (id: string, origin?: string) =>
  new Request(`http://hub.test/api/hosts/${id}`, {
    method: "DELETE",
    headers: origin === undefined ? {} : { origin },
  });

test("guardDeleteHost requires the exact ALLOWED_ORIGIN, rejecting absent or mismatched Origin", () => {
  // Absent Origin is rejected here (stricter than the generic state-changing check).
  expect(guardDeleteHost(deleteRequest(VALID_ID), VALID_ID)?.status).toBe(403);
  expect(guardDeleteHost(deleteRequest(VALID_ID, "https://evil.example"), VALID_ID)?.status).toBe(403);
  expect(guardDeleteHost(deleteRequest(VALID_ID, "http://localhost:3000"), VALID_ID)?.status).toBe(403);
  // With the exact allowed origin, an invalid UUID is a 400 and a valid UUID passes.
  expect(guardDeleteHost(deleteRequest(VALID_ID, process.env.ALLOWED_ORIGIN!), "not-a-uuid")?.status).toBe(400);
  expect(guardDeleteHost(deleteRequest(VALID_ID, process.env.ALLOWED_ORIGIN!), VALID_ID)).toBeNull();
});

test("hostLifecycleRoutes ignores unrelated paths and methods", async () => {
  expect(await hostLifecycleRoutes(new Request("http://hub.test/api/hosts"), "/api/hosts", "GET")).toBeNull();
  expect(await hostLifecycleRoutes(deleteRequest(VALID_ID, process.env.ALLOWED_ORIGIN!), "/api/hosts", "POST")).toBeNull();
  expect(await hostLifecycleRoutes(deleteRequest(VALID_ID, process.env.ALLOWED_ORIGIN!), "/api/other/a0000000-0000-4000-8000-0000000000a1", "DELETE")).toBeNull();
});

test("DELETE /api/hosts/:id rejects bad origin (403) and bad UUID (400) before touching the DB", async () => {
  dbStatements.length = 0;
  let res = await hostLifecycleRoutes(deleteRequest(VALID_ID, "https://evil.example"), `/api/hosts/${VALID_ID}`, "DELETE");
  expect(res?.status).toBe(403);
  res = await hostLifecycleRoutes(deleteRequest("nope", process.env.ALLOWED_ORIGIN!), "/api/hosts/nope", "DELETE");
  expect(res?.status).toBe(400);
  expect(dbStatements).toEqual([]);
  expect(socketClosures).toEqual([]);
  expect(auditCalls).toEqual([]);
});

test("DELETE /api/hosts/:id returns 404 for an unknown host", async () => {
  hostRow = null;
  dbStatements.length = 0;
  socketClosures.length = 0;
  auditCalls.length = 0;
  const res = await hostLifecycleRoutes(deleteRequest(VALID_ID, process.env.ALLOWED_ORIGIN!), `/api/hosts/${VALID_ID}`, "DELETE");
  expect(res?.status).toBe(404);
  expect(dbStatements.some(sql => /DELETE FROM agents/.test(sql))).toBe(true);
  expect(socketClosures).toEqual([]);
  expect(auditCalls).toEqual([]);
});

test("DELETE /api/hosts/:id atomically deletes first, then closes the socket and audits without secrets", async () => {
  hostRow = { id: VALID_ID, hostname: "web-01" };
  dbStatements.length = 0;
  socketClosures.length = 0;
  auditCalls.length = 0;
  events.length = 0;
  const res = await hostLifecycleRoutes(deleteRequest(VALID_ID, process.env.ALLOWED_ORIGIN!), `/api/hosts/${VALID_ID}`, "DELETE");
  expect(res?.status).toBe(200);
  expect(await res!.json()).toEqual({ ok: true, id: VALID_ID });
  expect(events).toEqual(["db:DELETE", "closeAgentSocket", "audit:host.deleted"]);
  expect(socketClosures).toEqual([{ id: VALID_ID, code: WS_CLOSE_AGENT_REVOKED, reason: "Host deleted" }]);
  expect(dbStatements.some(sql => /DELETE FROM agents WHERE id=/.test(sql) && /RETURNING/i.test(sql))).toBe(true);
  expect(auditCalls).toEqual([{ action: "host.deleted", targetId: VALID_ID, data: { hostname: "web-01" } }]);
  // The audit payload must stay non-secret.
  expect(JSON.stringify(auditCalls[0].data)).not.toMatch(/secret|token|password/i);
});

test("DELETE /api/hosts/:id concurrent requests only succeed and audit once", async () => {
  hostRow = { id: VALID_ID, hostname: "web-01" };
  dbStatements.length = 0;
  socketClosures.length = 0;
  auditCalls.length = 0;
  const [r1, r2] = await Promise.all([
    hostLifecycleRoutes(deleteRequest(VALID_ID, process.env.ALLOWED_ORIGIN!), `/api/hosts/${VALID_ID}`, "DELETE"),
    hostLifecycleRoutes(deleteRequest(VALID_ID, process.env.ALLOWED_ORIGIN!), `/api/hosts/${VALID_ID}`, "DELETE"),
  ]);
  expect([r1?.status, r2?.status].sort()).toEqual([200, 404]);
  expect(socketClosures).toHaveLength(1);
  expect(auditCalls).toHaveLength(1);
});

// ---------------------------------------------------------------------------
// Web: session permission helper (pure)
// ---------------------------------------------------------------------------

test("sessionPermissions only allows revoking other active sessions", () => {
  const base = { id: "s0000000-0000-4000-8000-0000000000c2", created_at: "", last_seen_at: "", expires_at: "", user_agent: null, ip: null };
  expect(sessionPermissions({ ...base, revoked_at: null, current: true })).toEqual({ revoked: false, canRevoke: false });
  expect(sessionPermissions({ ...base, revoked_at: null, current: false })).toEqual({ revoked: false, canRevoke: true });
  expect(sessionPermissions({ ...base, revoked_at: "2026-01-01T00:00:00.000Z", current: false })).toEqual({ revoked: true, canRevoke: false });
});

// ---------------------------------------------------------------------------
// Web UI: Happy DOM scenarios in isolated subprocesses (see home-ui.test.ts)
// ---------------------------------------------------------------------------

async function scenario(name: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", new URL("../apps/web/test-fixtures/host-lifecycle-ui.tsx", import.meta.url).pathname, name], {
    env: { PATH: process.env.PATH || "", NODE_ENV: "development" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(`Host lifecycle UI scenario ${name} failed: ${stderr || stdout}`);
  return JSON.parse(stdout);
}

test("embedding consent checkbox is unchecked by default and only submits true when checked", async () => {
  const { initiallyUnchecked, changeValue, payloadOff, payloadOn } = await scenario("consent");
  expect(initiallyUnchecked).toBe(true);
  expect(changeValue).toBe(true);
  expect(payloadOff).toEqual({ resolution: "Restarted the failed unit and verified recovery.", embeddingConsent: false });
  expect(payloadOn).toEqual({ resolution: "Restarted the failed unit and verified recovery.", embeddingConsent: true });
});

test("session manager lists sessions, confirms before sign-out-all and per-session revoke", async () => {
  const { initial, confirmAllVisible, logoutSentBeforeConfirm, afterLogoutAll, afterFirstClick, afterConfirm } = await scenario("sessions");
  expect(initial.requests).toEqual(["GET /api/auth/sessions"]);
  expect(initial.counts).toBe("2 active · 1 revoked · 3 recorded");
  expect(initial.cards.some((card: string) => card.includes("Current") && card.includes("Active"))).toBe(true);
  expect(initial.cards.some((card: string) => card.includes("Revoked"))).toBe(true);
  expect(initial.cards.some((card: string) => card.includes("fixture-other/2.0") && card.includes("Revoke"))).toBe(true);
  // Inline confirmation: the first click must not send anything.
  expect(confirmAllVisible).toBe(true);
  expect(logoutSentBeforeConfirm).toBe(false);
  expect(afterLogoutAll.logoutSent).toBe(true);
  expect(afterLogoutAll.loggedOutAll).toBe(true);
  expect(afterFirstClick.confirmVisible).toBe(true);
  expect(afterFirstClick.deleteSent).toBe(false);
  expect(afterConfirm.deleteSent).toBe(true);
  expect(afterConfirm.counts).toBe("1 active · 2 revoked · 3 recorded");
});

test("host controls validate thresholds, confirm lifecycle actions and clear the rotated secret on host switch", async () => {
  const {
    initial, invalidSave, validSave, revokeFirstClick, revokeConfirmed,
    afterRotate, afterHostSwitch, deleteFirstClick, deleteConfirmed, parse,
  } = await scenario("host-controls");
  // Effective thresholds and persisted alert-condition badges are shown.
  expect(initial.cpuValue).toBe("80");
  expect(initial.memoryValue).toBe("");
  expect(initial.diskValue).toBe("70");
  expect(initial.overrideBadge).toContain("Per-host override active");
  expect(initial.conditions).toEqual(["cpu: breaching ×2", "memory: ok"]);
  expect(initial.secretVisible).toBeNull();
  // Invalid input blocks the PUT with a validation error.
  expect(invalidSave.putSent).toBe(false);
  expect(invalidSave.alert).toContain("CPU");
  expect(validSave.putSent).toBe(true);
  // Revoke requires inline confirmation before any POST.
  expect(revokeFirstClick.confirmVisible).toBe(true);
  expect(revokeFirstClick.revokeSent).toBe(false);
  expect(revokeConfirmed.revokeSent).toBe(true);
  // Rotate returns the one-time secret, displayed in memory only.
  expect(afterRotate.rotateSent).toBe(true);
  expect(afterRotate.secretVisible).toBe("fixture-one-time-secret-abc123");
  // Switching hosts clears the rotated secret.
  expect(afterHostSwitch.secretVisible).toBeNull();
  // Delete requires inline confirmation before the DELETE and clears selection.
  expect(deleteFirstClick.confirmVisible).toBe(true);
  expect(deleteFirstClick.deleteSent).toBe(false);
  expect(deleteConfirmed.deleteSent).toBe(true);
  expect(deleteConfirmed.deleted).toBe(true);
  // Threshold field parser contract.
  expect(parse.empty).toEqual({ ok: true, value: null });
  expect(parse.ok).toEqual({ ok: true, value: 88 });
  expect(parse.invalid).toMatchObject({ ok: false });
  expect(parse.invalid).toHaveProperty("error");
  expect(parse.nan).toMatchObject({ ok: false });
  expect(parse.nan).toHaveProperty("error");
});

test("the admin account menu links to /sessions beside drift and memory", async () => {
  const { sessionsLink, menuLinks } = await scenario("menu");
  expect(sessionsLink).toEqual({ href: "/sessions", text: "Sessions" });
  expect(menuLinks.map((link: { href: string }) => link.href)).toEqual(["/drift", "/memory", "/sessions"]);
});
