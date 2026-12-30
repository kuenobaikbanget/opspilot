import { closeDom } from "../../../tests/fixtures/home-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import type { HostList } from "../../../packages/contracts/src/index";
import type { SecurityEventRecord, SecuritySummaryResponse } from "../../../packages/contracts/src/security";
import WorkspaceLayout from "../app/(workspace)/layout";
import SecurityPage from "../app/(workspace)/security/page";

const scenario = process.argv[2];
const requests: string[] = [];
const navigations: string[] = [];
const now = () => Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

const webId = "a0000000-0000-4000-8000-000000000001";
const backupId = "a0000000-0000-4000-8000-000000000002";

const fleet: HostList = {
  hosts: [
    {
      id: webId, hostname: "web-01", status: "online", version: "fixture",
      protocol_version: 2, capabilities: ["telemetry", "security_events"],
      created_at: iso(now() - 86_400_000), last_seen_at: iso(now()), sampled_at: iso(now()),
      cpu_percent: 12, memory_percent: 61, disk_percent: 44,
    },
    {
      id: backupId, hostname: "backup-01", status: "offline", version: "fixture",
      protocol_version: 2, capabilities: ["telemetry"],
      created_at: iso(now() - 86_400_000), last_seen_at: iso(now() - 600_000), sampled_at: iso(now() - 600_000),
      cpu_percent: 12, memory_percent: 38, disk_percent: 71,
    },
  ],
  total: 2, online: 1, limit: 100, observed_at: iso(now()), stale_after_seconds: 60,
  thresholds: { cpu_percent: 95, memory_percent: 90, disk_percent: 90 },
};

const fixtureEvents: SecurityEventRecord[] = [
  {
    id: "e0000000-0000-4000-8000-000000000001",
    agent_id: null,
    source: "hub_auth",
    category: "auth_failure",
    severity: "medium",
    rule_name: "admin_login_failed",
    src_ip: "192.0.2.10",
    target_service: null,
    event_count: 3,
    window_seconds: 60,
    summary: "3 failed admin sign-in attempts",
    details: { attempts: 3 },
    incident_id: null,
    triage_status: "open",
    triaged_at: null,
    triaged_by: null,
    triage_note: null,
    observed_at: iso(now() - 60_000),
    created_at: iso(now() - 60_000),
  },
  {
    id: "e0000000-0000-4000-8000-000000000002",
    agent_id: webId,
    source: "ids_fail2ban",
    category: "ssh_bruteforce",
    severity: "high",
    rule_name: "fail2ban_ban:sshd",
    src_ip: "198.51.100.23",
    target_service: "sshd",
    event_count: 12,
    window_seconds: 30,
    summary: "fail2ban ban in jail sshd: 12 events from 198.51.100.23",
    details: { jail: "sshd", action: "ban" },
    incident_id: null,
    triage_status: "open",
    triaged_at: null,
    triaged_by: null,
    triage_note: null,
    observed_at: iso(now() - 120_000),
    created_at: iso(now() - 120_000),
  },
  {
    id: "e0000000-0000-4000-8000-000000000003",
    agent_id: webId,
    source: "agent_port_drift",
    category: "port_exposed",
    severity: "high",
    rule_name: "listening_port_opened",
    src_ip: null,
    target_service: null,
    event_count: 1,
    window_seconds: 0,
    summary: "new listening tcp port 8080 on 0.0.0.0",
    details: { bind: "0.0.0.0", port: 8080, proto: "tcp" },
    incident_id: "i0000000-0000-4000-8000-000000000001",
    triage_status: "acknowledged",
    triaged_at: iso(now() - 30_000),
    triaged_by: "admin",
    triage_note: "Known maintenance window",
    observed_at: iso(now() - 180_000),
    created_at: iso(now() - 180_000),
  },
  {
    id: "e0000000-0000-4000-8000-000000000004",
    agent_id: backupId,
    source: "agent_fim",
    category: "config_tamper",
    severity: "critical",
    rule_name: "security_file_modified",
    src_ip: null,
    target_service: null,
    event_count: 1,
    window_seconds: 0,
    summary: "security file modified: /etc/ssh/sshd_config",
    details: { path: "/etc/ssh/sshd_config", sha256Prefix: "e7a7672885cd4dbb" },
    incident_id: null,
    triage_status: "open",
    triaged_at: null,
    triaged_by: null,
    triage_note: null,
    observed_at: iso(now() - 240_000),
    created_at: iso(now() - 240_000),
  },
];

const fixtureSummary: SecuritySummaryResponse = {
  window_hours: 24,
  total: 4,
  escalated: 1,
  by_severity: { low: 0, medium: 1, high: 2, critical: 1 },
  by_source: { hub_auth: 1, agent_port_drift: 1, agent_fim: 1, ids_fail2ban: 1, ids_crowdsec: 0 },
  by_triage: { open: 3, acknowledged: 1, dismissed: 0 },
  top_categories: [{ category: "ssh_bruteforce", count: 1 }],
};

let securityStatus = scenario === "error" ? 503 : 200;
let escalateStatus = scenario === "escalate-failure" ? 500 : 201;
let triageStatus = scenario === "triage-failure" ? 500 : 200;
const hangSecurity = scenario === "loading";

// Mutable copy so triage/escalate mutations persist across re-renders in a scenario.
const mutableEvents = fixtureEvents.map((event) => ({ ...event }));

const fixtureFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), window.location.href);
  const path = url.pathname;
  requests.push(`${init?.method ?? "GET"} ${path}${url.search}`);
  const json = (value: unknown, status = 200) => Response.json(value, { status });

  if (path === "/api/auth/me") return json({ authenticated: true, role: "admin" });
  if (path === "/api/hosts") return json(fleet);
  if (path === "/api/incidents") return json([]);
  if (path === "/api/services") return json({ endpoints: [] });
  if (path === "/api/ai/providers") return json({ providers: [], encryptionConfigured: false });
  if (path === "/api/security/summary" || path === "/api/security/events") {
    if (hangSecurity) return new Promise<Response>(() => {});
    if (securityStatus !== 200) return json({ error: "Fixture security outage" }, securityStatus);
    if (path === "/api/security/summary") {
      const hours = Number(url.searchParams.get("hours") ?? "24");
      return json({ ...fixtureSummary, window_hours: hours });
    }
    // Apply server-side filters the way the Hub would, so the fixture exercises
    // the same code path the component relies on.
    const scope = url.searchParams.get("scope");
    const agentId = url.searchParams.get("agentId");
    const severity = url.searchParams.get("severity");
    const source = url.searchParams.get("source");
    const category = url.searchParams.get("category");
    const triageStatusParam = url.searchParams.get("triageStatus");
    const srcIp = url.searchParams.get("srcIp");
    const q = url.searchParams.get("q");
    const escalated = url.searchParams.get("escalated");
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const offset = Number(url.searchParams.get("offset") ?? "0");
    let filtered = mutableEvents;
    if (scope === "hub") filtered = filtered.filter((e) => e.agent_id === null);
    if (scope === "host") filtered = filtered.filter((e) => e.agent_id !== null);
    if (agentId) filtered = filtered.filter((e) => e.agent_id === agentId);
    if (severity) filtered = filtered.filter((e) => e.severity === severity);
    if (source) filtered = filtered.filter((e) => e.source === source);
    if (category) filtered = filtered.filter((e) => e.category === category);
    if (triageStatusParam) filtered = filtered.filter((e) => e.triage_status === triageStatusParam);
    if (srcIp) filtered = filtered.filter((e) => e.src_ip === srcIp);
    if (q) filtered = filtered.filter((e) => e.rule_name.toLowerCase().includes(q.toLowerCase()));
    if (escalated === "true") filtered = filtered.filter((e) => e.incident_id !== null);
    if (escalated === "false") filtered = filtered.filter((e) => e.incident_id === null);
    const page = filtered.slice(offset, offset + limit);
    return json({ events: page, total: filtered.length, limit, offset });
  }
  const singleEvent = /^\/api\/security\/events\/([^/]+)$/.exec(path);
  if (singleEvent && (init?.method ?? "GET") === "GET") {
    if (hangSecurity) return new Promise<Response>(() => {});
    if (securityStatus !== 200) return json({ error: "Fixture security outage" }, securityStatus);
    const id = singleEvent[1];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return json({ error: "Invalid security event id", code: "invalid_request" }, 400);
    }
    const found = mutableEvents.find((e) => e.id === id);
    if (!found) return json({ error: "Security event not found", code: "invalid_request" }, 404);
    return json({ event: found });
  }
  const escalate = /^\/api\/security\/events\/([^/]+)\/escalate$/.exec(path);
  if (escalate && init?.method === "POST") {
    if (escalateStatus !== 201) return json({ error: "Fixture escalation outage" }, escalateStatus);
    const event = mutableEvents.find((e) => e.id === escalate[1]);
    if (event) event.incident_id = "i0000000-0000-4000-8000-000000000099";
    return json({ ok: true, id: escalate[1], incident_id: "i0000000-0000-4000-8000-000000000099", created: true }, 201);
  }
  const triage = /^\/api\/security\/events\/([^/]+)\/triage$/.exec(path);
  if (triage && init?.method === "POST") {
    if (triageStatus !== 200) return json({ error: "Fixture triage outage" }, triageStatus);
    const body = JSON.parse(String(init?.body ?? "{}")) as { status: string; note?: string };
    const event = mutableEvents.find((e) => e.id === triage[1]);
    const triagedAt = body.status === "open" ? null : iso(now());
    if (event) {
      event.triage_status = body.status as SecurityEventRecord["triage_status"];
      event.triaged_at = triagedAt;
      event.triaged_by = body.status === "open" ? null : "admin";
      event.triage_note = body.note ?? null;
    }
    return json({
      ok: true,
      id: triage[1],
      triage_status: body.status,
      triaged_at: triagedAt,
      triaged_by: body.status === "open" ? null : "admin",
      triage_note: body.note ?? null,
    });
  }
  throw new Error(`Unexpected fixture request: ${init?.method ?? "GET"} ${path}`);
};
Object.assign(globalThis, { fetch: fixtureFetch });
Object.assign(window, { fetch: fixtureFetch });

const container = window.document.createElement("div");
window.document.body.append(container);
const root = createRoot(container);
const document = window.document;

function IncidentsStub() {
  return <main><h1>Incidents stub</h1></main>;
}

const routes = { "/security": SecurityPage, "/incidents": IncidentsStub };

const router: AppRouterInstance = {
  push: renderRoute,
  replace() { throw new Error("Unexpected fixture replace"); },
  back() { throw new Error("Unexpected fixture back"); },
  forward() { throw new Error("Unexpected fixture forward"); },
  refresh() { throw new Error("Unexpected fixture router refresh"); },
  prefetch() {},
  bfcacheId: "fixture",
};

function renderRoute(pathname: string) {
  navigations.push(pathname);
  const Page = routes[pathname as keyof typeof routes];
  if (!Page) throw new Error(`Unexpected fixture route: ${pathname}`);
  window.history.pushState(null, "", pathname);
  root.render(
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value={pathname}>
        <WorkspaceLayout><Page /></WorkspaceLayout>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>,
  );
}

const snapshot = () => ({
  summary: document.querySelector(".security-summary")?.textContent ?? null,
  eventsPanel: document.querySelector('[aria-labelledby="security-events-title"]')?.textContent ?? null,
  detailPanel: document.querySelector(".security-detail-panel")?.textContent ?? null,
  alerts: [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent),
  statuses: [...document.querySelectorAll('[role="status"]')].map((element) => element.textContent),
  actions: [...document.querySelectorAll(".security-row-actions")].map((element) => element.textContent),
  rowLabels: [...document.querySelectorAll(".security-row-main")].map((element) => element.getAttribute("aria-label")),
  pageText: document.querySelector("main")?.textContent ?? "",
  pagination: document.querySelector(".security-pagination")?.textContent ?? null,
});

async function click(predicate: (element: HTMLButtonElement) => boolean) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(predicate);
  if (!button) throw new Error("Missing button");
  await act(async () => { button.click(); });
}

const clickText = (label: string) => click((element) => element.textContent?.trim() === label);
const clickAria = (label: string) => click((element) => element.getAttribute("aria-label") === label);

async function setSelectByLabel(label: string, value: string) {
  const select = [...document.querySelectorAll<HTMLSelectElement>("select")].find(
    (element) => element.getAttribute("aria-label") === label,
  );
  if (!select) throw new Error(`Missing select aria-label=${label}`);
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

async function setInputByLabel(label: string, value: string) {
  const input = [...document.querySelectorAll<HTMLInputElement>("input")].find(
    (element) => element.getAttribute("aria-label") === label,
  );
  if (!input) throw new Error(`Missing input aria-label=${label}`);
  await act(async () => {
    // happy-dom does not synthesize React onChange for programmatic input events,
    // so invoke the controlled component's onChange prop directly.
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
    const props = propsKey ? (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey] : undefined;
    props?.onChange?.({ target: input, currentTarget: input });
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

try {
  // Pagination / shrink / page-2 deep-link scenarios: inflate with enough events to span pages.
  if (
    scenario === "pagination" ||
    scenario === "pagination-shrink" ||
    scenario === "filter-reset" ||
    scenario === "deep-link-page2"
  ) {
    for (let i = 0; i < 30; i++) {
      mutableEvents.push({
        ...fixtureEvents[1],
        id: `e0000000-0000-4000-8000-000000000${String(100 + i).padStart(3, "0")}`,
        rule_name: `pagination_rule_${i}`,
        observed_at: iso(now() - (300_000 + i * 1000)),
        created_at: iso(now() - (300_000 + i * 1000)),
      });
    }
  }

  await act(async () => renderRoute("/security"));

  switch (scenario) {
    case "reference": {
      const initial = snapshot();
      // Inspect the fail2ban row: detail panel shows recorded evidence.
      await clickAria("Inspect signal: fail2ban_ban:sshd (high, ids_fail2ban)");
      const inspected = snapshot();
      // Escalate the fail2ban signal: POST fires, row flips to Open incident.
      await clickAria("Escalate to incident: fail2ban_ban:sshd");
      const afterEscalate = snapshot();
      // Open the created incident from the same row.
      const openButtons = [...document.querySelectorAll<HTMLButtonElement>(".security-row-actions button")];
      const openCreated = openButtons.find((button) => button.textContent?.trim() === "Open incident" && button.closest(".security-row")?.textContent?.includes("fail2ban_ban:sshd"));
      if (!openCreated) throw new Error("Missing Open incident button on the escalated row");
      await act(async () => { openCreated.click(); });
      const afterOpen = snapshot();
      console.log(JSON.stringify({ initial, inspected, afterEscalate, afterOpen, requests, navigations }));
      break;
    }
    case "loading": {
      console.log(JSON.stringify({ initial: snapshot(), requests }));
      break;
    }
    case "error": {
      const failed = snapshot();
      securityStatus = 200;
      await clickText("Refresh");
      console.log(JSON.stringify({ failed, recovered: snapshot(), requests }));
      break;
    }
    case "escalate-failure": {
      await clickAria("Escalate to incident: fail2ban_ban:sshd");
      const button = [...document.querySelectorAll<HTMLButtonElement>("button")]
        .find((element) => element.getAttribute("aria-label") === "Escalate to incident: fail2ban_ban:sshd");
      console.log(JSON.stringify({ after: snapshot(), escalateButtonDisabled: button?.disabled ?? null, requests }));
      break;
    }
    case "hub-only": {
      await setSelectByLabel("Filter by host", "hub");
      console.log(JSON.stringify({ filtered: snapshot(), requests }));
      break;
    }
    case "triage": {
      // Inspect the fail2ban row, then acknowledge it with a note.
      await clickAria("Inspect signal: fail2ban_ban:sshd (high, ids_fail2ban)");
      // Let the detail panel render the triage controls.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      await setInputByLabel("Triage note", "Investigating with host owner");
      await clickAria("Acknowledge signal: fail2ban_ban:sshd");
      const afterAcknowledge = snapshot();
      // Reopen it again.
      await clickAria("Reopen signal: fail2ban_ban:sshd");
      const afterReopen = snapshot();
      console.log(JSON.stringify({ afterAcknowledge, afterReopen, requests }));
      break;
    }
    case "triage-failure": {
      await clickAria("Inspect signal: fail2ban_ban:sshd (high, ids_fail2ban)");
      await clickAria("Acknowledge signal: fail2ban_ban:sshd");
      console.log(JSON.stringify({ after: snapshot(), requests }));
      break;
    }
    case "triage-filter": {
      await setSelectByLabel("Filter by triage status", "acknowledged");
      console.log(JSON.stringify({ filtered: snapshot(), requests }));
      break;
    }
    case "pagination": {
      const initial = snapshot();
      await clickAria("Next page");
      const afterNext = snapshot();
      await clickAria("Previous page");
      const afterPrevious = snapshot();
      console.log(JSON.stringify({ initial, afterNext, afterPrevious, requests }));
      break;
    }
    case "deep-link": {
      // Simulate arriving via a citation deep link: set the query param and
      // notify useCitationParam via popstate, then let the loaded events apply it.
      await act(async () => {
        window.history.pushState(null, "", "/security?event=e0000000-0000-4000-8000-000000000002");
        window.dispatchEvent(new window.PopStateEvent("popstate"));
      });
      // Allow the effect chain (param -> events loaded -> selection) to settle.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      console.log(JSON.stringify({ initial: snapshot(), requests }));
      break;
    }
    case "partial-src-ip": {
      await setInputByLabel("Filter by source IP", "192.0");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
      const inputPartial = [...document.querySelectorAll<HTMLInputElement>("input")].find(
        (element) => element.getAttribute("aria-label") === "Filter by source IP",
      );
      const partial = {
        ...snapshot(),
        ariaInvalid: inputPartial?.getAttribute("aria-invalid") ?? null,
        hint: document.querySelector("#security-src-ip-hint")?.textContent ?? null,
        requestCount: requests.length,
      };
      await setInputByLabel("Filter by source IP", "192.0.2.10");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
      const valid = {
        ...snapshot(),
        ariaInvalid: inputPartial?.getAttribute("aria-invalid") ?? null,
        hint: document.querySelector("#security-src-ip-hint")?.textContent ?? null,
      };
      console.log(JSON.stringify({ partial, valid, requests }));
      break;
    }
    case "pagination-shrink": {
      await clickAria("Next page");
      const onPage2 = snapshot();
      // Changing summary window only fetches summary; stays on page 2 with no events refetch.
      const beforeHoursChange = requests.length;
      await setSelectByLabel("Summary window", "72");
      const afterHoursRequests = requests.slice(beforeHoursChange);
      const afterHours = snapshot();
      // Shrink dataset below page size while on page 2, then trigger Refresh.
      mutableEvents.length = 20;
      await clickText("Refresh");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      const afterShrink = snapshot();
      console.log(JSON.stringify({ onPage2, afterHoursRequests, afterHours, afterShrink, requests }));
      break;
    }
    case "filter-reset": {
      await clickAria("Next page");
      const beforeFilter = requests.length;
      await setSelectByLabel("Filter by severity", "high");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      const afterFilterRequests = requests.slice(beforeFilter);
      console.log(JSON.stringify({ afterFilterRequests, after: snapshot(), requests }));
      break;
    }
    case "deep-link-page2": {
      // Event 129 is on page 2 (index 33, outside the first 25 events on page 1).
      const page2Id = "e0000000-0000-4000-8000-000000000129";
      await act(async () => {
        window.history.pushState(null, "", `/security?event=${page2Id}`);
        window.dispatchEvent(new window.PopStateEvent("popstate"));
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      const selected = snapshot();
      await clickAria("Acknowledge signal: pagination_rule_29");
      const afterTriage = snapshot();
      console.log(JSON.stringify({ selected, afterTriage, requests }));
      break;
    }
    case "deep-link-invalid": {
      await act(async () => {
        window.history.pushState(null, "", "/security?event=not-a-uuid");
        window.dispatchEvent(new window.PopStateEvent("popstate"));
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      console.log(JSON.stringify({ initial: snapshot(), requests }));
      break;
    }
    case "host-deep-link": {
      await act(async () => {
        window.history.pushState(null, "", `/security?host=${webId}`);
        window.dispatchEvent(new window.PopStateEvent("popstate"));
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      console.log(JSON.stringify({ filtered: snapshot(), requests }));
      break;
    }
    case "triage-note-clear": {
      await clickAria("Inspect signal: fail2ban_ban:sshd (high, ids_fail2ban)");
      await setInputByLabel("Triage note", "Draft note for fail2ban only");
      const noteInput = () =>
        [...document.querySelectorAll<HTMLInputElement>("input")].find(
          (element) => element.getAttribute("aria-label") === "Triage note",
        )?.value ?? null;
      const beforeSwitch = noteInput();
      await clickAria("Inspect signal: security_file_modified (critical, agent_fim)");
      const afterSwitch = noteInput();
      const beforeTriageRequests = requests.length;
      await clickAria("Acknowledge signal: security_file_modified");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      const afterTriageRequests = requests.slice(beforeTriageRequests);
      console.log(JSON.stringify({ beforeSwitch, afterSwitch, afterTriageRequests, after: snapshot() }));
      break;
    }
    default:
      throw new Error(`Unknown scenario: ${scenario}`);
  }
} finally {
  await act(async () => { root.unmount(); });
  await closeDom();
}
