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
  top_categories: [{ category: "ssh_bruteforce", count: 1 }],
};

let securityStatus = scenario === "error" ? 503 : 200;
let escalateStatus = scenario === "escalate-failure" ? 500 : 201;
const hangSecurity = scenario === "loading";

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
    return json({ events: fixtureEvents, total: fixtureEvents.length, limit: 200, offset: 0 });
  }
  const escalate = /^\/api\/security\/events\/([^/]+)\/escalate$/.exec(path);
  if (escalate && init?.method === "POST") {
    if (escalateStatus !== 201) return json({ error: "Fixture escalation outage" }, escalateStatus);
    return json({ ok: true, id: escalate[1], incident_id: "i0000000-0000-4000-8000-000000000099", created: true }, 201);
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

try {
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
    default:
      throw new Error(`Unknown scenario: ${scenario}`);
  }
} finally {
  await act(async () => { root.unmount(); });
  await closeDom();
}
