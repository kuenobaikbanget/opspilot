import { expect, test } from "bun:test";
import type { SQL } from "bun";
import type { HostSignalsReport } from "@opspilot/contracts";
import { hostSignalRoutes, readHostSignals, storeHostSignals, type HostSignalRouteDeps } from "../apps/hub/src/host-signals";

const HOST = "a0000000-0000-4000-8000-0000000000a1";

function makeSignalsFixture(initialRows: Record<string, unknown>[] = []) {
  const statements: string[] = [];
  let rows = initialRows;
  const sessions = new Map<string, string>();

  const fakeDb = Object.assign(
    (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      statements.push(sql);
      if (sql.includes("FROM agents")) return Promise.resolve(rows);
      return Promise.resolve([]);
    },
    {
      close: async () => {},
      begin: async (fn: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => Promise<unknown>) => fn(fakeDb),
    },
  ) as unknown as SQL;

  const deps: HostSignalRouteDeps = {
    db: fakeDb,
    agentSession: (id: string) => sessions.get(id),
  };

  return {
    fakeDb,
    deps,
    statements,
    sessions,
    setRows(next: Record<string, unknown>[]) {
      rows = next;
    },
  };
}

function request(path: string, method = "GET") {
  return new Request(`http://hub.test${path}`, { method });
}

test("GET /api/hosts/:id/signals rejects a bad id before the database and has no mutation route", async () => {
  const { deps, statements } = makeSignalsFixture();
  const bad = await hostSignalRoutes(request("/api/hosts/not-a-uuid/signals"), "/api/hosts/not-a-uuid/signals", "GET", deps);
  expect(bad?.status).toBe(400);
  expect(await bad?.json()).toEqual({ error: "Invalid host id", code: "invalid_request" });
  expect(statements).toEqual([]);
  expect(await hostSignalRoutes(request(`/api/hosts/${HOST}/signals`, "POST"), `/api/hosts/${HOST}/signals`, "POST", deps)).toBeNull();
  expect(await hostSignalRoutes(request(`/api/hosts/${HOST}/signals`, "PUT"), `/api/hosts/${HOST}/signals`, "PUT", deps)).toBeNull();
  expect(await hostSignalRoutes(request("/api/hosts"), "/api/hosts", "GET", deps)).toBeNull();
});

test("GET /api/hosts/:id/signals is 404 for an unknown host", async () => {
  const { deps } = makeSignalsFixture([]);
  const response = await hostSignalRoutes(request(`/api/hosts/${HOST}/signals`), `/api/hosts/${HOST}/signals`, "GET", deps);
  expect(response?.status).toBe(404);
  expect(await response?.json()).toEqual({ error: "Host not found", code: "not_found" });
});

test("GET /api/hosts/:id/signals returns the stored snapshot and marks a stale row not current", async () => {
  const observed = new Date();
  const { fakeDb, deps, statements, sessions } = makeSignalsFixture([{
    agent_id: HOST,
    session_id: "session-1",
    status: "ok",
    reason: null,
    observed_at: observed,
    load: { load1: 0.5, load5: 0.25, load15: 0.1 },
    os: { sysname: "Linux", release: "6.8.0", machine: "x86_64", distro: "Ubuntu 24.04" },
    mounts: [{ mountpoint: "/empty", fstype: "ext4", totalBytes: 0, usedBytes: 0, usedPercent: null }],
    interfaces: [{ name: "eth0", rxBytes: 4000, txBytes: 8000, rxBytesPerSec: null, txBytesPerSec: null, rateStatus: "unavailable" }],
  }]);
  sessions.set(HOST, "session-1");
  const live = await readHostSignals(HOST, (id) => sessions.get(id), new Date(observed.getTime() + 1000), fakeDb);
  expect(live?.current).toBe(true);
  expect(live?.report?.status).toBe("ok");
  expect(live?.report?.load).toEqual({ load1: 0.5, load5: 0.25, load15: 0.1 });
  expect(live?.report?.os?.distro).toBe("Ubuntu 24.04");
  expect(live?.report?.mounts?.[0]?.usedPercent).toBeNull();
  expect(live?.report?.interfaces?.[0]).toMatchObject({ rateStatus: "unavailable", rxBytesPerSec: null, txBytesPerSec: null, rxBytes: 4000 });

  const response = await hostSignalRoutes(request(`/api/hosts/${HOST}/signals`), `/api/hosts/${HOST}/signals`, "GET", deps);
  expect(response?.status).toBe(200);
  const body = await response?.json() as { agent_id: string; report: { interfaces: { rateStatus: string; rxBytesPerSec: number | null }[] } };
  expect(body.agent_id).toBe(HOST);
  expect(body.report.interfaces[0]?.rateStatus).toBe("unavailable");
  expect(body.report.interfaces[0]?.rxBytesPerSec).toBeNull();

  const stale = await readHostSignals(HOST, (id) => sessions.get(id), new Date(observed.getTime() + 121_000), fakeDb);
  expect(stale?.current).toBe(false);
  expect(stale?.report?.load?.load1).toBe(0.5);

  const report: HostSignalsReport = {
    type: "host_signals",
    version: 1,
    observedAt: observed.toISOString(),
    status: "ok",
    load: { load1: 0.5, load5: 0.25, load15: 0.1 },
    os: null,
    mounts: [],
    interfaces: null,
  };
  statements.length = 0;
  await storeHostSignals(HOST, "session-1", report, fakeDb);
  const sql = statements.join("\n");
  expect(sql).toContain("host_signal_reports");
  expect(sql.toLowerCase()).not.toContain("metric_samples");
});
