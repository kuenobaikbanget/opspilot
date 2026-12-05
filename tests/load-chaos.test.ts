import { expect, test } from "bun:test";
import {
  ingressGate,
  mulberry32,
  simulateDuplicateDelivery,
  simulateLeaseExpiry,
  simulateQueueBackpressure,
  simulateReconnectStorm,
  simulateStaleTimestamps,
  simulateTelemetryBurst,
  telemetryFrame,
} from "../tools/load-chaos";
import { MAX_TELEMETRY_AGE_MS, MAX_WS_MESSAGE_BYTES, PROTOCOL_VERSION, WS_CLOSE_LIVENESS_TIMEOUT, parseTelemetry } from "../packages/contracts/src/index";

/** Imports the hub agents module with a dead-end DATABASE_URL (it connects lazily). */
async function hubAgents() {
  process.env.DATABASE_URL ??= "postgres://opspilot:unused@127.0.0.1:1/unused";
  return import("../apps/hub/src/agents");
}

test("load: 64 agents x 200 samples burst is fully accounted and bounded", () => {
  const r = simulateTelemetryBurst(64, 200, { seed: 42, corruptEvery: 37 });
  const total = r.agents * r.samplesPerAgent;
  expect(r.accepted + r.rejectedOversize + r.rejectedInvalid).toBe(total);
  expect(r.rejectedOversize).toBeGreaterThan(0); // chaos injection actually fired
  expect(r.rejectedInvalid).toBeGreaterThan(0);
  expect(r.accepted).toBeGreaterThan(total * 0.9);
  expect(r.maxInFlightPerAgent).toBeLessThanOrEqual(64); // ring stays bounded
  expect(r.samplesPerSecond).toBeGreaterThan(1_000); // fast, reproducible harness
  // Determinism: same seed replays identically.
  const replay = simulateTelemetryBurst(64, 200, { seed: 42, corruptEvery: 37 });
  expect(replay.accepted).toBe(r.accepted);
  expect(replay.rejectedOversize).toBe(r.rejectedOversize);
});

test("load: payload size enforcement rejects frames above MAX_WS_MESSAGE_BYTES with 1009", () => {
  const ok = JSON.stringify(telemetryFrame(1));
  expect(ingressGate(ok).accepted).toBe(true);
  const oversized = JSON.stringify(telemetryFrame(1)) + " ".repeat(MAX_WS_MESSAGE_BYTES);
  const res = ingressGate(oversized);
  expect(res.accepted).toBe(false);
  expect(res.closedCode).toBe(1009);
  expect(Buffer.byteLength(ok)).toBeLessThanOrEqual(MAX_WS_MESSAGE_BYTES);
});

test("hub socketMessage: oversize frames close the real socket path with 1009, bad JSON is dropped", async () => {
  // The hub db module requires DATABASE_URL at import time but connects lazily;
  // these paths return before any query runs.
  process.env.DATABASE_URL ??= "postgres://opspilot:unused@127.0.0.1:1/unused";
  const { socketMessage } = await import("../apps/hub/src/agents");
  const closed: [number, string][] = [];
  const ws = {
    data: { agentId: "00000000-0000-4000-8000-000000000000", sessionId: "s" },
    close(code: number, reason: string) {
      closed.push([code, reason]);
    },
    send() {},
  } as never;
  await socketMessage(ws, "x".repeat(MAX_WS_MESSAGE_BYTES + 1));
  expect(closed).toEqual([[1009, "Message too large"]]);
  await socketMessage(ws, "not json");
  expect(closed.length).toBe(1); // silently dropped, no close
  // Agents advertising a newer wire protocol are refused with 4000 before any DB access.
  await socketMessage(ws, JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION + 1, agentVersion: "9.9.9", capabilities: [] }));
  expect(closed[1]).toEqual([4000, "Unsupported protocol version"]);
});

test("negative: malformed, oversized and non-telemetry frames are never accepted", () => {
  expect(ingressGate("not json at all").accepted).toBe(false);
  expect(ingressGate(JSON.stringify({ noType: true })).accepted).toBe(false);
  const { seq: _seq, ...wire1 } = telemetryFrame(1);
  expect(ingressGate(JSON.stringify({ type: "telemetry", timestamp: "bogus" })).accepted).toBe(false);
  expect(ingressGate(JSON.stringify({ ...wire1, cpuPercent: 101 })).accepted).toBe(false);
  expect(ingressGate(JSON.stringify({ ...wire1, cpuPercent: Infinity })).accepted).toBe(false);
  expect(ingressGate(JSON.stringify({ ...wire1, networkRxBytes: -1 })).accepted).toBe(false);
  expect(ingressGate("x".repeat(MAX_WS_MESSAGE_BYTES + 1)).closedCode).toBe(1009);
});

test("chaos: reconnect storm supersedes old sockets and never leaks registry entries", () => {
  const storm = simulateReconnectStorm(50, 20);
  expect(storm.leaked).toBe(false);
  expect(storm.registrySize).toBeLessThanOrEqual(storm.distinctAgents);
  expect(storm.supersededClosures).toBeGreaterThan(0);
});

test("chaos: duplicate and out-of-order deliveries collapse to unique samples", () => {
  const samples = Array.from({ length: 500 }, (_, i) => telemetryFrame(i));
  const r = simulateDuplicateDelivery(samples, 120);
  expect(r.sent).toBe(620);
  expect(r.uniqueDelivered).toBe(500);
  expect(r.duplicatesDropped).toBe(120);
});

test("chaos: expired worker leases requeue within budget and terminalize when exhausted", () => {
  const now = Date.now();
  const jobs = [
    { id: "j1", attempts: 1, maxAttempts: 3, status: "running" as const, leaseExpiresAt: now - 1 },
    { id: "j2", attempts: 3, maxAttempts: 3, status: "running" as const, leaseExpiresAt: now - 1 },
    { id: "j3", attempts: 1, maxAttempts: 3, status: "running" as const, leaseExpiresAt: now + 60_000 }, // healthy lease untouched
  ];
  const events = simulateLeaseExpiry(jobs, now, 5_000);
  expect(events.find((e) => e.id === "j1")?.outcome).toBe("requeued");
  expect(events.find((e) => e.id === "j1")?.nextRetryInMs).toBe(5_000);
  expect(events.find((e) => e.id === "j2")?.outcome).toBe("failed");
  expect(events.find((e) => e.id === "j3")).toBeUndefined();
  expect(jobs[2].status).toBe("running");
});

test("chaos: queue backpressure under hub outage stays bounded and FIFO", () => {
  const q = simulateQueueBackpressure(10_000, 1_000, 300);
  expect(q.bounded).toBe(true);
  expect(q.droppedOldest).toBe(9_000);
  expect(q.sent).toBe(300);
  expect(q.retained).toBe(700);
  expect(q.fifoHead).toBe(9_300); // capacity eviction dropped the oldest first; oldest retained is the first unsent sample
  expect(q.durableTail).toBe(9_999);
  // Never pushes past capacity even with zero sends.
  const stuck = simulateQueueBackpressure(5_000, 100, 0);
  expect(stuck.retained).toBe(100);
  expect(stuck.bounded).toBe(true);
});

test("chaos: stale and future-skewed timestamps are rejected, fresh ones accepted", () => {
  const r = simulateStaleTimestamps();
  expect(r.fresh).toBe(true); // fresh accepted
  expect(r.stale).toBe(true); // stale rejected
  expect(r.future).toBe(true); // future-skewed rejected
});

test("contracts: real parser accepts generated frames and enforces protocol ceiling", () => {
  const { seq: _seq, ...frame } = telemetryFrame(7);
  expect(parseTelemetry(frame)).not.toBeNull();
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(1);
  expect(mulberry32(1)()).toBe(mulberry32(1)()); // seeded determinism
});

test("backfill: hours-old queued samples parse with sampledAt but never count as live", async () => {
  const { telemetrySampledAtMs, isLiveSample } = await hubAgents();
  const now = Date.now();
  const base = {
    type: "telemetry",
    timestamp: new Date(now).toISOString(),
    cpuPercent: 99, memoryPercent: 98, diskPercent: 97, // would breach any threshold if treated as live
    networkRxBytes: 1000, networkTxBytes: 500, uptimeSeconds: 60,
    configHashes: {},
  } as const;
  // Simulate draining 2h of queued samples (15s interval) re-stamped at flush time; the
  // newest queued sample is 121s old, i.e. the whole backlog is outside the live window.
  let parsed = 0;
  let live = 0;
  for (let i = 0; i < 480; i++) {
    const sampledAt = new Date(now - (480 - i) * 15_000 - MAX_TELEMETRY_AGE_MS - 1_000).toISOString();
    const m = parseTelemetry({ ...base, sampledAt }, now);
    if (m === null) continue;
    parsed++;
    const sampledAtMs = telemetrySampledAtMs(m, now);
    expect(sampledAtMs).toBe(now - (480 - i) * 15_000 - MAX_TELEMETRY_AGE_MS - 1_000);
    if (isLiveSample(sampledAtMs, now)) live++;
  }
  expect(parsed).toBe(480); // every backfilled frame is valid and persisted
  expect(live).toBe(0); // ...but none may trigger live threshold incidents (no alert storm)
  // A fresh sample and the exact freshness boundary are still live.
  const fresh = parseTelemetry({ ...base }, now)!;
  expect(isLiveSample(telemetrySampledAtMs(fresh, now), now)).toBe(true);
  const edge = parseTelemetry({ ...base, sampledAt: new Date(now - MAX_TELEMETRY_AGE_MS).toISOString() }, now)!;
  expect(isLiveSample(telemetrySampledAtMs(edge, now), now)).toBe(true);
  // One millisecond past the boundary is backfill-only.
  const past = parseTelemetry({ ...base, sampledAt: new Date(now - MAX_TELEMETRY_AGE_MS - 1).toISOString() }, now)!;
  expect(isLiveSample(telemetrySampledAtMs(past, now), now)).toBe(false);
});

test("hub liveness: silent sockets are swept with 4004, idle-but-fresh ones only pinged", async () => {
  const agents = await hubAgents();
  const now = Date.now();
  const closed: [string, number, string][] = [];
  const pings: string[] = [];
  const mkWs = (agentId: string) => ({
    data: { agentId, sessionId: "s" },
    close(code: number, reason: string) { closed.push([agentId, code, reason]); },
    ping() { pings.push(agentId); },
    send() {},
  }) as never;
  const staleId = "00000000-0000-4000-8000-0000000000a1";
  const idleId = "00000000-0000-4000-8000-0000000000b2";
  const activeId = "00000000-0000-4000-8000-0000000000c3";
  agents.socketOpened(mkWs(staleId));
  agents.socketOpened(mkWs(idleId));
  agents.socketOpened(mkWs(activeId));
  agents.touchSocket(staleId, now - agents.WS_HEARTBEAT_STALE_MS - 1_000); // silent past the window
  agents.touchSocket(idleId, now - agents.WS_HEARTBEAT_INTERVAL_MS - 1_000); // idle one interval: ping only
  agents.touchSocket(activeId, now); // active: untouched
  const swept = agents.sweepStaleSockets(now);
  expect(swept).toEqual([staleId]);
  expect(closed).toEqual([[staleId, WS_CLOSE_LIVENESS_TIMEOUT, "heartbeat timeout"]]);
  expect(closed[0][1]).toBe(4004);
  expect(pings).toEqual([idleId]);
  // Pure staleness predicate boundaries.
  expect(agents.isSocketStale(now - agents.WS_HEARTBEAT_STALE_MS - 1, now)).toBe(true);
  expect(agents.isSocketStale(now - agents.WS_HEARTBEAT_STALE_MS, now)).toBe(false);
  expect(agents.isSocketStale(now - 1, now)).toBe(false);
  // A swept agent without a registered socket is simply forgotten, not closed.
  agents.touchSocket("00000000-0000-4000-8000-0000000000d4", now - agents.WS_HEARTBEAT_STALE_MS - 1);
  expect(agents.sweepStaleSockets(now)).toEqual([]);
});

test("hub liveness: socketHeartbeat (ping/pong) keeps the active socket alive past WS_HEARTBEAT_STALE_MS, superseded sockets are ignored", async () => {
  const agents = await hubAgents();
  const now = Date.now();
  const closed: [string, number, string][] = [];
  const pings: string[] = [];
  const mkWs = (agentId: string) => ({
    data: { agentId, sessionId: "s" },
    close(code: number, reason: string) { closed.push([agentId, code, reason]); },
    ping() { pings.push(agentId); },
    send() {},
  }) as never;
  const hbId = "00000000-0000-4000-8000-000000000aa1"; // stays alive via pong heartbeats
  const goneId = "00000000-0000-4000-8000-000000000bb2"; // superseded socket's heartbeats must not count
  const active = mkWs(hbId);
  const superseded = mkWs(goneId);
  agents.socketOpened(active);
  agents.socketOpened(superseded);
  agents.socketOpened(mkWs(goneId)); // new session supersedes the old socket for goneId
  // Last real inbound traffic for both agents was 60s ago: idle past one interval, inside the stale window.
  agents.touchSocket(hbId, now - 60_000);
  agents.touchSocket(goneId, now - 60_000);
  expect(agents.sweepStaleSockets(now)).toEqual([]); // both only pinged, none closed yet
  pings.length = 0;
  closed.length = 0;
  // A pong control frame arrives on the active socket: liveness is refreshed to real now.
  agents.socketHeartbeat(active);
  // A pong arrives on the superseded socket: ignored, connections.get(goneId) !== superseded.
  agents.socketHeartbeat(superseded);
  // 91s after the last real traffic: without the heartbeat hbId would be swept; the pong kept it alive.
  const sweepAt = now - 60_000 + agents.WS_HEARTBEAT_STALE_MS + 1_000;
  const swept = agents.sweepStaleSockets(sweepAt);
  expect(swept).not.toContain(hbId);
  expect(swept).toContain(goneId); // superseded pong was ignored, so it is still swept
  expect(closed).toEqual([[goneId, WS_CLOSE_LIVENESS_TIMEOUT, "heartbeat timeout"]]);
  expect(closed[0][1]).toBe(4004);
  expect(pings).toEqual([hbId]); // alive but idle past one interval: pinged, never closed
  // A heartbeat from an unregistered socket is ignored and never closed by the sweep.
  agents.socketHeartbeat(mkWs("00000000-0000-4000-8000-000000000cc3"));
  expect(agents.sweepStaleSockets(sweepAt + agents.WS_HEARTBEAT_STALE_MS)).not.toContain("00000000-0000-4000-8000-000000000cc3");
});

test("hub liveness: sweepStaleSockets forces offline cleanup and terminate() even if close() throws or never fires close", async () => {
  const agents = await hubAgents();
  const now = Date.now();
  const droppedId = "00000000-0000-4000-8000-000000000dd4";
  let terminated = false;
  const throwingWs = {
    data: { agentId: droppedId, sessionId: "s" },
    close() {
      throw new Error("broken pipe");
    },
    terminate() {
      terminated = true;
    },
    ping() {},
    send() {},
  } as never;

  agents.socketOpened(throwingWs);
  expect(agents.agentOnline(droppedId)).toBe(true);
  agents.touchSocket(droppedId, now - agents.WS_HEARTBEAT_STALE_MS - 1_000);

  expect(agents.sweepStaleSockets(now)).toEqual([droppedId]);
  expect(terminated).toBe(true);
  // Synchronous unregistering via socketClosed(ws) clears connections even though close() threw.
  expect(agents.agentOnline(droppedId)).toBe(false);
  expect(agents.sweepStaleSockets(now + 1)).toEqual([]);
  expect(agents.closeAgentSocket(droppedId, 4004, "again")).toBe(false);
});
