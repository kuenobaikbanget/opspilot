import { expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  LIST_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  HOST_QUERY_MAX_LENGTH,
  MAX_DOCKER_LOGS_PROBES,
  MAX_SERVICE_STATUS_PROBES,
  RESOLUTION_MIN_LENGTH,
  RESOLUTION_MAX_LENGTH,
  escapeLike,
  parseHostListQuery,
  parseListQuery,
  parseResolveIncidentRequest,
  planInvestigationTools,
} from "../packages/contracts/src/host-lifecycle";
import { WS_CLOSE_AGENT_REVOKED } from "../packages/contracts/src/index";
import { sessionPermissions } from "../apps/web/components/session-manager";
import { guardDeleteHost, hostLifecycleRoutes, type HostLifecycleDeps } from "../apps/hub/src/host-lifecycle";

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
  // The focused disk plan has no process, kernel or service probes at all.
  const plan = planInvestigationTools("disk", [
    { name: "nginx.service", runtime: "systemd" },
    { name: "storefront", runtime: "docker" },
  ]);
  expect(plan).toEqual([["disk_usage"]]);
  expect(plan.some(([tool]) => tool === "top_processes" || tool === "oom_events" || tool === "docker_logs")).toBe(false);
});

test("planInvestigationTools never guesses a hardcoded service when nothing is observed", () => {
  const plan = planInvestigationTools("cpu", []);
  expect(plan).toEqual([["disk_usage"], ["listening_ports"], ["top_processes"], ["oom_events"]]);
  expect(plan.flat().some(tool => tool === "nginx")).toBe(false);
});

test("planInvestigationTools schedules top_processes and oom_events for non-disk categories only", () => {
  for (const category of ["cpu", "memory", "service", "manual"]) {
    const plan = planInvestigationTools(category, []);
    expect(plan).toContainEqual(["top_processes"]);
    expect(plan).toContainEqual(["oom_events"]);
  }
  const diskPlan = planInvestigationTools("disk", []);
  expect(diskPlan.some(([tool]) => tool === "top_processes" || tool === "oom_events")).toBe(false);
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
  expect(plan.slice(0, 4)).toEqual([["disk_usage"], ["listening_ports"], ["top_processes"], ["oom_events"]]);
  // Each observed systemd unit gets service_status paired with recent_logs.
  expect(plan.slice(4)).toEqual([
    ["service_status", "nginx.service"],
    ["recent_logs", "nginx.service"],
    ["service_status", "postgres.service"],
    ["recent_logs", "postgres.service"],
    ["service_status", "redis.service"],
    ["recent_logs", "redis.service"],
  ]);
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

test("planInvestigationTools adds bounded docker_logs probes for strictly validated observed containers", () => {
  const services = [
    { name: "storefront", runtime: "docker" },
    { name: "storefront", runtime: "docker" },
    { name: "worker.1", runtime: "docker" },
    { name: "cache-redis", runtime: "docker" },
    { name: "skipped-because-over-cap", runtime: "docker" },
  ];
  const plan = planInvestigationTools("service", services);
  const logProbes = plan.filter(([tool]) => tool === "docker_logs").map(([, name]) => name);
  // Observed order is kept, duplicates collapse, and the probe count is capped.
  expect(logProbes).toEqual(["storefront", "worker.1"]);
  expect(logProbes.length).toBeLessThanOrEqual(MAX_DOCKER_LOGS_PROBES);
  expect(MAX_DOCKER_LOGS_PROBES).toBe(2);
  expect(plan).toContainEqual(["docker_status"]);
  // No docker probes at all without an observed docker workload.
  expect(planInvestigationTools("service", [{ name: "nginx.service", runtime: "systemd" }]).some(([t]) => t === "docker_logs")).toBe(false);
});

test("planInvestigationTools skips malformed or unsafe unit names", () => {
  const services = [
    { name: "rm -rf /.service", runtime: "systemd" },
    { name: "no-suffix", runtime: "systemd" },
    { name: `${"x".repeat(80)}.service`, runtime: "systemd" },
    { name: ".hidden.service", runtime: "systemd" },
    { name: "ok.service", runtime: "systemd" },
  ];
  const plan = planInvestigationTools("cpu", services);
  const probed = plan.filter(([tool]) => tool === "service_status").map(([, unit]) => unit);
  expect(probed).toEqual(["ok.service"]);
  expect(plan.filter(([tool]) => tool === "recent_logs").map(([, unit]) => unit)).toEqual(["ok.service"]);
});

test("planInvestigationTools never probes unsafe container names with docker_logs", () => {
  const services = [
    { name: "--tail", runtime: "docker" },
    { name: "-storefront", runtime: "docker" },
    { name: "store;front", runtime: "docker" },
    { name: "store front", runtime: "docker" },
    { name: "", runtime: "docker" },
    { name: `${"x".repeat(129)}`, runtime: "docker" },
    { name: ".hidden", runtime: "docker" },
  ];
  const plan = planInvestigationTools("cpu", services);
  // docker_status still runs because a docker workload was observed, but no
  // unsafe name is ever passed as a docker_logs target.
  expect(plan).toContainEqual(["docker_status"]);
  expect(plan.filter(([tool]) => tool === "docker_logs")).toEqual([]);
});

// ---------------------------------------------------------------------------
// Hub: DELETE /api/hosts/:id guard and route (dependencies injected, no global mocks)
// ---------------------------------------------------------------------------

const VALID_ID = "a0000000-0000-4000-8000-0000000000a1";
const ALLOWED_ORIGIN = "https://ops.example.test";

type AuditCall = { action: string; targetId: string | null; data: object };

function makeLifecycleFixture(initialHost: { id: string; hostname: string } | null = { id: VALID_ID, hostname: "web-01" }) {
  const auditCalls: AuditCall[] = [];
  const dbStatements: string[] = [];
  const socketClosures: { id: string; code: number; reason: string }[] = [];
  const events: string[] = [];
  let hostRow = initialHost ? { ...initialHost } : null;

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
  ) as unknown as SQL;

  const deps: HostLifecycleDeps = {
    db: fakeDb,
    audit: async (action: string, targetId: string | null, data: object = {}) => {
      events.push(`audit:${action}`);
      auditCalls.push({ action, targetId, data });
    },
    closeAgentSocket: (id: string, code: number, reason: string) => {
      events.push("closeAgentSocket");
      socketClosures.push({ id, code, reason });
      return true;
    },
    allowedOrigin: ALLOWED_ORIGIN,
  };

  return { deps, auditCalls, dbStatements, socketClosures, events };
}

const deleteRequest = (id: string, origin?: string) =>
  new Request(`http://hub.test/api/hosts/${id}`, {
    method: "DELETE",
    headers: origin === undefined ? {} : { origin },
  });

test("guardDeleteHost requires the exact ALLOWED_ORIGIN, rejecting absent or mismatched Origin", () => {
  // Absent Origin is rejected here (stricter than the generic state-changing check).
  expect(guardDeleteHost(deleteRequest(VALID_ID), VALID_ID, ALLOWED_ORIGIN)?.status).toBe(403);
  expect(guardDeleteHost(deleteRequest(VALID_ID, "https://evil.example"), VALID_ID, ALLOWED_ORIGIN)?.status).toBe(403);
  expect(guardDeleteHost(deleteRequest(VALID_ID, "http://localhost:3000"), VALID_ID, ALLOWED_ORIGIN)?.status).toBe(403);
  // With the exact allowed origin, an invalid UUID is a 400 and a valid UUID passes.
  expect(guardDeleteHost(deleteRequest(VALID_ID, ALLOWED_ORIGIN), "not-a-uuid", ALLOWED_ORIGIN)?.status).toBe(400);
  expect(guardDeleteHost(deleteRequest(VALID_ID, ALLOWED_ORIGIN), VALID_ID, ALLOWED_ORIGIN)).toBeNull();
});

test("hostLifecycleRoutes ignores unrelated paths and methods", async () => {
  const { deps } = makeLifecycleFixture();
  expect(await hostLifecycleRoutes(new Request("http://hub.test/api/hosts"), "/api/hosts", "GET", deps)).toBeNull();
  expect(await hostLifecycleRoutes(deleteRequest(VALID_ID, ALLOWED_ORIGIN), "/api/hosts", "POST", deps)).toBeNull();
  expect(await hostLifecycleRoutes(deleteRequest(VALID_ID, ALLOWED_ORIGIN), "/api/other/a0000000-0000-4000-8000-0000000000a1", "DELETE", deps)).toBeNull();
});

test("DELETE /api/hosts/:id rejects bad origin (403) and bad UUID (400) before touching the DB", async () => {
  const { deps, dbStatements, socketClosures, auditCalls } = makeLifecycleFixture();
  let res = await hostLifecycleRoutes(deleteRequest(VALID_ID, "https://evil.example"), `/api/hosts/${VALID_ID}`, "DELETE", deps);
  expect(res?.status).toBe(403);
  res = await hostLifecycleRoutes(deleteRequest("nope", ALLOWED_ORIGIN), "/api/hosts/nope", "DELETE", deps);
  expect(res?.status).toBe(400);
  expect(dbStatements).toEqual([]);
  expect(socketClosures).toEqual([]);
  expect(auditCalls).toEqual([]);
});

test("DELETE /api/hosts/:id returns 404 for an unknown host", async () => {
  const { deps, dbStatements, socketClosures, auditCalls } = makeLifecycleFixture(null);
  const res = await hostLifecycleRoutes(deleteRequest(VALID_ID, ALLOWED_ORIGIN), `/api/hosts/${VALID_ID}`, "DELETE", deps);
  expect(res?.status).toBe(404);
  expect(dbStatements.some(sql => /DELETE FROM agents/.test(sql))).toBe(true);
  expect(socketClosures).toEqual([]);
  expect(auditCalls).toEqual([]);
});

test("DELETE /api/hosts/:id atomically deletes first, then closes the socket and audits without secrets", async () => {
  const { deps, dbStatements, socketClosures, auditCalls, events } = makeLifecycleFixture();
  const res = await hostLifecycleRoutes(deleteRequest(VALID_ID, ALLOWED_ORIGIN), `/api/hosts/${VALID_ID}`, "DELETE", deps);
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
  const { deps, socketClosures, auditCalls } = makeLifecycleFixture();
  const [r1, r2] = await Promise.all([
    hostLifecycleRoutes(deleteRequest(VALID_ID, ALLOWED_ORIGIN), `/api/hosts/${VALID_ID}`, "DELETE", deps),
    hostLifecycleRoutes(deleteRequest(VALID_ID, ALLOWED_ORIGIN), `/api/hosts/${VALID_ID}`, "DELETE", deps),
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

test("the slim header account menu holds only Sessions and Sign out while ops routes live in the dock island", async () => {
  const { sessionsLink, menuLinks, menuButtons, cluster, navLabel, navLinks, utilsIsland, paletteTrigger, popovers, headerSettings, headerJump } = await scenario("menu");
  // Account menu: account/session actions only, no secondary ops pages.
  expect(sessionsLink).toEqual({ href: "/sessions", text: "Sessions" });
  expect(menuLinks.map((link: { href: string }) => link.href)).toEqual(["/sessions"]);
  expect(menuButtons).toContain("Sign out");
  // Slim header: no standalone provider settings gear or desktop search bar.
  expect(headerSettings).toBe(false);
  expect(headerJump).toBe(false);
  // Left island: the five core routes, none active on /sessions.
  expect(cluster).toBe(true);
  expect(navLabel).toBe("Main navigation");
  expect(navLinks.map((link: { href: string }) => link.href)).toEqual(["/", "/hosts", "/services", "/incidents", "/assistant"]);
  expect(navLinks.filter((link: { current: string | null }) => link.current === "page")).toEqual([]);
  // Right island: command palette trigger plus quick-add and operations popovers.
  expect(utilsIsland).toBe(true);
  expect(paletteTrigger).toMatchObject({ haspopup: "dialog", keyshortcuts: "Control+K Meta+K" });
  expect(typeof paletteTrigger.controls).toBe("string");
  expect(popovers.map((pop: { trigger: string | null }) => pop.trigger)).toEqual(["Quick add", "Operations and settings"]);
  expect(popovers[0].links.map((link: { href: string }) => link.href)).toEqual(["/connect", "/new-monitor"]);
  expect(popovers[1].links.map((link: { href: string }) => link.href)).toEqual(["/drift", "/security", "/memory", "/notifications", "/providers", "/skills"]);
  expect(popovers[1].triggerCurrent).toBeNull();
});
