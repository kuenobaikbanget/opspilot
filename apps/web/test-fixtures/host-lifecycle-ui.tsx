import { closeDom } from "../../../tests/fixtures/home-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import type { HostWithLifecycle } from "../../../packages/contracts/src/host-lifecycle";
import type { HostList } from "../../../packages/contracts/src/index";
import WorkspaceLayout from "../app/(workspace)/layout";
import { HostControls, parseThresholdField } from "../components/host-controls";
import { EmbeddingConsentCheckbox, buildResolvePayload } from "../app/(workspace)/incidents/incident-workspace";
import { SessionManager, sessionPermissions } from "../components/session-manager";

const scenario = process.argv[2];
const requests: string[] = [];
const iso = (ms: number) => new Date(ms).toISOString();
const now = Date.now();

const hostA: HostWithLifecycle = {
  id: "a0000000-0000-4000-8000-0000000000a1", hostname: "web-01", status: "online", version: "fixture",
  protocol_version: 2, capabilities: ["telemetry"], created_at: iso(now - 86_400_000),
  last_seen_at: iso(now), sampled_at: iso(now), cpu_percent: 42, memory_percent: 38, disk_percent: 51,
  revoked_at: null, last_rotated_at: null,
};
const hostB: HostWithLifecycle = { ...hostA, id: "a0000000-0000-4000-8000-0000000000b2", hostname: "db-01" };

const fleet: HostList = {
  hosts: [hostA, hostB], total: 2, online: 2, limit: 100, observed_at: iso(now),
  stale_after_seconds: 60, thresholds: { cpu_percent: 95, memory_percent: 90, disk_percent: 90 },
};

const thresholdsPayload = {
  thresholds: { cpu_percent: 80, memory_percent: null, disk_percent: 70 },
  conditions: [
    { agent_id: hostA.id, metric: "cpu", state: "breaching", consecutive: 2, cooldown_until: null, incident_id: null, updated_at: iso(now) },
    { agent_id: hostA.id, metric: "memory", state: "ok", consecutive: 0, cooldown_until: null, incident_id: null, updated_at: iso(now) },
  ],
  defaults: { cpu_percent: 95, memory_percent: 90, disk_percent: 90 },
  overridden: true,
};

const sessions = [
  { id: "s0000000-0000-4000-8000-0000000000c1", created_at: iso(now - 3_600_000), last_seen_at: iso(now - 60_000), expires_at: iso(now + 3_600_000), revoked_at: null, user_agent: "fixture-current/1.0", ip: "127.0.0.1", current: true },
  { id: "s0000000-0000-4000-8000-0000000000c2", created_at: iso(now - 7_200_000), last_seen_at: iso(now - 600_000), expires_at: iso(now + 3_600_000), revoked_at: null, user_agent: "fixture-other/2.0", ip: "10.0.0.8", current: false },
  { id: "s0000000-0000-4000-8000-0000000000c3", created_at: iso(now - 86_400_000), last_seen_at: iso(now - 86_000_000), expires_at: iso(now - 80_000_000), revoked_at: iso(now - 82_000_000), user_agent: "fixture-old/0.9", ip: "10.0.0.9", current: false },
];
let revokedSessionIds = new Set<string>();
let loggedOutAll = false;

const fixtureFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), window.location.href);
  const path = url.pathname;
  const method = init?.method ?? "GET";
  requests.push(`${method} ${path}`);
  const json = (value: unknown, status = 200) => Response.json(value, { status });

  if (path === "/api/auth/me") return json({ authenticated: true, role: "admin" });
  if (path === "/api/hosts" && method === "GET") return json(fleet);
  if (path === "/api/incidents") return json([]);
  if (path === "/api/services") return json({ endpoints: [] });
  if (path === "/api/auth/sessions" && method === "GET") {
    return json({
      sessions: sessions.map(s => ({ ...s, revoked_at: revokedSessionIds.has(s.id) ? iso(now - 1000) : s.revoked_at })),
    });
  }
  const revokeSession = /^\/api\/auth\/sessions\/([^/]+)$/.exec(path);
  if (revokeSession && method === "DELETE") {
    revokedSessionIds.add(revokeSession[1]);
    return json({ ok: true });
  }
  if (path === "/api/auth/logout-all" && method === "POST") {
    loggedOutAll = true;
    return json({ ok: true, revoked: 1 });
  }
  const hostThresholds = /^\/api\/hosts\/([^/]+)\/thresholds$/.exec(path);
  if (hostThresholds) {
    if (method === "GET") return json(thresholdsPayload);
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, number | null>;
      return json({ thresholds: { cpu_percent: 95, memory_percent: 90, disk_percent: 90, ...body } });
    }
    if (method === "DELETE") return json({ thresholds: { cpu_percent: 95, memory_percent: 90, disk_percent: 90 } });
  }
  const rotate = /^\/api\/agents\/([^/]+)\/rotate$/.exec(path);
  if (rotate && method === "POST") return json({ ok: true, agentId: rotate[1], agentSecret: "fixture-one-time-secret-abc123" });
  const revoke = /^\/api\/agents\/([^/]+)\/revoke$/.exec(path);
  if (revoke && method === "POST") return json({ ok: true, agentId: revoke[1], revoked: true });
  const deleteHostMatch = /^\/api\/hosts\/([^/]+)$/.exec(path);
  if (deleteHostMatch && method === "DELETE") return json({ ok: true, id: deleteHostMatch[1] });
  throw new Error(`Unexpected fixture request: ${method} ${path}`);
};
Object.assign(globalThis, { fetch: fixtureFetch });
Object.assign(window, { fetch: fixtureFetch });

const container = window.document.createElement("div");
window.document.body.append(container);
const root = createRoot(container);
const document = window.document;

async function click(predicate: (element: HTMLButtonElement) => boolean) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(predicate);
  if (!button) throw new Error("Missing button");
  await act(async () => { button.click(); });
  return button;
}
const clickText = (label: string) => click(element => element.textContent?.trim() === label);

async function setInput(id: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`#${id}`);
  if (!input) throw new Error(`Missing input #${id}`);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    // happy-dom does not synthesize React onChange for programmatic input events,
    // so invoke the controlled component's onChange prop directly.
    const propsKey = Object.keys(input).find(key => key.startsWith("__reactProps$"));
    const props = propsKey ? (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey] : undefined;
    props?.onChange?.({ target: input, currentTarget: input });
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const allText = (selector: string) => [...document.querySelectorAll(selector)].map(el => el.textContent ?? "");

try {
  if (scenario === "sessions") {
    await act(async () => { root.render(<SessionManager />); });
    const initial = {
      cards: allText(".session-card"),
      counts: text(".session-counts"),
      requests: [...requests],
    };
    // Sign out all other sessions requires inline confirmation: first click must not POST.
    await clickText("Sign out all other sessions");
    const confirmAllVisible = text(".session-confirm-label") !== null;
    const logoutSentBeforeConfirm = requests.some(r => r === "POST /api/auth/logout-all");
    await clickText("Confirm sign out");
    const afterLogoutAll = {
      logoutSent: requests.some(r => r === "POST /api/auth/logout-all"),
      loggedOutAll,
      counts: text(".session-counts"),
    };
    // Revoke requires inline confirmation: first click must not send DELETE.
    await clickText("Revoke");
    const afterFirstClick = {
      confirmVisible: text(".session-confirm") !== null,
      deleteSent: requests.some(r => r.startsWith("DELETE /api/auth/sessions/")),
    };
    await clickText("Confirm revoke");
    const afterConfirm = {
      deleteSent: requests.some(r => r.startsWith("DELETE /api/auth/sessions/s0000000-0000-4000-8000-0000000000c2")),
      cards: allText(".session-card"),
      counts: text(".session-counts"),
    };
    console.log(JSON.stringify({ initial, confirmAllVisible, logoutSentBeforeConfirm, afterLogoutAll, afterFirstClick, afterConfirm }));
  } else if (scenario === "consent") {
    const changes: boolean[] = [];
    let checked = false;
    await act(async () => {
      root.render(<EmbeddingConsentCheckbox id="consent" checked={checked} onChange={value => { checked = value; changes.push(value); }} />);
    });
    const checkbox = document.querySelector<HTMLInputElement>("#consent")!;
    const initiallyUnchecked = checkbox.checked === false;
    await act(async () => { checkbox.click(); });
    const changeValue = changes.at(-1) ?? null;
    const payloadOff = buildResolvePayload("Restarted the failed unit and verified recovery.", false);
    const payloadOn = buildResolvePayload("Restarted the failed unit and verified recovery.", true);
    console.log(JSON.stringify({ initiallyUnchecked, changeValue, payloadOff, payloadOn }));
  } else if (scenario === "host-controls") {
    let deleted = false;
    const render = (host: HostWithLifecycle) => act(async () => {
      root.render(<HostControls key={host.id} host={host} defaults={fleet.thresholds} onFleetRefresh={async () => {}} onHostDeleted={() => { deleted = true; }} />);
    });
    await render(hostA);
    const initial = {
      cpuValue: document.querySelector<HTMLInputElement>("#threshold-cpu_percent")?.value ?? null,
      memoryValue: document.querySelector<HTMLInputElement>("#threshold-memory_percent")?.value ?? null,
      diskValue: document.querySelector<HTMLInputElement>("#threshold-disk_percent")?.value ?? null,
      overrideBadge: text(".threshold-editor-head"),
      conditions: allText(".threshold-conditions .ui-badge"),
      secretVisible: text(".rotated-secret-value"),
    };
    // Invalid threshold input blocks the PUT and shows a validation error.
    await setInput("threshold-cpu_percent", "900");
    await clickText("Save overrides");
    const invalidSave = {
      alert: text('[role="alert"]'),
      putSent: requests.some(r => r === `PUT /api/hosts/${hostA.id}/thresholds`),
    };
    // Valid save sends the PUT.
    await setInput("threshold-cpu_percent", "88");
    await clickText("Save overrides");
    const validSave = { putSent: requests.some(r => r === `PUT /api/hosts/${hostA.id}/thresholds`) };
    // Revoke requires confirmation before any POST.
    await clickText("Revoke agent");
    const revokeFirstClick = { confirmVisible: text("#revoke-confirm") !== null, revokeSent: requests.some(r => r === `POST /api/agents/${hostA.id}/revoke`) };
    await clickText("Confirm revoke");
    const revokeConfirmed = { revokeSent: requests.some(r => r === `POST /api/agents/${hostA.id}/revoke`) };
    // Rotate shows the one-time secret in memory only.
    await clickText("Rotate credential");
    await clickText("Confirm rotate");
    const afterRotate = { secretVisible: text(".rotated-secret-value"), rotateSent: requests.some(r => r === `POST /api/agents/${hostA.id}/rotate`) };
    // Host switch clears the rotated secret.
    await render(hostB);
    const afterHostSwitch = { secretVisible: text(".rotated-secret-value"), revokedBadgeGone: text(".host-lifecycle-controls") !== null };
    // Delete requires confirmation before the DELETE.
    await clickText("Delete host");
    const deleteFirstClick = { confirmVisible: text("#delete-confirm") !== null, deleteSent: requests.some(r => r === `DELETE /api/hosts/${hostA.id}`) || requests.some(r => r === `DELETE /api/hosts/${hostB.id}`) };
    await clickText("Confirm delete");
    const deleteConfirmed = { deleteSent: requests.some(r => r === `DELETE /api/hosts/${hostB.id}`), deleted };
    // parseThresholdField helper contract.
    const parse = {
      empty: parseThresholdField("  "),
      ok: parseThresholdField("88"),
      invalid: parseThresholdField("900"),
      nan: parseThresholdField("abc"),
    };
    console.log(JSON.stringify({ initial, invalidSave, validSave, revokeFirstClick, revokeConfirmed, afterRotate, afterHostSwitch, deleteFirstClick, deleteConfirmed, parse }));
  } else if (scenario === "menu") {
    const router: AppRouterInstance = {
      push() {}, replace() { throw new Error("Unexpected replace"); }, back() {}, forward() {}, refresh() {}, prefetch() {}, bfcacheId: "fixture",
    };
    const Page = () => <main>sessions fixture page</main>;
    await act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <PathnameContext.Provider value="/sessions">
            <WorkspaceLayout><Page /></WorkspaceLayout>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      );
    });
    const account = document.querySelector<HTMLDetailsElement>(".workspace-account")!;
    await act(async () => { account.open = true; });
    const menuLinks = [...document.querySelectorAll<HTMLAnchorElement>(".workspace-account-menu a")].map(a => ({ href: a.getAttribute("href"), text: a.textContent }));
    const sessionsLink = menuLinks.find(link => link.href === "/sessions") ?? null;
    const menuButtons = [...document.querySelectorAll(".workspace-account-menu button")].map(b => b.textContent?.trim());
    // Split island dock: left island core routes, right island utility popovers.
    const navLinks = [...document.querySelectorAll<HTMLAnchorElement>("nav.workspace-dock a")].map(a => ({ href: a.getAttribute("href"), text: a.textContent?.trim(), current: a.getAttribute("aria-current") }));
    const popovers = [...document.querySelectorAll<HTMLDetailsElement>(".workspace-dock-utils details")].map(details => ({
      trigger: details.querySelector("summary")?.getAttribute("aria-label") ?? null,
      triggerCurrent: details.querySelector("summary")?.getAttribute("aria-current") ?? null,
      links: [...details.querySelectorAll<HTMLAnchorElement>("a")].map(a => ({ href: a.getAttribute("href"), text: a.textContent?.trim() })),
    }));
    const paletteTrigger = document.querySelector<HTMLButtonElement>(".workspace-dock-utils .dock-search");
    console.log(JSON.stringify({
      sessionsLink,
      menuLinks,
      menuButtons,
      cluster: !!document.querySelector(".workspace-dock-cluster"),
      navLabel: document.querySelector("nav.workspace-dock")?.getAttribute("aria-label") ?? null,
      navLinks,
      utilsIsland: !!document.querySelector(".workspace-dock-utils.workspace-island"),
      paletteTrigger: paletteTrigger ? {
        haspopup: paletteTrigger.getAttribute("aria-haspopup"),
        controls: paletteTrigger.getAttribute("aria-controls"),
        keyshortcuts: paletteTrigger.getAttribute("aria-keyshortcuts"),
      } : null,
      popovers,
      headerSettings: !!document.querySelector(".workspace-settings"),
      headerJump: !!document.querySelector(".workspace-jump"),
    }));
  } else {
    throw new Error(`Unknown scenario: ${scenario}`);
  }
} finally {
  await act(async () => { root.unmount(); });
  closeDom();
}
