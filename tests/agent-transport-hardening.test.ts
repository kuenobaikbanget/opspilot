import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  frameRejected,
  hasReplayEnvelope,
  parseFrameEnvelope,
  parseFrameRejected,
  requiresReplayEnvelope,
  WS_CLOSE_REPLAY_DETECTED,
  WS_CLOSE_SESSION_TTL_EXCEEDED,
  WS_CLOSE_TELEMETRY_FLOOD,
  PROTOCOL_REPLAY_MIN_VERSION,
  PROTOCOL_VERSION,
  MAX_REPLAYED_FRAMES_PER_SESSION,
  TELEMETRY_MAX_FRAMES_PER_WINDOW,
  TELEMETRY_MAX_REJECTED_BEFORE_CLOSE,
  TELEMETRY_MAX_CONFIG_HASHES_PER_WINDOW,
  type AgentTelemetry,
} from "../packages/contracts/src/index";
import { providerTestDatabaseAvailable, withProviderTestDb } from "./helpers/provider-test-db";

// The hub modules require DATABASE_URL at import time; the pure guards never query it.
process.env.DATABASE_URL ??= "postgres://opspilot:unused@127.0.0.1:1/unused";

const { ReplayGuard, TelemetryQuota, agentTransportTtlMs, isTransportSessionExpired, msgIdAlreadySeen } = await import("../apps/hub/src/transport");
const { socketClosed, socketMessage, socketOpened } = await import("../apps/hub/src/agents");
const { runOperationalRetention } = await import("../apps/worker/src/jobs");

/**
 * Phase 3 (Wave 2) transport hardening: envelope replay fields, per-session replay
 * guard, transport max-TTL, per-agent telemetry resource accounting, cross-replica
 * msgId dedupe (migration 021) and bounded worker cleanup.
 */

const root = new URL("../", import.meta.url).pathname;
const integration = providerTestDatabaseAvailable ? test : test.skip;

async function migrate(databaseUrl: string) {
  const migration = Bun.spawnSync([process.execPath, "--no-env-file", "tools/migrate.ts"], {
    cwd: root, env: { DATABASE_URL: databaseUrl }, timeout: 30_000,
  });
  if (!migration.success) throw new Error(`Migration failed: ${migration.stderr.toString()}`);
}

// --- contracts: envelope parsing -------------------------------------------------

test("parseFrameEnvelope strips seq/msgId and keeps the payload for strict parsers", () => {
  const parsed = parseFrameEnvelope({ type: "telemetry", seq: 7, msgId: "abc-123_XY", cpuPercent: 1 });
  expect(parsed).toEqual({ type: "telemetry", seq: 7, msgId: "abc-123_XY", payload: { type: "telemetry", cpuPercent: 1 } });
  // Legacy frames without replay fields still parse.
  expect(parseFrameEnvelope({ type: "hello", protocolVersion: 1 })).toEqual({
    type: "hello", seq: null, msgId: null, payload: { type: "hello", protocolVersion: 1 },
  });
});

test("parseFrameEnvelope rejects malformed replay fields and missing type", () => {
  expect(parseFrameEnvelope({ seq: 1 })).toBeNull();
  expect(parseFrameEnvelope({ type: 42 })).toBeNull();
  expect(parseFrameEnvelope({ type: "" })).toBeNull();
  expect(parseFrameEnvelope("nope")).toBeNull();
  expect(parseFrameEnvelope(null)).toBeNull();
  for (const bad of [0, -1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1, NaN]) {
    expect(parseFrameEnvelope({ type: "telemetry", seq: bad })).toBeNull();
  }
  for (const bad of ["", " ", "x".repeat(129), "bad id!", "with/slash"]) {
    expect(parseFrameEnvelope({ type: "telemetry", msgId: bad })).toBeNull();
  }
  // Boundary: 128-char msgId and max safe integer seq are accepted.
  expect(parseFrameEnvelope({ type: "telemetry", msgId: "x".repeat(128), seq: Number.MAX_SAFE_INTEGER })?.seq).toBe(Number.MAX_SAFE_INTEGER);
});

test("frameRejected round-trips through parseFrameRejected and rejects garbage", () => {
  expect(parseFrameRejected(frameRejected("replay", 3))).toEqual({ type: "frame_rejected", reason: "replay", rejected: 3 });
  expect(parseFrameRejected(frameRejected("rate_limited", 2, 30))).toEqual({ type: "frame_rejected", reason: "rate_limited", rejected: 2, retryAfterSeconds: 30 });
  expect(parseFrameRejected(frameRejected("work_quota", 1, 60))).toEqual({ type: "frame_rejected", reason: "work_quota", rejected: 1, retryAfterSeconds: 60 });
  expect(parseFrameRejected({ type: "frame_rejected", reason: "nope", rejected: 1 })).toBeNull();
  expect(parseFrameRejected({ type: "frame_rejected", reason: "replay", rejected: 0 })).toBeNull();
  expect(parseFrameRejected({ type: "frame_rejected", reason: "replay", rejected: 1, retryAfterSeconds: -1 })).toBeNull();
  expect(parseFrameRejected({ type: "frame_rejected", reason: "replay", rejected: 1, extra: 1 })).toBeNull();
  expect(parseFrameRejected({ type: "hello_ack" })).toBeNull();
});

test("hardening close codes are distinct and protocol v3 carries envelope replay fields", () => {
  expect(new Set([WS_CLOSE_REPLAY_DETECTED, WS_CLOSE_SESSION_TTL_EXCEEDED, WS_CLOSE_TELEMETRY_FLOOD]).size).toBe(3);
  expect(WS_CLOSE_REPLAY_DETECTED).toBe(4005);
  expect(WS_CLOSE_SESSION_TTL_EXCEEDED).toBe(4006);
  expect(WS_CLOSE_TELEMETRY_FLOOD).toBe(4007);
  expect(PROTOCOL_VERSION).toBe(3);
  expect(PROTOCOL_REPLAY_MIN_VERSION).toBe(3);
  expect(requiresReplayEnvelope(undefined)).toBe(false);
  expect(requiresReplayEnvelope(1)).toBe(false);
  expect(requiresReplayEnvelope(2)).toBe(false);
  expect(requiresReplayEnvelope(3)).toBe(true);
  expect(hasReplayEnvelope(parseFrameEnvelope({ type: "hello", protocolVersion: 3 })!)).toBe(false);
  expect(hasReplayEnvelope(parseFrameEnvelope({ type: "hello", protocolVersion: 3, seq: 1 })!)).toBe(false);
  expect(hasReplayEnvelope(parseFrameEnvelope({ type: "hello", protocolVersion: 3, msgId: "m1" })!)).toBe(false);
  expect(hasReplayEnvelope(parseFrameEnvelope({ type: "hello", protocolVersion: 3, seq: 1, msgId: "m1" })!)).toBe(true);
});

test("socketMessage enforces seq and msgId for protocol v3 hello and v3 sessions (unit)", async () => {
  const agentId = "00000000-0000-4000-8000-000000000333";
  const sent: unknown[] = [];
  const closed: [number, string][] = [];
  const ws = {
    data: {
      agentId,
      sessionId: "v3-unit-session-1",
      connectedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    },
    send(payload: string) {
      sent.push(JSON.parse(payload));
    },
    close(code: number, reason: string) {
      closed.push([code, reason]);
    },
    terminate() {},
  } as never;

  socketOpened(ws);
  try {
    // v3 hello missing both seq and msgId is rejected as replay without sending hello_ack.
    await socketMessage(ws, JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"] }));
    // v3 hello missing only msgId or only seq is also rejected.
    await socketMessage(ws, JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"], seq: 1 }));
    await socketMessage(ws, JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"], msgId: "h-1" }));
    expect(sent).toEqual([
      { type: "frame_rejected", reason: "replay", rejected: 1 },
      { type: "frame_rejected", reason: "replay", rejected: 2 },
      { type: "frame_rejected", reason: "replay", rejected: 3 },
    ]);

    // A v3 session (protocolVersion: 3 recorded on SocketData) also rejects telemetry omitting seq or msgId.
    (ws as { data: { protocolVersion?: number } }).data.protocolVersion = 3;
    await socketMessage(ws, JSON.stringify({
      type: "telemetry",
      timestamp: new Date().toISOString(),
      cpuPercent: 10, memoryPercent: 20, diskPercent: 30,
      networkRxBytes: 1, networkTxBytes: 2, uptimeSeconds: 3, configHashes: {},
    }));
    expect(sent.at(-1)).toEqual({ type: "frame_rejected", reason: "replay", rejected: 4 });

    // Exceeding MAX_REPLAYED_FRAMES_PER_SESSION (5) closes with 4005.
    await socketMessage(ws, JSON.stringify({
      type: "telemetry",
      timestamp: new Date().toISOString(),
      cpuPercent: 10, memoryPercent: 20, diskPercent: 30,
      networkRxBytes: 1, networkTxBytes: 2, uptimeSeconds: 3, configHashes: {},
      seq: 1,
    }));
    expect(closed).toEqual([[WS_CLOSE_REPLAY_DETECTED, "Replayed frame detected"]]);
  } finally {
    socketClosed(ws);
  }
});

// --- ReplayGuard -------------------------------------------------------------------

test("ReplayGuard enforces strictly increasing seq per session and counts replays", () => {
  const guard = new ReplayGuard(3);
  guard.open("s1");
  expect(guard.checkSeq("s1", 1)).toBe(true);
  expect(guard.checkSeq("s1", 2)).toBe(true);
  expect(guard.checkSeq("s1", 2)).toBe(false); // duplicate
  expect(guard.checkSeq("s1", 1)).toBe(false); // regression
  expect(guard.replayCount("s1")).toBe(0); // checkSeq alone does not count
  expect(guard.noteReplay("s1")).toBe(1);
  expect(guard.shouldClose("s1")).toBe(false);
  expect(guard.noteReplay("s1")).toBe(2);
  expect(guard.noteReplay("s1")).toBe(3);
  expect(guard.shouldClose("s1")).toBe(true);
  // Frames without seq always pass (legacy agents).
  expect(guard.checkSeq("s1", null)).toBe(true);
  // Unknown session is treated as replay.
  expect(guard.checkSeq("gone", 5)).toBe(false);
  expect(guard.noteReplay("gone")).toBe(3);
  // Close drops the session.
  guard.close("s1");
  expect(guard.size).toBe(0);
  expect(guard.checkSeq("s1", 9)).toBe(false);
});

test("ReplayGuard is bounded: open prunes when the session map hits its cap", () => {
  const guard = new ReplayGuard(1);
  for (let i = 0; i < 100_001; i++) guard.open(`s${i}`);
  expect(guard.size).toBeLessThanOrEqual(100_000);
});

// --- transport TTL -----------------------------------------------------------------

test("agentTransportTtlMs defaults to 6h and clamps env overrides; isTransportSessionExpired enforces it", () => {
  expect(agentTransportTtlMs({})).toBe(6 * 3600 * 1000);
  expect(agentTransportTtlMs({ AGENT_SESSION_MAX_TTL_SECONDS: "2" })).toBe(2_000);
  expect(agentTransportTtlMs({ AGENT_SESSION_MAX_TTL_SECONDS: "0" })).toBe(6 * 3600 * 1000); // below min -> fallback
  expect(agentTransportTtlMs({ AGENT_SESSION_MAX_TTL_SECONDS: "999999999" })).toBe(6 * 3600 * 1000); // above max -> fallback
  const ttl = 3_000;
  expect(isTransportSessionExpired(1_000, 3_999, ttl)).toBe(false);
  expect(isTransportSessionExpired(1_000, 4_001, ttl)).toBe(true);
});

// --- TelemetryQuota ----------------------------------------------------------------

const telemetryFrame = (seq: number, msgId: string, hashes = 0): AgentTelemetry & { seq: number; msgId: string } => ({
  type: "telemetry",
  timestamp: new Date().toISOString(),
  cpuPercent: 10,
  memoryPercent: 20,
  diskPercent: 30,
  networkRxBytes: 1,
  networkTxBytes: 2,
  uptimeSeconds: 3,
  configHashes: Object.fromEntries(Array.from({ length: hashes }, (_, i) => [`/etc/f${i}.conf`, "a".repeat(64)])),
  seq,
  msgId,
});

test("TelemetryQuota bounds frames per window and escalates rejections to a close", () => {
  let now = 1_000_000;
  const quota = new TelemetryQuota({ windowMs: 60_000, maxFrames: 5, maxHashes: 100, maxRejectedBeforeClose: 3, now: () => now });
  for (let i = 0; i < 5; i++) {
    const verdict = quota.check("agent-1", 0);
    expect(verdict.allowed).toBe(true);
  }
  const sixth = quota.check("agent-1", 0);
  expect(sixth.allowed).toBe(false);
  if (!sixth.allowed) {
    expect(sixth.reason).toBe("rate_limited");
    expect(sixth.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(sixth.rejected).toBe(1);
    expect(sixth.shouldClose).toBe(false);
  }
  const seventh = quota.check("agent-1", 0);
  const eighth = quota.check("agent-1", 0);
  expect(seventh.allowed).toBe(false);
  expect(eighth.allowed).toBe(false);
  if (!eighth.allowed) {
    expect(eighth.rejected).toBe(3);
    expect(eighth.shouldClose).toBe(true); // flood tolerance spent -> close 4007
  }
  // A different agent is unaffected.
  expect(quota.check("agent-2", 0).allowed).toBe(true);
  // After the window slides, the budget recovers and the rejection counter resets.
  now += 61_000;
  expect(quota.check("agent-1", 0).allowed).toBe(true);
  expect(quota.rejectedCount("agent-1")).toBe(0);
});

test("TelemetryQuota bounds config-hash work per window (work_quota)", () => {
  let now = 1_000_000;
  const quota = new TelemetryQuota({ windowMs: 60_000, maxFrames: 100, maxHashes: 10, maxRejectedBeforeClose: 10, now: () => now });
  expect(quota.check("a", 6).allowed).toBe(true); // 6 hash entries
  expect(quota.check("a", 4).allowed).toBe(true); // 10 total
  const over = quota.check("a", 1);
  expect(over.allowed).toBe(false);
  if (!over.allowed) expect(over.reason).toBe("work_quota");
  // Frames with no hashes still count against the frame budget only.
  expect(quota.check("a", 0).allowed).toBe(true);
  now += 61_000;
  expect(quota.check("a", 10).allowed).toBe(true);
});

test("TelemetryQuota resets rejection count per session on reconnect while preserving the per-agent rate window", () => {
  let now = 1_000_000;
  const quota = new TelemetryQuota({ windowMs: 60_000, maxFrames: 3, maxHashes: 100, maxRejectedBeforeClose: 2, now: () => now });
  for (let i = 0; i < 3; i++) {
    expect(quota.check("agent-1", 0, "sess-1").allowed).toBe(true);
  }
  const r1 = quota.check("agent-1", 0, "sess-1");
  const r2 = quota.check("agent-1", 0, "sess-1");
  expect(r1.allowed).toBe(false);
  expect(r2.allowed).toBe(false);
  if (!r2.allowed) {
    expect(r2.rejected).toBe(2);
    expect(r2.shouldClose).toBe(true); // sess-1 hits 4007
  }

  // Close sess-1 and reconnect as sess-2 within the same 60s window.
  quota.closeSession("sess-1");
  expect(quota.rejectedCount("sess-1")).toBe(0);
  const reconnectFirst = quota.check("agent-1", 0, "sess-2");
  expect(reconnectFirst.allowed).toBe(false);
  if (!reconnectFirst.allowed) {
    // Rate limit still applies per agentId, but rejected starts fresh at 1 with retryAfterSeconds
    // instead of immediately triggering shouldClose (4007) on the first frame.
    expect(reconnectFirst.reason).toBe("rate_limited");
    expect(reconnectFirst.rejected).toBe(1);
    expect(reconnectFirst.shouldClose).toBe(false);
    expect(reconnectFirst.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  }

  // Closing an older superseded session does not reset a newer active session's counter.
  const sess3 = quota.check("agent-1", 0, "sess-3");
  expect(sess3.allowed).toBe(false);
  quota.closeSession("sess-2");
  expect(quota.rejectedCount("sess-3")).toBe(1);
});

test("TelemetryQuota map is hard-capped per agent", () => {
  const quota = new TelemetryQuota({ maxAgents: 100, now: () => 1_000_000 });
  for (let i = 0; i < 500; i++) quota.check(`agent-${i}`, 0);
  expect(quota.size).toBeLessThanOrEqual(100);
});

test("quota constants match the documented budgets", () => {
  expect(TELEMETRY_MAX_FRAMES_PER_WINDOW).toBe(40);
  expect(TELEMETRY_MAX_CONFIG_HASHES_PER_WINDOW).toBe(200);
  expect(TELEMETRY_MAX_REJECTED_BEFORE_CLOSE).toBe(10);
  expect(MAX_REPLAYED_FRAMES_PER_SESSION).toBe(5);
});

// --- integration: cross-replica msgId dedupe + retention (migration 021) -----------

integration("msgIdAlreadySeen dedupes across calls (replicas) and expires rows are pruned by retention", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    const [agent] = await db<{ id: string }[]>`INSERT INTO agents (hostname, token_hash) VALUES ('replay-host', 'hash') RETURNING id`;
    expect(await msgIdAlreadySeen(db, agent.id, "msg-1")).toBe(false); // first use: accepted
    expect(await msgIdAlreadySeen(db, agent.id, "msg-1")).toBe(true);  // replay: rejected
    expect(await msgIdAlreadySeen(db, agent.id, "msg-2")).toBe(false);
    // A different agent may reuse the same msgId string.
    const [other] = await db<{ id: string }[]>`INSERT INTO agents (hostname, token_hash) VALUES ('other-host', 'hash') RETURNING id`;
    expect(await msgIdAlreadySeen(db, other.id, "msg-1")).toBe(false);

    // Worker retention cleans expired replay rows, rate-limit windows and transport sessions.
    await db`INSERT INTO agent_replay_seen (agent_id, msg_id, seen_at, expires_at)
      VALUES (${agent.id}, 'old-msg', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour')`;
    await db`INSERT INTO rate_limit_windows (bucket_key, window_start, hits)
      VALUES ('login:1.2.3.4', NOW() - INTERVAL '3 days', 5)`;
    await db`INSERT INTO agent_transport_sessions (session_id, agent_id, hub_instance, created_at, expires_at, closed_at)
      VALUES (${crypto.randomUUID()}, ${agent.id}, 'hub-a:1', NOW() - INTERVAL '3 days', NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days')`;
    // Fresh rows are kept.
    await db`INSERT INTO agent_replay_seen (agent_id, msg_id, seen_at, expires_at)
      VALUES (${agent.id}, 'fresh-msg', NOW(), NOW() + INTERVAL '10 minutes')`;
    expect(await runOperationalRetention(db)).toBe(true);
    expect((await db`SELECT COUNT(*)::int AS n FROM agent_replay_seen WHERE msg_id='old-msg'`)[0].n).toBe(0);
    expect((await db`SELECT COUNT(*)::int AS n FROM agent_replay_seen WHERE msg_id='fresh-msg'`)[0].n).toBe(1);
    expect((await db`SELECT COUNT(*)::int AS n FROM rate_limit_windows WHERE bucket_key='login:1.2.3.4'`)[0].n).toBe(0);
    expect((await db`SELECT COUNT(*)::int AS n FROM agent_transport_sessions`)[0].n).toBe(0);
    // Idempotent.
    expect(await runOperationalRetention(db)).toBe(false);
  });
});

// --- integration: end-to-end hub WS replay / flood / TTL ----------------------------

type HubProc = { port: number; stop: () => void };

async function startHub(databaseUrl: string, extraEnv: Record<string, string> = {}): Promise<HubProc> {
  const hub = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    const serve = Bun.serve;
    Bun.serve = options => serve({ ...options, hostname: "127.0.0.1" });
    await import("./apps/hub/src/index.ts");
  `], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      DATABASE_URL: databaseUrl,
      PORT: "0",
      NODE_ENV: "development",
      DISABLE_AUTH: "true",
      SESSION_SECRET: "disposable-transport-hardening-test-secret",
      COOKIE_SECURE: "false",
      ...extraEnv,
    },
  });
  let stderr = "";
  const stderrTask = new Response(hub.stderr).text().then((text) => { stderr = text; });
  try {
    const reader = hub.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let port = "";
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !port) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value?: undefined }>((resolve) => setTimeout(() => resolve({ done: true }), 200)),
      ]);
      if (next.value) buf += decoder.decode(next.value);
      port = buf.match(/localhost:(\d+)/)?.[1] ?? "";
      if (next.done && !port) break;
    }
    await reader.cancel().catch(() => {});
    if (!port) {
      hub.kill(9);
      await hub.exited;
      await stderrTask;
      throw new Error(`Hub did not listen. ${stderr}`);
    }
    return {
      port: Number(port),
      stop: () => {
        hub.kill(9);
      },
    };
  } catch (error) {
    hub.kill(9);
    await hub.exited;
    await stderrTask;
    throw error;
  }
}

type AgentClient = {
  ws: WebSocket;
  messages: unknown[];
  closeEvents: { code: number; reason: string }[];
};

function connectAgent(port: number, agentId: string, agentSecret: string): AgentClient {
  const client: AgentClient = { ws: null as never, messages: [], closeEvents: [] };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agents/connect`, {
    headers: { Authorization: `Bearer ${agentSecret}`, "X-OpsPilot-Agent-ID": agentId },
  });
  client.ws = ws;
  ws.addEventListener("message", (event) => {
    try {
      client.messages.push(JSON.parse(String(event.data)));
    } catch {
      client.messages.push(String(event.data));
    }
  });
  ws.addEventListener("close", (event) => {
    client.closeEvents.push({ code: event.code, reason: event.reason });
  });
  return client;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

async function enrollAgent(port: number, hostname = "transport-test-host"): Promise<{ agentId: string; agentSecret: string }> {
  const tokenResponse = await fetch(`http://127.0.0.1:${port}/api/agents/enrollment-token`, { method: "POST" });
  expect(tokenResponse.status).toBe(201);
  const { token } = await tokenResponse.json();
  const enrollResponse = await fetch(`http://127.0.0.1:${port}/api/agents/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, hostname, version: "0.1.0", protocolVersion: 3 }),
  });
  expect(enrollResponse.status).toBe(201);
  return (await enrollResponse.json()) as { agentId: string; agentSecret: string };
}

integration("hub WS: replayed seq/msgId frames are rejected and close 4005; flood closes 4007; TTL closes 4006", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    const hub = await startHub(url, { AGENT_SESSION_MAX_TTL_SECONDS: "3" });
    try {
      const { agentId, agentSecret } = await enrollAgent(hub.port);

      // --- hello + accepted telemetry ---
      const client = connectAgent(hub.port, agentId, agentSecret);
      await waitFor(() => client.ws.readyState === WebSocket.OPEN);
      client.ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"], seq: 1, msgId: "hello-1" }));
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === "hello_ack"));
      client.ws.send(JSON.stringify({ ...telemetryFrame(2, "t-1"), timestamp: new Date().toISOString() }));
      // Wait until the sample lands in PostgreSQL.
      const deadline = Date.now() + 8_000;
      let samples = 0;
      while (Date.now() < deadline) {
        samples = (await db`SELECT COUNT(*)::int AS n FROM metric_samples WHERE agent_id=${agentId}`)[0].n;
        if (samples === 1) break;
        await sleep(50);
      }
      expect(samples).toBe(1);

      // --- seq replay: same seq again is a replay; tolerance closes with 4005 ---
      for (let i = 0; i < MAX_REPLAYED_FRAMES_PER_SESSION; i++) {
        client.ws.send(JSON.stringify({ ...telemetryFrame(2, `replay-${i}`), timestamp: new Date().toISOString() }));
      }
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === "frame_rejected" && (m as { reason?: string }).reason === "replay"));
      await waitFor(() => client.closeEvents.length > 0);
      expect(client.closeEvents.at(-1)?.code).toBe(WS_CLOSE_REPLAY_DETECTED);

      // --- msgId replay across a NEW transport session (reconnect) ---
      const client2 = connectAgent(hub.port, agentId, agentSecret);
      await waitFor(() => client2.ws.readyState === WebSocket.OPEN);
      client2.ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"], seq: 1, msgId: "hello-2" }));
      await waitFor(() => client2.messages.some((m) => (m as { type?: string }).type === "hello_ack"));
      // Replay the consumed msgId "t-1" on the fresh session with a fresh seq.
      client2.ws.send(JSON.stringify({ ...telemetryFrame(2, "t-1"), timestamp: new Date().toISOString() }));
      await waitFor(() => client2.messages.some((m) => (m as { type?: string }).type === "frame_rejected"));
      const rejected = client2.messages.find((m) => (m as { type?: string }).type === "frame_rejected") as { reason: string };
      expect(rejected.reason).toBe("replay");
      // The replayed frame must not be persisted twice.
      await sleep(300);
      expect((await db`SELECT COUNT(*)::int AS n FROM metric_samples WHERE agent_id=${agentId}`)[0].n).toBe(1);

      // --- telemetry flood: bounded rejections then close 4007 ---
      const floodMessagesBefore = client2.messages.length;
      let seq = 100;
      for (let i = 0; i < TELEMETRY_MAX_FRAMES_PER_WINDOW + TELEMETRY_MAX_REJECTED_BEFORE_CLOSE + 5; i++) {
        client2.ws.send(JSON.stringify({ ...telemetryFrame(seq++, `flood-${i}`), timestamp: new Date().toISOString() }));
      }
      await waitFor(() => client2.messages.slice(floodMessagesBefore).some((m) => (m as { type?: string }).type === "frame_rejected" && (m as { reason?: string }).reason === "rate_limited"));
      await waitFor(() => client2.closeEvents.length > 0);
      expect(client2.closeEvents.at(-1)?.code).toBe(WS_CLOSE_TELEMETRY_FLOOD);
      // Ingestion stayed bounded: far fewer samples than frames sent.
      await sleep(300);
      const flooded = (await db`SELECT COUNT(*)::int AS n FROM metric_samples WHERE agent_id=${agentId}`)[0].n;
      expect(flooded).toBeLessThanOrEqual(1 + TELEMETRY_MAX_FRAMES_PER_WINDOW);

      // --- reconnect after 4007 within the same 60s window gets frame_rejected(retryAfterSeconds), not instant 4007 ---
      const client2b = connectAgent(hub.port, agentId, agentSecret);
      await waitFor(() => client2b.ws.readyState === WebSocket.OPEN);
      client2b.ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"], seq: 1, msgId: "hello-2b" }));
      await waitFor(() => client2b.messages.some((m) => (m as { type?: string }).type === "hello_ack"));
      client2b.ws.send(JSON.stringify({ ...telemetryFrame(2, "post-4007-1"), timestamp: new Date().toISOString() }));
      const postFloodRej = await waitFor(() =>
        client2b.messages.find((m) => (m as { type?: string }).type === "frame_rejected") as
          | { type: string; reason: string; rejected: number; retryAfterSeconds?: number }
          | undefined,
      );
      expect(postFloodRej.reason).toBe("rate_limited");
      expect(postFloodRej.rejected).toBe(1);
      expect(postFloodRej.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(client2b.closeEvents.length).toBe(0);
      client2b.ws.close();

      // --- protocol v3 session cannot bypass replay checks by omitting seq/msgId ---
      // Enroll an isolated agent so in-flight writes still draining on agentId's
      // serialized telemetry chain from the flood above cannot race the sample-count
      // assertion, and so this check runs against a fresh telemetry quota.
      const v3Agent = await enrollAgent(hub.port, "transport-v3-no-replay-host");
      const v3NoReplayClient = connectAgent(hub.port, v3Agent.agentId, v3Agent.agentSecret);
      await waitFor(() => v3NoReplayClient.ws.readyState === WebSocket.OPEN);
      v3NoReplayClient.ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"] }));
      const helloRej = await waitFor(() =>
        v3NoReplayClient.messages.find((m) => (m as { type?: string }).type === "frame_rejected") as
          | { type: string; reason: string; rejected: number }
          | undefined,
      );
      expect(helloRej.reason).toBe("replay");
      expect(v3NoReplayClient.messages.some((m) => (m as { type?: string }).type === "hello_ack")).toBe(false);
      // Now send a valid v3 hello, then send telemetry omitting seq/msgId -> rejected as replay and closes 4005.
      v3NoReplayClient.ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"], seq: 1, msgId: "hello-v3-valid" }));
      await waitFor(() => v3NoReplayClient.messages.some((m) => (m as { type?: string }).type === "hello_ack"));
      const { seq: _s, msgId: _m, ...bareTelemetry } = telemetryFrame(2, "unused");
      for (let i = 0; i < MAX_REPLAYED_FRAMES_PER_SESSION; i++) {
        v3NoReplayClient.ws.send(JSON.stringify({ ...bareTelemetry, timestamp: new Date().toISOString() }));
      }
      await waitFor(() => v3NoReplayClient.closeEvents.length > 0);
      expect(v3NoReplayClient.closeEvents.at(-1)?.code).toBe(WS_CLOSE_REPLAY_DETECTED);
      expect((await db`SELECT COUNT(*)::int AS n FROM metric_samples WHERE agent_id=${v3Agent.agentId}`)[0].n).toBe(0);

      // --- transport max-TTL: a socket older than the TTL is closed with 4006 ---
      const client3 = connectAgent(hub.port, agentId, agentSecret);
      await waitFor(() => client3.ws.readyState === WebSocket.OPEN);
      client3.ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, agentVersion: "0.1.0", capabilities: ["telemetry"], seq: 1, msgId: "hello-3" }));
      await waitFor(() => client3.messages.some((m) => (m as { type?: string }).type === "hello_ack"));
      await sleep(3_500); // AGENT_SESSION_MAX_TTL_SECONDS=3
      client3.ws.send(JSON.stringify({ ...telemetryFrame(2, "ttl-1"), timestamp: new Date().toISOString() }));
      await waitFor(() => client3.closeEvents.length > 0);
      expect(client3.closeEvents.at(-1)?.code).toBe(WS_CLOSE_SESSION_TTL_EXCEEDED);
      // The transport session row records the TTL window.
      const rows = await db<{ expires_at: Date; closed_at: Date | null }[]>`
        SELECT expires_at, closed_at FROM agent_transport_sessions WHERE agent_id=${agentId} ORDER BY created_at`;
      expect(rows.length).toBeGreaterThanOrEqual(3);
      expect(rows.every((r) => r.expires_at.getTime() - Date.now() < 4_000)).toBe(true);
    } finally {
      hub.stop();
    }
  });
}, 60_000);

integration("hub HTTP: shared PostgreSQL rate limiting returns 429 with Retry-After on login", async () => {
  await withProviderTestDb(async (_db, url) => {
    await migrate(url);
    // Login limiter: 3 per 5 minutes per IP for this run (default is 5 per 5min).
    const hub = await startHub(url, {
      DISABLE_AUTH: "false",
      ADMIN_PASSWORD: "transport-hardening-test-password",
      ALLOWED_ORIGIN: "http://localhost:3000",
      RATE_LIMIT_LOGIN_MAX: "3",
      RATE_LIMIT_LOGIN_WINDOW_MS: "300000",
    });
    try {
      const attempt = () => fetch(`http://127.0.0.1:${hub.port}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({ password: "wrong-password-for-rate-limit-test" }),
      });
      const statuses: number[] = [];
      const retryAfters: (string | null)[] = [];
      for (let i = 0; i < 5; i++) {
        const response = await attempt();
        statuses.push(response.status);
        retryAfters.push(response.headers.get("retry-after"));
      }
      expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
      expect(statuses[3]).toBe(429);
      expect(statuses[4]).toBe(429);
      expect(Number(retryAfters[3])).toBeGreaterThan(0);
      expect(Number(retryAfters[3])).toBeLessThanOrEqual(300);
      const body = (await (await attempt()).json()) as { code?: string };
      expect(body.code).toBe("rate_limited");
    } finally {
      hub.stop();
    }
  });
}, 30_000);
