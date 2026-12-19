import { closeDom } from "../../../tests/fixtures/home-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { Workspace, type Incident } from "../app/(workspace)/workspace";
import IncidentsPage from "../app/(workspace)/incidents/page";
import MemoryPage from "../app/(workspace)/memory/page";

const scenario = process.argv[2];

const inc1: Incident = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "First CPU spike",
  category: "cpu",
  status: "open",
  hostname: "web-01",
  agent_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  created_at: "2026-01-01T00:00:00.000Z",
  resolved_at: null,
  resolution: null,
};

const inc2: Incident = {
  id: "22222222-2222-4222-8222-222222222222",
  title: "Second disk pressure",
  category: "disk",
  status: "open",
  hostname: "web-02",
  agent_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  created_at: "2026-01-01T00:01:00.000Z",
  resolved_at: null,
  resolution: null,
};

const ev1Id = "eeeeeeee-1111-4111-8111-111111111111";
const ev2Id = "eeeeeeee-2222-4222-8222-222222222222";
const mem1Id = "mmmmmmmm-1111-4111-8111-111111111111".replace(/m/g, "a");
const mem2Id = "bbbbbbbb-2222-4222-8222-222222222222";

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

const router: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: "fixture",
};

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
};

function setNativeValue(el: HTMLInputElement, value: string) {
  el.value = value;
  const propsKey = Object.keys(el).find(key => key.startsWith("__reactProps$"));
  const props = propsKey ? (el as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey] : undefined;
  props?.onChange?.({ target: el, currentTarget: el });
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
  el.dispatchEvent(new window.Event("change", { bubbles: true }));
}

let scrollIntoViewCalls = 0;
window.HTMLElement.prototype.scrollIntoView = function () {
  scrollIntoViewCalls += 1;
};

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

try {
  if (scenario === "incidents-incident-param") {
    window.history.replaceState(null, "", `/incidents?incident=${inc2.id}`);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/hosts") return json({ hosts: [], total: 0, online: 0, limit: 100, observed_at: new Date().toISOString(), stale_after_seconds: 60, thresholds: { cpu_percent: 95, memory_percent: 90, disk_percent: 90 } });
      if (url === "/api/incidents") return json([inc1, inc2]);
      if (url === "/api/services") return json({ endpoints: [] });
      if (url === "/api/ai/providers") return json({ providers: [], encryptionConfigured: false });
      if (url === `/api/incidents/${inc1.id}` && method === "GET") return json({ incident: inc1, evidence: [], investigations: [] });
      if (url === `/api/incidents/${inc2.id}` && method === "GET") return json({ incident: inc2, evidence: [], investigations: [] });
      if (url.endsWith("/timeline?limit=50")) return json({ events: [], changes: [] });
      if (url.startsWith("/api/changes")) return json({ changes: [], limit: 50 });
      throw new Error(`Unexpected fetch ${method} ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <PathnameContext.Provider value="/incidents">
            <Workspace>
              <IncidentsPage />
            </Workspace>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      );
      await flush();
    });

    const initialTitle = document.querySelector("#incident-detail-title")?.textContent ?? "";
    const firstBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("#incident-queue-list button.incident"))
      .find((btn) => btn.textContent?.includes(inc1.title))!;
    await act(async () => {
      firstBtn.click();
      await flush();
    });
    const afterClickTitle = document.querySelector("#incident-detail-title")?.textContent ?? "";
    console.log(JSON.stringify({ initialTitle, afterClickTitle }));
  } else if (scenario === "incidents-evidence-param") {
    window.history.replaceState(null, "", `/incidents?evidence=${ev2Id}`);
    let incidentsCallCount = 0;
    const initialIncidents = Promise.withResolvers<Response>();
    const deferredInc2Detail = Promise.withResolvers<Response>();
    let inc2DetailFirstCall = true;
    const evidence1 = { id: ev1Id, source: "df", content: "/dev/sda1 40%", created_at: "2026-01-01T00:00:00.000Z" };
    const evidence2 = { id: ev2Id, source: "journalctl", content: "Out of space on /var", created_at: "2026-01-01T00:01:00.000Z" };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/hosts") return json({ hosts: [], total: 0, online: 0, limit: 100, observed_at: new Date().toISOString(), stale_after_seconds: 60, thresholds: { cpu_percent: 95, memory_percent: 90, disk_percent: 90 } });
      if (url === "/api/incidents") {
        incidentsCallCount += 1;
        if (incidentsCallCount === 1) return initialIncidents.promise;
        return json([inc1, inc2]);
      }
      if (url === "/api/services") return json({ endpoints: [] });
      if (url === "/api/ai/providers") return json({ providers: [], encryptionConfigured: false });
      if (url === `/api/incidents/${inc1.id}` && method === "GET") return json({ incident: inc1, evidence: [evidence1], investigations: [] });
      if (url === `/api/incidents/${inc2.id}` && method === "GET") {
        if (inc2DetailFirstCall) {
          inc2DetailFirstCall = false;
          return deferredInc2Detail.promise;
        }
        return json({ incident: inc2, evidence: [evidence2], investigations: [] });
      }
      if (url.endsWith("/timeline?limit=50")) return json({ events: [], changes: [] });
      if (url.startsWith("/api/changes")) return json({ changes: [], limit: 50 });
      throw new Error(`Unexpected fetch ${method} ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <PathnameContext.Provider value="/incidents">
            <Workspace>
              <IncidentsPage />
            </Workspace>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      );
      await flush();
    });

    // Resolve the initial `/api/incidents` list after mount effects already ran with `[]`.
    await act(async () => {
      initialIncidents.resolve(json([inc1, inc2]));
      await flush();
    });

    // Trigger a refresh of `incidents` (simulating polling) while `inc2` detail scan is in flight.
    const refreshBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((btn) => btn.textContent?.includes("Refresh"))!;
    await act(async () => {
      refreshBtn.click();
      await flush();
    });

    // Now finish the in-flight detail scan for `inc2`.
    await act(async () => {
      deferredInc2Detail.resolve(json({ incident: inc2, evidence: [evidence2], investigations: [] }));
      await flush();
    });

    const selectedTitle = document.querySelector("#incident-detail-title")?.textContent ?? "";
    const evidenceCard = document.getElementById(`evidence-${ev2Id}`);
    const highlighted = evidenceCard?.classList.contains("evidence-card--highlighted") ?? false;
    const focusedEvidence = document.activeElement === evidenceCard;

    // Subsequent click on `inc1` stays on `inc1`.
    const firstBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("#incident-queue-list button.incident"))
      .find((btn) => btn.textContent?.includes(inc1.title))!;
    await act(async () => {
      firstBtn.click();
      await flush();
    });
    const afterClickTitle = document.querySelector("#incident-detail-title")?.textContent ?? "";

    console.log(JSON.stringify({ selectedTitle, highlighted, focusedEvidence, afterClickTitle }));
  } else if (scenario === "memory-param-focus") {
    window.history.replaceState(null, "", `/memory?memory=${mem1Id}`);
    const mem1 = {
      id: mem1Id,
      summary: "Disk full in /var/log",
      resolution: "Rotated stale journal logs and expanded /var.",
      occurrence_count: 2,
      created_at: "2026-01-01T00:00:00.000Z",
      last_confirmed_at: "2026-01-02T00:00:00.000Z",
      sources: [],
    };
    const mem2 = {
      id: mem2Id,
      summary: "High memory usage",
      resolution: "Restarted leaking worker.",
      occurrence_count: 1,
      created_at: "2026-01-01T00:00:00.000Z",
      last_confirmed_at: "2026-01-01T00:00:00.000Z",
      sources: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/hosts") return json({ hosts: [], total: 0, online: 0, limit: 100, observed_at: new Date().toISOString(), stale_after_seconds: 60, thresholds: { cpu_percent: 95, memory_percent: 90, disk_percent: 90 } });
      if (url === "/api/incidents") return json([]);
      if (url === "/api/services") return json({ endpoints: [] });
      if (url === "/api/memory?q=") return json([mem1, mem2]);
      if (url === "/api/memory?q=disk") return json([mem1]);
      throw new Error(`Unexpected fetch ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <PathnameContext.Provider value="/memory">
            <Workspace>
              <MemoryPage />
            </Workspace>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      );
      await flush();
    });

    const initialScrollCalls = scrollIntoViewCalls;
    const initialFocusedCard = document.activeElement?.classList.contains("memory--highlighted") ?? false;

    const searchInput = document.querySelector<HTMLInputElement>("#memory-search")!;
    searchInput.focus();
    await act(async () => {
      setNativeValue(searchInput, "disk");
      await flush();
    });

    const afterSearchScrollCalls = scrollIntoViewCalls;
    const searchRetainedFocus = document.activeElement === searchInput;

    console.log(JSON.stringify({ initialScrollCalls, initialFocusedCard, afterSearchScrollCalls, searchRetainedFocus }));
  } else {
    throw new Error(`Unknown scenario: ${scenario}`);
  }
} finally {
  await act(async () => {
    root.unmount();
  });
  await closeDom();
}
