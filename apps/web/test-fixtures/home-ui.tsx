import { closeDom } from "../../../tests/fixtures/home-dom";
import { act } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { AsciiCardReveal, OVERVIEW_CARD_REVEAL } from "../components/ascii-card-reveal";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import WorkspaceLayout from "../app/(workspace)/layout";
import OverviewPage from "../app/(workspace)/page";
import HostsPage from "../app/(workspace)/hosts/page";
import IncidentsPage from "../app/(workspace)/incidents/page";
import MemoryPage from "../app/(workspace)/memory/page";

const scenario = process.argv[2];
let sessionStatus = scenario === "unauthorized" || scenario === "deep-link-login" ? 401 : scenario === "session-recovery" ? 503 : 200;
let incidentStatus = scenario === "cold-failure" || scenario === "recovery" ? 503 : 200;
const requests: string[] = [];
const hostOnline = scenario === "overview-services" || scenario === "overview-services-error" || scenario === "overview-services-stale-timer" || scenario === "overview-services-refresh" || scenario === "pressure-track-offscreen-reveal" || scenario === "ascii-loading-transition" || scenario === "overview-cached-systemd-no-nested-reveal" || scenario === "host-signals-refresh-failure" || scenario === "host-signals-stale-timer";
const currentSample = scenario === "host-network-history" || scenario === "host-network-dense" || scenario === "host-resource-history" || scenario === "host-resource-autofollow" || hostOnline || scenario === "investigation-unavailable" || scenario === "unrelated-investigation";
const deferredHosts = scenario === "ascii-loading-transition" ? Promise.withResolvers<Response>() : null;
const deferredServices = scenario === "ascii-loading-transition" ? Promise.withResolvers<Response>() : null;
const deferredHostServices = scenario === "ascii-loading-transition" ? Promise.withResolvers<Response>() : null;
const deferredServiceReads: Array<PromiseWithResolvers<Response>> = [];
let deferHostServicesQueue = false;
const deferredInvestigation = scenario === "ascii-loading-transition" ? Promise.withResolvers<Response>() : null;
const deferredMemory = scenario === "ascii-memory" ? [
  Promise.withResolvers<Response>(), Promise.withResolvers<Response>(), Promise.withResolvers<Response>(),
] : [];
let memoryRequests = 0;
const timestamp = "2026-11-18T00:00:00.000Z";
const sampleTime = currentSample ? new Date().toISOString() : timestamp;
let metricPollCount = 0;
let historyAborted = false;
let failHistory = false;
let failSignals = false;
let deferHistory = false;
let deferredHistory = Promise.withResolvers<Response>();
const secondHostId = "d0000000-0000-4000-8000-000000000004";
const hostId = "d0000000-0000-4000-8000-000000000001";
const incident = {
  id: "d0000000-0000-4000-8000-000000000002",
  title: "Fixture CPU incident",
  agent_id: hostId,
  hostname: "Fixture host",
  category: scenario === "unrelated-investigation" ? "config_drift" : "cpu",
  status: "open",
  created_at: timestamp,
  resolution: null,
};

const fixtureFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input), window.location.href).pathname;
  requests.push(path);
  let value: unknown;
  let status = 200;
  switch (path) {
    case "/api/auth/me":
      status = sessionStatus;
      value =
        status === 200
          ? { authenticated: true, role: "admin", ...(scenario === "auth-disabled" ? { authDisabled: true } : {}) }
          : { error: "Fixture session failure" };
      break;
    case "/api/auth/login":
      if (scenario !== "deep-link-login" || init?.method !== "POST" || JSON.parse(String(init.body)).password !== "fixture-password") {
        status = 401;
        value = { error: "Invalid fixture password" };
      } else {
        sessionStatus = 200;
        value = { ok: true };
      }
      break;
    case "/api/incidents":
      status = incidentStatus;
      value = status === 200 ? [incident] : { error: "Fixture incident failure" };
      break;
    case `/api/incidents/${incident.id}`:
      if (deferredInvestigation) return deferredInvestigation.promise;
      if (scenario === "investigation-unavailable") {
        status = 503;
        value = { error: "Fixture investigation detail failure" };
      } else {
        value = { incident, evidence: [], investigations: [] };
      }
      break;
    case "/api/hosts":
      if (deferredHosts) return deferredHosts.promise;
      if (scenario === "ascii-error-safety") {
        status = 503;
        value = { error: "Fixture fleet outage" };
        break;
      }
      value = {
        hosts: [{ id: hostId, hostname: "Fixture host", version: "fixture", protocol_version: 2, capabilities: ["telemetry", "diagnostics"], status: currentSample ? "online" : "offline", created_at: timestamp, last_seen_at: sampleTime, sampled_at: sampleTime, cpu_percent: currentSample ? 94 : 82, memory_percent: 40, disk_percent: 25 }, ...(scenario === "host-network-history" ? [{ id: secondHostId, hostname: "Unsampled host", version: "fixture", protocol_version: 2, capabilities: ["telemetry", "diagnostics"], status: "online", created_at: timestamp, last_seen_at: sampleTime, sampled_at: null, cpu_percent: null, memory_percent: null, disk_percent: null }] : [])],
        total: scenario === "host-network-history" ? 2 : 1, online: scenario === "host-network-history" ? 2 : currentSample ? 1 : 0, limit: 100, observed_at: sampleTime, stale_after_seconds: 60,
        thresholds: { cpu_percent: 85, memory_percent: 90, disk_percent: 90 },
      };
      break;
    case `/api/hosts/${hostId}/metrics`:
      if (scenario === "host-history-visibility") {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () => {
          historyAborted = true;
          reject(init.signal?.reason);
        }, { once: true });
        return promise;
      }
      if (scenario === "host-resource-autofollow") {
        const endMs = Date.parse(sampleTime);
        metricPollCount++;
        const samples = [
          { sampled_at: new Date(endMs - 30_000).toISOString(), cpu_percent: 42, memory_percent: 40, disk_percent: 25, network_rx_bytes: null, network_tx_bytes: null },
          { sampled_at: new Date(endMs - 15_000).toISOString(), cpu_percent: 55, memory_percent: 40, disk_percent: 25, network_rx_bytes: null, network_tx_bytes: null },
        ];
        if (metricPollCount > 1) {
          samples.unshift({ sampled_at: new Date(endMs).toISOString(), cpu_percent: 88, memory_percent: 40, disk_percent: 25, network_rx_bytes: null, network_tx_bytes: null });
        }
        value = samples;
        break;
      }
      if (scenario === "host-resource-history" || scenario === "host-network-dense") {
        const endMs = Date.parse(sampleTime);
        value = Array.from({ length: 120 }, (_, i) => {
          const offsetMs = i === 1 ? 2000 : i * 15000;
          const step = 119 - i;
          return {
            sampled_at: new Date(endMs - offsetMs).toISOString(),
            cpu_percent: 40 + (i % 55),
            memory_percent: 50,
            disk_percent: 30,
            network_rx_bytes: scenario === "host-network-dense" ? 1_000_000 + step * 1_875_000 : null,
            network_tx_bytes: scenario === "host-network-dense" ? 500_000 + step * 937_500 : null,
          };
        });
        break;
      }
      if (scenario === "host-network-history") {
        if (deferHistory) return deferredHistory.promise;
        if (failHistory) { status = 503; value = { error: "Fixture history outage" }; }
        else value = [
          { sampled_at: sampleTime, cpu_percent: 94, memory_percent: 40, disk_percent: 25, network_rx_bytes: 2875000, network_tx_bytes: 1437500 },
          { sampled_at: new Date(Date.parse(sampleTime) - 15000).toISOString(), cpu_percent: 90, memory_percent: 40, disk_percent: 25, network_rx_bytes: 1000000, network_tx_bytes: 500000 },
          { sampled_at: new Date(Date.parse(sampleTime) - 30000).toISOString(), cpu_percent: 85, memory_percent: 40, disk_percent: 25, network_rx_bytes: 100000, network_tx_bytes: 50000 },
        ];
      } else value = [];
      break;
    case `/api/hosts/${secondHostId}/metrics`: value = []; break;
    case `/api/hosts/${secondHostId}/services`: value = { agent_id: secondHostId, online: true, checked_at: sampleTime, report: null, service: null }; break;
    case `/api/hosts/${hostId}/services`:
      if (deferredHostServices) return deferredHostServices.promise.then(response => response.clone());
      if (deferHostServicesQueue) {
        const resolver = Promise.withResolvers<Response>();
        deferredServiceReads.push(resolver);
        return resolver.promise;
      }
      if (scenario === "overview-services-error") {
        status = 503;
        value = { error: "Fixture systemd outage" };
        break;
      }
      const observedAt = scenario === "overview-services-stale-timer"
        ? new Date(Date.now() - 59_850).toISOString()
        : sampleTime;
      value = hostOnline
        ? {
            agent_id: hostId,
            online: true,
            checked_at: sampleTime,
            report: { status: "observed", observed_at: observedAt, current: true },
            service: {
              id: "d0000000-0000-4000-8000-000000000003",
              agent_id: hostId,
              name: "mock-edge-proxy.service",
              runtime: "systemd",
              source: "agent_systemd",
              state: "running",
              observed_at: observedAt,
              freshness: "fresh",
            },
          }
        : { agent_id: hostId, online: false, checked_at: timestamp, report: null, service: null };
      break;
    case `/api/hosts/${hostId}/signals`:
    case `/api/hosts/${secondHostId}/signals`:
      if (path.endsWith(`${hostId}/signals`) && failSignals) {
        status = 503;
        value = { error: "Fixture signals outage" };
        break;
      }
      if (path.endsWith(`${hostId}/signals`) && (scenario === "host-signals-refresh-failure" || scenario === "host-signals-stale-timer")) {
        const signalsObservedAt = scenario === "host-signals-stale-timer"
          ? new Date(Date.now() - 119_850).toISOString()
          : new Date().toISOString();
        value = {
          agent_id: hostId,
          online: true,
          checked_at: new Date().toISOString(),
          current: true,
          stale_after_seconds: 120,
          report: {
            status: "ok",
            reason: null,
            observed_at: signalsObservedAt,
            load: { load1: 0.42, load5: 0.31, load15: 0.19 },
            os: { sysname: "Linux", release: "6.8.0", machine: "x86_64", distro: "Ubuntu 24.04" },
            mounts: [{ mountpoint: "/", fstype: "ext4", totalBytes: 1000, usedBytes: 250, usedPercent: 25 }],
            interfaces: [{ name: "eth0", rxBytes: 1000, txBytes: 2000, rxBytesPerSec: 128, txBytesPerSec: 256, rateStatus: "ok" }],
          },
        };
        break;
      }
      value = {
        agent_id: path.endsWith(`${secondHostId}/signals`) ? secondHostId : hostId,
        online: false,
        checked_at: sampleTime,
        current: false,
        stale_after_seconds: 120,
        report: null,
      };
      break;
    case "/api/ai/providers":
      value = { providers: [], encryptionConfigured: false };
      break;
    case "/api/services":
      if (deferredServices) return deferredServices.promise;
      if (scenario === "ascii-error-safety") {
        status = 503;
        value = { error: "Fixture endpoints outage" };
        break;
      }
      value = { endpoints: [] };
      break;
    case "/api/memory": {
      const read = deferredMemory[memoryRequests++];
      if (!read) throw new Error("Unexpected memory read");
      return read.promise;
    }
    case "/api/auth/logout":
      status = 503;
      value = { error: "Fixture sign-out failure" };
      break;
    default:
      throw new Error(`Unexpected fixture request: ${path}`);
  }
  return Response.json(value, { status });
};
Object.assign(globalThis, { fetch: fixtureFetch });
Object.assign(window, { fetch: fixtureFetch });

const observerCallbacks: Array<{ observer: IntersectionObserver; callback: IntersectionObserverCallback; elements: Set<Element> }> = [];
if (scenario === "pressure-track-offscreen-reveal" || scenario === "ascii-hydrate-no-flash" || scenario === "overview-cached-systemd-no-nested-reveal") {
  const noop = () => {};
  const fakeCtx = {
    measureText: () => ({ width: 7, fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 3 }),
    fillText: noop,
    clearRect: noop,
    setTransform: noop,
    save: noop,
    restore: noop,
    rect: noop,
    clip: noop,
    beginPath: noop,
    roundRect: noop,
    fillRect: noop,
    moveTo: noop,
    lineTo: noop,
    arcTo: noop,
    stroke: noop,
    fillStyle: "",
    font: "",
    textAlign: "center",
    textBaseline: "middle",
    globalAlpha: 1,
  };
  const origGetContext = window.HTMLCanvasElement.prototype.getContext;
  window.HTMLCanvasElement.prototype.getContext = ((type: string) => (type === "2d" ? fakeCtx : origGetContext)) as unknown as typeof window.HTMLCanvasElement.prototype.getContext;
  let rafId = 1;
  const raf = (() => ++rafId) as unknown as typeof window.requestAnimationFrame;
  const cancelRaf = noop as unknown as typeof window.cancelAnimationFrame;
  window.requestAnimationFrame = raf;
  window.cancelAnimationFrame = cancelRaf;
  const FakeIntersectionObserver = class {
    callback: IntersectionObserverCallback;
    elements = new Set<Element>();
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
      observerCallbacks.push({ observer: this as unknown as IntersectionObserver, callback, elements: this.elements });
    }
    observe(el: Element) { this.elements.add(el); }
    unobserve(el: Element) { this.elements.delete(el); }
    disconnect() { this.elements.clear(); }
    takeRecords() { return []; }
    root = null;
    rootMargin = "";
    thresholds = [];
  } as unknown as typeof window.IntersectionObserver;
  window.IntersectionObserver = FakeIntersectionObserver;
  Object.assign(globalThis, {
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    IntersectionObserver: FakeIntersectionObserver,
    MutationObserver: window.MutationObserver,
    NodeFilter: window.NodeFilter,
    CustomEvent: window.CustomEvent,
    getComputedStyle: window.getComputedStyle.bind(window),
  });
  const origGetRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (scenario === "pressure-track-offscreen-reveal" && (this.classList.contains("overview-risk-item") || this.classList.contains("overview-risk-card"))) {
      return { x: 0, y: 2000, top: 2000, bottom: 2180, left: 0, right: 320, width: 320, height: 180, toJSON: noop } as DOMRect;
    }
    if (this.classList.contains("overview-pressure-track")) {
      return { x: 0, y: 2050, top: 2050, bottom: 2060, left: 0, right: 240, width: 240, height: 10, toJSON: noop } as DOMRect;
    }
    if (this.hasAttribute("data-ascii") || this.classList.contains("overview-ascii-reveal")) {
      return { x: 0, y: 0, top: 0, bottom: 100, left: 0, right: 320, width: 320, height: 100, toJSON: noop } as DOMRect;
    }
    return origGetRect.call(this);
  };
}

const container = window.document.createElement("div");
window.document.body.append(container);
const root = createRoot(container);
const document = window.document;

// Supply route segments to the real layout and pages without a Next server in happy-dom.
// Actual Link clicks, App Router history, and focus are verified in the browser.
const FixturePage = () => <main>fixture page</main>;
const routes = { "/": OverviewPage, "/hosts": HostsPage, "/incidents": IncidentsPage, "/memory": MemoryPage, "/drift": FixturePage, "/connect": FixturePage, "/new-monitor": FixturePage };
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

async function follow(href: keyof typeof routes) {
  const link = document.querySelector<HTMLAnchorElement>(`a.ui-button[href="${href}"]`);
  if (!link) throw new Error(`Missing link: ${href}`);
  await act(async () => renderRoute(new URL(link.href).pathname));
}
const snapshot = () => {
  const incidentReading = [...document.querySelectorAll("dt")].find(element => element.textContent?.startsWith("Open incidents"));
  return {
    protectedVisible: !!document.getElementById("main-content"),
    loginVisible: !!document.getElementById("admin-password"),
    signOutVisible: [...document.querySelectorAll("button")].some(element => element.textContent?.trim() === "Sign out"),
    incidentCount: incidentReading?.nextElementSibling?.textContent,
    relatedIncident: document.querySelector(".inspector-incident")?.textContent,
    incidentContext: incidentReading?.textContent,
    alerts: [...document.querySelectorAll('[role="alert"]')].map(element => element.textContent),
  };
};
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(element => element.textContent?.trim() === label);
  if (!button) throw new Error(`Missing button: ${label}`);
  await act(async () => { button.click(); });
}
const linkInfo = (root: ParentNode | null) => [...(root?.querySelectorAll("a") ?? [])].map(a => ({ href: a.getAttribute("href"), text: (a.textContent ?? "").trim(), current: a.getAttribute("aria-current") }));
const navSnapshot = () => {
  const nav = document.querySelector("nav.workspace-dock");
  const paletteTrigger = document.querySelector<HTMLButtonElement>(".workspace-dock-utils .dock-search");
  const popovers = [...document.querySelectorAll<HTMLDetailsElement>(".workspace-dock-utils details")].map(details => ({
    trigger: details.querySelector("summary")?.getAttribute("aria-label") ?? null,
    triggerCurrent: details.querySelector("summary")?.getAttribute("aria-current") ?? null,
    links: linkInfo(details),
  }));
  return {
    headerPresent: !!document.querySelector(".workspace-header"),
    headerSettings: !!document.querySelector(".workspace-settings"),
    headerJump: !!document.querySelector(".workspace-jump"),
    scopePill: document.querySelector(".workspace-scope")?.textContent?.trim() ?? null,
    accountPresent: !!document.querySelector(".workspace-account"),
    accountLinks: linkInfo(document.querySelector(".workspace-account")),
    accountButtons: [...document.querySelectorAll(".workspace-account-menu button")].map(b => b.textContent?.trim()),
    cluster: !!document.querySelector(".workspace-dock-cluster"),
    navLabel: nav?.getAttribute("aria-label") ?? null,
    navIsland: nav?.classList.contains("workspace-island") ?? false,
    coreLinks: linkInfo(nav),
    activeHref: nav?.querySelector('a[aria-current="page"]')?.getAttribute("href") ?? null,
    incidentsRisk: !!document.querySelector("nav.workspace-dock .dock-item.dock-risk"),
    incidentsCount: document.querySelector("nav.workspace-dock .dock-count")?.textContent ?? null,
    utilsIsland: !!document.querySelector(".workspace-dock-utils.workspace-island"),
    paletteTrigger: paletteTrigger ? {
      haspopup: paletteTrigger.getAttribute("aria-haspopup"),
      controls: paletteTrigger.getAttribute("aria-controls"),
      keyshortcuts: paletteTrigger.getAttribute("aria-keyshortcuts"),
      label: paletteTrigger.getAttribute("aria-label"),
    } : null,
    paletteDialogId: document.querySelector("dialog.command-palette")?.id ?? null,
    popovers,
  };
};

try {
  await act(async () => renderRoute(scenario === "deep-link-login" ? "/incidents" : "/"));
  const initial = snapshot();
  switch (scenario) {
    case "cold-failure": {
      await follow("/hosts");
      const { relatedIncident: related } = snapshot();
      await follow("/incidents");
      console.log(JSON.stringify({ initial, related, incidentList: document.querySelector(".list")?.textContent }));
      break;
    }
    case "recovery":
      await click("Sign out");
      const failed = snapshot();
      incidentStatus = 200;
      await click("Retry incidents");
      console.log(JSON.stringify({ failed, recovered: snapshot() }));
      break;
    case "cached-failure":
      incidentStatus = 503;
      await click("Refresh");
      const cached = snapshot();
      await follow("/hosts");
      const { relatedIncident: related } = snapshot();
      await follow("/");
      incidentStatus = 200;
      await click("Retry incidents");
      console.log(JSON.stringify({ initial, cached, related, recovered: snapshot() }));
      break;
    case "unauthorized":
      console.log(JSON.stringify({ initial, requests }));
      break;
    case "deep-link-login": {
      const initialPath = window.location.pathname;
      const beforeLogin = [...requests];
      const password = document.querySelector<HTMLInputElement>("#admin-password")!;
      password.value = "fixture-password";
      await act(async () => { password.form!.requestSubmit(); });
      console.log(JSON.stringify({
        initial, initialPath, beforeLogin, signedIn: snapshot(),
        finalPath: window.location.pathname,
        heading: document.querySelector("main h1")?.textContent,
        detailHeading: document.getElementById("incident-detail-title")?.textContent,
      }));
      break;
    }
    case "session-recovery":
      const beforeRetry = [...requests];
      sessionStatus = 200;
      await click("Retry session check");
      console.log(JSON.stringify({ initial, beforeRetry, recovered: snapshot() }));
      break;
    case "expired-session":
      incidentStatus = 401;
      await click("Refresh");
      console.log(JSON.stringify({ initial, expired: snapshot() }));
      break;
    case "auth-disabled":
      console.log(JSON.stringify({ initial, requests }));
      break;
    case "overview-services":
    case "overview-services-error":
      console.log(JSON.stringify({
        riskServices: document.querySelector(".overview-risk-services")?.textContent,
        inspectorSystemd: document.querySelector(".overview-inspector .host-systemd")?.textContent,
        serviceRequests: requests.filter(r => r === `/api/hosts/${hostId}/services`).length,
      }));
      break;
    case "overview-services-stale-timer": {
      const initialRisk = document.querySelector(".overview-risk-services")?.textContent;
      const initialInspector = document.querySelector(".overview-inspector .host-systemd")?.textContent;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
      console.log(JSON.stringify({
        initialRisk,
        initialInspector,
        afterRisk: document.querySelector(".overview-risk-services")?.textContent,
        afterInspector: document.querySelector(".overview-inspector .host-systemd")?.textContent,
      }));
      break;
    }
    case "overview-services-refresh": {
      const servicePayload = (name: string) => Response.json({
        agent_id: hostId,
        online: true,
        checked_at: sampleTime,
        report: { status: "observed", observed_at: sampleTime, current: true },
        service: {
          id: "d0000000-0000-4000-8000-000000000003",
          agent_id: hostId,
          name,
          runtime: "systemd",
          source: "agent_systemd",
          state: "running",
          observed_at: sampleTime,
          freshness: "fresh",
        },
      });
      const countServiceRequests = () => requests.filter(r => r === `/api/hosts/${hostId}/services`).length;
      const initialRequests = countServiceRequests();
      deferHostServicesQueue = true;
      await click("Refresh");
      const whilePending = {
        requests: countServiceRequests(),
        riskServices: document.querySelector(".overview-risk-services")?.textContent,
        riskSkeletons: document.querySelectorAll(".overview-risk-services [data-ascii-skeleton]").length,
        inspectorSystemd: document.querySelector(".overview-inspector .host-systemd")?.textContent,
        inspectorSkeletons: document.querySelectorAll(".overview-inspector .host-systemd [data-ascii-skeleton]").length,
      };
      // Trigger a second refresh while the first refresh is still in-flight.
      await click("Refresh");
      const afterSecondClickRequests = countServiceRequests();
      // Newer refresh completes first, then older in-flight request resolves with stale name.
      await act(async () => {
        deferredServiceReads[1].resolve(servicePayload("refreshed-edge-proxy.service"));
      });
      const afterNewerResolved = {
        riskServices: document.querySelector(".overview-risk-services")?.textContent,
        inspectorSystemd: document.querySelector(".overview-inspector .host-systemd")?.textContent,
      };
      await act(async () => {
        deferredServiceReads[0].resolve(servicePayload("stale-edge-proxy.service"));
      });
      const afterStaleResolved = {
        riskServices: document.querySelector(".overview-risk-services")?.textContent,
        inspectorSystemd: document.querySelector(".overview-inspector .host-systemd")?.textContent,
      };
      // Failed refresh keeps the last received observation visible.
      await click("Refresh");
      await act(async () => {
        deferredServiceReads[2].resolve(Response.json({ error: "Fixture systemd outage" }, { status: 503 }));
      });
      const afterFailedRefresh = {
        riskServices: document.querySelector(".overview-risk-services")?.textContent,
        inspectorSystemd: document.querySelector(".overview-inspector .host-systemd")?.textContent,
      };
      console.log(JSON.stringify({
        initialRequests,
        whilePending,
        afterSecondClickRequests,
        afterNewerResolved,
        afterStaleResolved,
        afterFailedRefresh,
      }));
      break;
    }
    case "pressure-track-offscreen-reveal": {
      const riskCard = document.querySelector<HTMLElement>(".overview-risk-card");
      const riskTrack = document.querySelector<HTMLElement>(".overview-risk-card .overview-pressure-track");
      const inspectorSurface = document.querySelector<HTMLElement>(".overview-inspector-surface");
      const inspectorTrack = document.querySelector<HTMLElement>(".overview-inspector-surface .overview-pressure-track");
      const beforeReveal = {
        riskCardHidden: riskCard?.hasAttribute("data-ar-s") ?? false,
        riskCardOpacity: riskCard?.style.getPropertyValue("--ar-o") ?? "",
        riskTrackAnim: riskTrack?.getAttribute("data-pressure-anim"),
        inspectorHidden: inspectorSurface?.hasAttribute("data-ar-s") ?? false,
        inspectorOpacity: inspectorSurface?.style.getPropertyValue("--ar-o") ?? "",
        inspectorTrackAnim: inspectorTrack?.getAttribute("data-pressure-anim"),
      };
      // Simulate surface reveal progressing past the 0.05 --ar-o threshold for both cards.
      await act(async () => {
        if (riskCard) {
          riskCard.style.setProperty("--ar-o", "0.2");
        }
        if (inspectorSurface) {
          inspectorSurface.style.setProperty("--ar-o", "0.2");
        }
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      const afterSurfaceVisible = {
        riskTrackAnim: riskTrack?.getAttribute("data-pressure-anim"),
        inspectorTrackAnim: inspectorTrack?.getAttribute("data-pressure-anim"),
      };
      console.log(JSON.stringify({ beforeReveal, afterSurfaceVisible }));
      break;
    }
    case "host-signals-refresh-failure": {
      await follow("/hosts");
      const initialSignals = document.querySelector(".host-signals")?.textContent;
      failSignals = true;
      await click("Refresh");
      const afterFailure = document.querySelector(".host-signals")?.textContent;
      failSignals = false;
      await click("Refresh");
      const recovered = document.querySelector(".host-signals")?.textContent;
      console.log(JSON.stringify({ initialSignals, afterFailure, recovered }));
      break;
    }
    case "host-signals-stale-timer": {
      await follow("/hosts");
      const initialSignals = document.querySelector(".host-signals")?.textContent;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
      const afterTimer = document.querySelector(".host-signals")?.textContent;
      console.log(JSON.stringify({ initialSignals, afterTimer }));
      break;
    }
    case "investigation-unavailable":
    case "unrelated-investigation":
      console.log(JSON.stringify({ advisory: document.querySelector('[aria-label="Advisory AI analysis"]')?.textContent, requests }));
      break;
    case "host-network-history": {
      failHistory = true;
      await follow("/hosts");
      await click("Network (Mb/s)");
      const coldFailure = document.querySelector(".history-stage")?.textContent;
      deferHistory = true;
      await click("Refresh");
      const coldPending = document.querySelector(".history-stage")?.textContent;
      await act(async () => {
        deferredHistory.resolve(Response.json({ error: "Fixture history outage" }, { status: 503 }));
      });
      const coldFailedAgain = document.querySelector(".history-stage")?.textContent;
      deferHistory = false;
      failHistory = false;
      deferredHistory = Promise.withResolvers<Response>();
      await click("Refresh");
      const before = requests.filter(path => path.endsWith("/metrics")).length;
      await click("Resource (%)");
      await click("Network (Mb/s)");
      const network = document.querySelector(".network-history")?.textContent;
      const after = requests.filter(path => path.endsWith("/metrics")).length;
      failHistory = true;
      await click("Refresh");
      const cached = document.querySelector(".history-stage")?.textContent;
      deferHistory = true;
      await click("Refresh");
      const pending = document.querySelector(".history-stage")?.textContent;
      await act(async () => {
        deferredHistory.resolve(Response.json({ error: "Fixture history outage" }, { status: 503 }));
      });
      const failedAgain = document.querySelector(".history-stage")?.textContent;
      const hostButton = [...document.querySelectorAll<HTMLButtonElement>(".host-table button")].find(button => button.textContent?.includes("Unsampled host"));
      if (!hostButton) throw new Error("Missing unsampled host");
      await act(async () => { hostButton.click(); });
      const other = document.querySelector(".history-stage")?.textContent;
      console.log(JSON.stringify({ coldFailure, coldPending, coldFailedAgain, before, after, network, cached, pending, failedAgain, other }));
      break;
    }
    case "host-history-visibility": {
      const historyRequests = () => requests.filter(path => path === `/api/hosts/${hostId}/metrics`).length;
      const onOverview = historyRequests();
      await follow("/hosts");
      const onHosts = historyRequests();
      await follow("/");
      console.log(JSON.stringify({ onOverview, onHosts, afterLeaving: historyRequests(), historyAborted }));
      break;
    }
    case "ascii-loading-transition": {
      const asciiMarks = () => ({
        revealSurfaceRoots: document.querySelectorAll('.overview-ascii-reveal[data-ascii="surface"]').length,
        surfacesInReveals: document.querySelectorAll('.overview-ascii-reveal > [data-ascii="surface"]').length,
        summarySurface: document.querySelectorAll('.overview-summary[data-ascii="surface"]').length,
        summaryInReveal: document.querySelectorAll('.overview-ascii-reveal > .overview-summary[data-ascii="surface"]').length,
        riskSurfaces: document.querySelectorAll('.overview-risk-card[data-ascii="surface"]').length,
        riskInReveal: document.querySelectorAll('.overview-ascii-reveal > .overview-risk-card[data-ascii="surface"]').length,
        riskGauges: document.querySelectorAll('.overview-risk-card .overview-pressure-gauge[data-ascii="fade"]').length,
        riskFades: document.querySelectorAll('.overview-risk-card [data-ascii="fade"]').length,
        endpointSurface: document.querySelectorAll('.overview-endpoint-scope[data-ascii="surface"]').length,
        endpointInReveal: document.querySelectorAll('.overview-ascii-reveal > .overview-endpoint-scope[data-ascii="surface"]').length,
        endpointFades: document.querySelectorAll('.overview-endpoint-scope [data-ascii="fade"]').length,
        inspectorSurfaces: document.querySelectorAll('.overview-inspector .overview-inspector-surface[data-ascii="surface"]').length,
        inspectorInReveal: document.querySelectorAll('.overview-ascii-reveal > .overview-inspector-surface[data-ascii="surface"]').length,
        inspectorGauges: document.querySelectorAll('.overview-inspector .overview-pressure-gauge[data-ascii="fade"]').length,
        inspectorFades: document.querySelectorAll('.overview-inspector [data-ascii="fade"]').length,
        aiCardSurface: document.querySelectorAll('.overview-ai-card[data-ascii="surface"]').length,
        aiCardInReveal: document.querySelectorAll('.overview-ascii-reveal > .overview-ai-card[data-ascii="surface"]').length,
        headerInReveal: document.querySelectorAll('.overview-ascii-reveal .topbar').length,
        headerFades: document.querySelectorAll('.overview-ascii-reveal .header-actions [data-ascii="fade"]').length,
        watchlistHeadInReveal: document.querySelectorAll('.overview-watchlist .overview-ascii-reveal > .overview-section-head').length,
        inventoryColumnsInReveal: document.querySelectorAll('.overview-inventory .overview-ascii-reveal > .overview-inventory-columns').length,
        pressureAsciiCanvases: document.querySelectorAll(".overview-pressure-ascii").length,
        inventoryHeadInReveal: document.querySelectorAll('.overview-inventory .overview-ascii-reveal > .overview-section-head[data-ascii="surface"]').length,
        inventoryRowSurfaces: document.querySelectorAll('.overview-inventory-row[data-ascii="surface"]').length,
        inventoryRowInReveal: document.querySelectorAll('.overview-inventory-item.overview-ascii-reveal > .overview-inventory-row[data-ascii="surface"]').length,
        inventoryFades: document.querySelectorAll('.overview-inventory [data-ascii="fade"]').length,
      });
      const loadingState = {
        summarySkeletons: document.querySelectorAll(".overview-summary [data-ascii-skeleton]").length,
        riskSkeletons: document.querySelectorAll(".overview-watchlist [data-ascii-skeleton]").length,
        inspectorLoading: document.querySelector(".overview-inspector > [role=status]")?.textContent,
        inspectorSkeletons: document.querySelectorAll(".overview-inspector > [role=status] [data-ascii-skeleton]").length,
        endpointSkeletons: document.querySelectorAll(".overview-endpoint-scope [data-ascii-skeleton]").length,
        inventorySkeletons: document.querySelectorAll(".overview-inventory [data-ascii-skeleton]").length,
        animatedSkeletons: document.querySelectorAll("[data-ars-animate]").length,
        overlays: document.querySelectorAll(".ar-overlay").length,
        asciiMarks: asciiMarks(),
      };
      await act(async () => {
        deferredHosts?.resolve(Response.json({
          hosts: [{ id: hostId, hostname: "Fixture host", version: "fixture", protocol_version: 2, capabilities: ["telemetry", "diagnostics"], status: "online", created_at: timestamp, last_seen_at: sampleTime, sampled_at: sampleTime, cpu_percent: 94, memory_percent: 40, disk_percent: 25 }],
          total: 1, online: 1, limit: 100, observed_at: sampleTime, stale_after_seconds: 60,
          thresholds: { cpu_percent: 85, memory_percent: 90, disk_percent: 90 },
        }));
        deferredServices?.resolve(Response.json({ endpoints: [] }));
      });
      const midState = {
        summarySkeletons: document.querySelectorAll(".overview-summary [data-ascii-skeleton]").length,
        inspectorHost: document.querySelector(".overview-inspector .overview-hostname")?.textContent,
        inspectorLoading: document.querySelector(".overview-inspector > [role=status]")?.textContent,
        endpointSkeletons: document.querySelectorAll(".overview-endpoint-scope [data-ascii-skeleton]").length,
        inventorySkeletons: document.querySelectorAll(".overview-inventory [data-ascii-skeleton]").length,
        serviceSkeletons: document.querySelectorAll(".overview-risk-services [data-ascii-skeleton]").length,
        serviceStatus: document.querySelector(".overview-risk-services")?.textContent,
        advisoryBrailleSkeletons: document.querySelectorAll('[aria-label="Advisory AI analysis"] [data-ascii-skeleton].ars-braille').length,
        advisoryStatus: document.querySelector('[aria-label="Advisory AI analysis"]')?.textContent,
        asciiMarks: asciiMarks(),
      };
      await act(async () => {
        deferredHostServices?.resolve(Response.json({
          agent_id: hostId,
          online: true,
          checked_at: sampleTime,
          report: { status: "observed", observed_at: sampleTime, current: true },
          service: {
            id: "d0000000-0000-4000-8000-000000000003",
            agent_id: hostId,
            name: "mock-edge-proxy.service",
            runtime: "systemd",
            source: "agent_systemd",
            state: "running",
            observed_at: sampleTime,
            freshness: "fresh",
          },
        }));
        deferredInvestigation?.resolve(Response.json({
          incident,
          evidence: [],
          investigations: [{
            status: "completed",
            provider: { name: "fixture-ai", model: "mock-1" },
            result_json: {
              probable_cause: "Sustained worker load saturated CPU.",
              confidence: "medium",
              recommended_checks: ["Inspect top CPU processes"],
            },
            error: null,
          }],
        }));
      });
      const loadedState = {
        remainingSkeletons: document.querySelectorAll("[data-ascii-skeleton]").length,
        riskServices: document.querySelector(".overview-risk-services")?.textContent,
        advisory: document.querySelector('[aria-label="Advisory AI analysis"]')?.textContent,
        asciiMarks: asciiMarks(),
      };
      console.log(JSON.stringify({ loadingState, midState, loadedState }));
      break;
    }
    case "ascii-error-safety": {
      console.log(JSON.stringify({
        remainingSkeletons: document.querySelectorAll("[data-ascii-skeleton]").length,
        overlays: document.querySelectorAll(".ar-overlay").length,
        summaryText: document.querySelector(".overview-summary")?.textContent,
        endpointText: document.querySelector(".overview-endpoint-scope")?.textContent,
        inventoryText: document.querySelector(".overview-inventory")?.textContent,
      }));
      break;
    }
    case "host-resource-history": {
      await follow("/hosts");
      const cpuCell = document.querySelector('.host-table tbody tr:first-child td[data-label="CPU / limit"]');
      const resourceButtons = [...document.querySelectorAll<HTMLButtonElement>(".inspector-resources button")].map(button => ({
        label: button.querySelector(".resource-label")?.textContent ?? "",
        text: button.textContent?.trim() ?? "",
        pressed: button.getAttribute("aria-pressed"),
      }));
      const stackedYAxisLabels = [...document.querySelectorAll(".history-y-axis text")].map(el => el.textContent);
      const stackedBarCount = document.querySelectorAll(".history-plot-scroll rect.chart-bar").length;
      const cpuButton = [...document.querySelectorAll<HTMLButtonElement>(".inspector-resources button")].find(
        button => button.querySelector(".resource-label")?.textContent === "CPU",
      );
      await act(async () => {
        cpuButton?.click();
      });
      const plotSvg = document.querySelector(".history-plot-scroll svg");
      const bars = [...document.querySelectorAll(".history-plot-scroll rect.chart-bar")];
      const barWidths = bars.map(bar => Number(bar.getAttribute("width") ?? 0));
      const yAxisLabels = [...document.querySelectorAll(".history-y-axis text")].map(el => el.textContent);
      const beforeKey = document.querySelector(".history-observation")?.textContent;
      const plot = document.querySelector<HTMLElement>(".history-plot");
      await act(async () => {
        plot?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      });
      const afterKey = document.querySelector(".history-observation")?.textContent;
      console.log(JSON.stringify({
        cpuCellText: cpuCell?.textContent,
        cpuCellHasSmall: Boolean(cpuCell?.querySelector("small")),
        resourceButtons,
        stackedYAxisLabels,
        stackedBarCount,
        svgWidth: Number(plotSvg?.getAttribute("width") ?? 0),
        svgHeight: Number(plotSvg?.getAttribute("height") ?? 0),
        barCount: bars.length,
        minBarWidth: Math.min(...barWidths),
        yAxisLabels,
        beforeKey,
        afterKey,
      }));
      break;
    }
    case "host-resource-autofollow": {
      await follow("/hosts");
      const cpuButton = [...document.querySelectorAll<HTMLButtonElement>(".inspector-resources button")].find(
        button => button.querySelector(".resource-label")?.textContent === "CPU",
      );
      await act(async () => { cpuButton?.click(); });
      const plot = document.querySelector<HTMLElement>(".history-plot");
      await act(async () => {
        plot?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      });
      const prevSelected = document.querySelector(".history-observation")?.textContent;
      await act(async () => {
        plot?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      const latestSelected = document.querySelector(".history-observation")?.textContent;
      await click("Refresh");
      const afterNewSample = document.querySelector(".history-observation")?.textContent;
      console.log(JSON.stringify({ prevSelected, latestSelected, afterNewSample }));
      break;
    }
    case "host-network-dense": {
      await follow("/hosts");
      await click("Network (Mb/s)");
      const plotSvg = document.querySelector(".network-history .history-plot-scroll svg");
      const bars = [...document.querySelectorAll(".network-history .history-plot-scroll rect.chart-bar")];
      const barWidths = bars.map(bar => Number(bar.getAttribute("width") ?? 0));
      const yAxisLabels = [...document.querySelectorAll(".network-history .history-y-axis text")].map(el => el.textContent);
      const beforeKey = document.querySelector(".network-history .history-observation")?.textContent;
      const plot = document.querySelector<HTMLElement>(".network-history .history-plot");
      await act(async () => {
        plot?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      });
      const afterKey = document.querySelector(".network-history .history-observation")?.textContent;
      console.log(JSON.stringify({
        svgWidth: Number(plotSvg?.getAttribute("width") ?? 0),
        svgHeight: Number(plotSvg?.getAttribute("height") ?? 0),
        barCount: bars.length,
        minBarWidth: Math.min(...barWidths),
        yAxisLabels,
        beforeKey,
        afterKey,
      }));
      break;
    }
    case "ascii-memory": {
      const memory = () => ({
        pending: Boolean(document.querySelector('[aria-labelledby="memory-title"] [data-ascii-skeleton]')),
        text: document.querySelector('[aria-labelledby="memory-title"]')?.textContent,
      });
      async function reopenMemory() {
        await follow("/");
        await follow("/memory");
      }
      await follow("/memory");
      const pending = memory();
      await reopenMemory();
      await act(async () => { deferredMemory[1].resolve(Response.json({ error: "Fixture memory outage" }, { status: 503 })); });
      const failed = memory();
      await act(async () => { deferredMemory[0].resolve(Response.json([{ id: "old", summary: "Old search result" }])); });
      const afterStaleResponse = memory();
      await reopenMemory();
      const pendingAgain = memory();
      await act(async () => { deferredMemory[2].resolve(Response.json([])); });
      console.log(JSON.stringify({ pending, failed, afterStaleResponse, pendingAgain, empty: memory() }));
      break;
    }
    case "nav-islands": {
      const before = navSnapshot();
      // Quick-add popover opens, then closes on Escape.
      const [addPop, opsPop] = [...document.querySelectorAll<HTMLDetailsElement>(".workspace-dock-utils details")];
      const accountPop = document.querySelector<HTMLDetailsElement>(".workspace-account")!;
      await act(async () => { addPop.open = true; });
      const addOpen = addPop.open;
      await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      const afterEscape = addPop.open;
      // Operations popover closes on an outside pointer press.
      await act(async () => { opsPop.open = true; });
      await act(async () => { document.body.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true })); });
      const afterOutside = opsPop.open;
      // Opening a second popover via toggle closes the first one and keeps aria-expanded in sync.
      await act(async () => { addPop.open = true; });
      await act(async () => { opsPop.open = true; });
      const afterToggleSecond = {
        addOpen: addPop.open,
        addExpanded: addPop.querySelector("summary")?.getAttribute("aria-expanded"),
        opsOpen: opsPop.open,
        opsExpanded: opsPop.querySelector("summary")?.getAttribute("aria-expanded"),
      };
      // Cross-island toggle: opening account menu closes open dock popover.
      await act(async () => { accountPop.open = true; });
      const afterToggleAccount = {
        opsOpen: opsPop.open,
        opsExpanded: opsPop.querySelector("summary")?.getAttribute("aria-expanded"),
        accountOpen: accountPop.open,
      };
      // Pointerdown inside another popover closes the currently open popover.
      await act(async () => {
        opsPop.querySelector("summary")!.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
      });
      const afterPointerSecond = {
        accountOpen: accountPop.open,
      };
      // Pressing Escape while focus is inside an open popover closes it and restores focus to its <summary>.
      await act(async () => { opsPop.open = true; });
      const opsLink = opsPop.querySelector<HTMLAnchorElement>(".dock-pop-menu a")!;
      const opsSummary = opsPop.querySelector("summary")!;
      await act(async () => { opsLink.focus(); });
      const focusInsideBeforeEscape = document.activeElement === opsLink;
      await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      const focusRestoredOnEscape = {
        opsOpen: opsPop.open,
        focusedSummary: document.activeElement === opsSummary,
      };
      // Pressing Escape when focus is outside popovers closes open popovers without hijacking focus.
      const searchButton = document.querySelector<HTMLButtonElement>(".workspace-dock-utils .dock-search")!;
      await act(async () => {
        addPop.open = true;
        searchButton.focus();
      });
      await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      const escapeOutsideFocus = {
        addOpen: addPop.open,
        keptOutsideFocus: document.activeElement === searchButton,
      };
      // Operations popover closes on route navigation via a core dock link.
      await act(async () => { opsPop.open = true; });
      await follow("/hosts");
      const afterNavigate = {
        opsOpen: opsPop.open,
        activeHref: document.querySelector('nav.workspace-dock a[aria-current="page"]')?.getAttribute("href") ?? null,
      };
      console.log(JSON.stringify({
        before,
        addOpen,
        afterEscape,
        afterOutside,
        afterToggleSecond,
        afterToggleAccount,
        afterPointerSecond,
        focusInsideBeforeEscape,
        focusRestoredOnEscape,
        escapeOutsideFocus,
        afterNavigate,
        after: navSnapshot(),
      }));
      break;
    }
    case "nav-islands-ops": {
      await follow("/drift");
      console.log(JSON.stringify(navSnapshot()));
      break;
    }
    case "ascii-hydrate-no-flash": {
      const renderHydrationCase = async (revealOnHydrate: boolean, lazy = false) => {
        const element = (
          <AsciiCardReveal revealOnMount={true} revealOnHydrate={revealOnHydrate} lazy={lazy} {...OVERVIEW_CARD_REVEAL}>
            <div className="hydrated-surface" data-ascii="surface">
              <span>Hydrated card</span>
            </div>
          </AsciiCardReveal>
        );
        const ssrHtml = renderToString(element);
        const host = document.createElement("div");
        host.innerHTML = ssrHtml;
        document.body.append(host);
        let hydratedRoot: ReturnType<typeof hydrateRoot> | null = null;
        await act(async () => {
          hydratedRoot = hydrateRoot(host, element);
        });
        const surface = host.querySelector<HTMLElement>(".hydrated-surface");
        const wrapper = host.querySelector<HTMLElement>(".overview-ascii-reveal");
        const result = {
          hadSsrOverlay: ssrHtml.includes("ar-overlay"),
          hasOverlayAfterHydrate: Boolean(host.querySelector(".ar-overlay")),
          surfaceHiddenAttr: surface?.hasAttribute("data-ar-s") ?? false,
          surfaceOpacity: surface?.style.getPropertyValue("--ar-o") ?? "",
          lazyPending: wrapper?.hasAttribute("data-lazy-pending") ?? false,
        };
        await act(async () => { hydratedRoot?.unmount(); });
        host.remove();
        return result;
      };
      console.log(JSON.stringify({
        defaultHydrate: await renderHydrationCase(false, false),
        lazyHydrate: await renderHydrationCase(false, true),
        explicitRevealOnHydrate: await renderHydrationCase(true, false),
      }));
      break;
    }
    case "overview-cached-systemd-no-nested-reveal": {
      // The initial Overview render already populated systemdStore for hostId.
      // Mount a second Overview tree while the first stays mounted so RiskCard initializes
      // with cached HostSystemd data on mount.
      const secondContainer = document.createElement("div");
      document.body.append(secondContainer);
      const secondRoot = createRoot(secondContainer);
      await act(async () => {
        secondRoot.render(
          <AppRouterContext.Provider value={router}>
            <PathnameContext.Provider value="/">
              <WorkspaceLayout><OverviewPage /></WorkspaceLayout>
            </PathnameContext.Provider>
          </AppRouterContext.Provider>,
        );
      });
      const riskItem = secondContainer.querySelector(".overview-risk-item");
      const riskServices = secondContainer.querySelector(".overview-risk-item .overview-risk-services");
      console.log(JSON.stringify({
        riskItemHasReveal: Boolean(riskItem?.classList.contains("overview-ascii-reveal")),
        nestedServiceHasReveal: Boolean(riskServices?.classList.contains("overview-ascii-reveal")),
        nestedServiceHasOverlay: Boolean(riskServices?.querySelector(".ar-overlay")),
        riskServicesText: riskServices?.textContent ?? "",
      }));
      await act(async () => { secondRoot.unmount(); });
      secondContainer.remove();
      break;
    }
    case "nav-setup": {
      await act(async () => renderRoute("/connect"));
      const connect = navSnapshot();
      await act(async () => renderRoute("/new-monitor"));
      const newMonitor = navSnapshot();
      console.log(JSON.stringify({ connect, newMonitor }));
      break;
    }
    default:
      throw new Error(`Unknown scenario: ${scenario}`);
  }
} finally {
  await act(async () => { root.unmount(); });
  await closeDom();
}
