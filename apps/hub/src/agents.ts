import type { ServerWebSocket } from "bun";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import { minimizeDiagnosticOutput } from "@opspilot/ai";
import {
  MAX_CONFIG_SNAPSHOT_BYTES,
  MAX_HOST_SIGNALS_BYTES,
  MAX_QUEUED_TELEMETRY_AGE_MS,
  MAX_SECURITY_EVENTS_BYTES,
  MAX_SYSTEMD_REPORT_BYTES,
  MAX_TELEMETRY_AGE_MS,
  MAX_WS_MESSAGE_BYTES,
  MAX_WORKLOAD_INVENTORY_BYTES,
  PROTOCOL_VERSION,
  WS_CLOSE_AGENT_REVOKED,
  WS_CLOSE_CREDENTIAL_ROTATED,
  WS_CLOSE_LIVENESS_TIMEOUT,
  WS_CLOSE_REPLAY_DETECTED,
  WS_CLOSE_SESSION_TTL_EXCEEDED,
  WS_CLOSE_SUPERSEDED,
  WS_CLOSE_TELEMETRY_FLOOD,
  frameRejected,
  hasReplayEnvelope,
  negotiateCapabilities,
  parseAgentHello,
  parseAgentTimestamp,
  parseConfigSnapshot,
  parseDiagnosticResult,
  parseFrameEnvelope,
  parseHostSignals,
  parseSecurityEventsFrame,
  parseSystemdReport,
  parseTelemetry,
  parseWorkloadInventory,
  requiresReplayEnvelope,
  type AgentCapability,
  type AgentTelemetry,
  type DiagnosticTool,
  type HelloAck,
} from "@opspilot/contracts";
import { db, hashSecret, audit } from "./db";
import { recordConfigTransition, type ConfigTransitionOptions } from "./drift";
import { invalid, j, urlUUID } from "./http";
import { checkThresholds, addEvidence } from "./incidents";
import { storeHostSignals } from "./host-signals";
import { recordAgentSecurityEvents } from "./security";
import { storeSystemdReport } from "./systemd";
import { storeWorkloadInventory } from "./workloads";
import {
  TelemetryQuota,
  agentTransportTtlMs,
  isTransportSessionExpired,
  msgIdAlreadySeen,
  ReplayGuard,
} from "./transport";

/** Per-connection metadata attached to authenticated agent WebSockets. */
export type SocketData = {
  agentId: string;
  sessionId: string;
  /** Transport session start (epoch ms); the max-TTL check compares against this. */
  connectedAtMs: number;
  /** Transport session absolute expiry (epoch ms) = connectedAtMs + max TTL. */
  expiresAtMs: number;
  /** Wire protocol version for this session (from agent record / hello; undefined for legacy). */
  protocolVersion?: number;
  /** Negotiated capabilities for this session (from the agent record, refreshed on hello). */
  capabilities?: AgentCapability[];
};

/** Re-exported so the HTTP upgrade path can size new transport sessions. */
export { agentTransportTtlMs };

/** Replay guard: monotonic per-session seq + replay counting (in-memory, bounded). */
const replayGuard = new ReplayGuard();
/** Per-agent telemetry resource accounting (rate/burst + config-hash work budgets). */
const telemetryQuota = new TelemetryQuota();
/** Identity of this Hub replica recorded on agent transport sessions. */
const hubInstance = `${hostname()}:${process.pid}`;

type PendingDiagnostic = {
  agentId: string;
  /** Incident to attach the sanitized output to as evidence; null for chat turns. */
  incidentId: string | null;
  tool: string;
  resolve: (result: { ok: boolean; content: string }) => void;
  timer: ReturnType<typeof setTimeout>;
};

const connections = new Map<string, ServerWebSocket<SocketData>>();
/** In-flight frame writes, keyed by agent id and frame type, so one agent cannot overlap the same write. */
const writingFrames = new Set<string>();
/**
 * Per-agent telemetry write chains: a backfill flush sends many frames back-to-back,
 * so telemetry writes are serialized per agent (in arrival order) instead of dropping
 * frames while one write is in flight. Bounded by the per-agent telemetry quota.
 */
const telemetryChains = new Map<string, Promise<void>>();
const pending = new Map<string, PendingDiagnostic>();

function frameKey(agentId: string, type: string): string {
  return `${agentId}\n${type}`;
}

/** Heartbeat sweep tuning: sockets with no inbound traffic for longer than WS_HEARTBEAT_STALE_MS are closed. */
export const WS_HEARTBEAT_INTERVAL_MS = 30_000;
export const WS_HEARTBEAT_STALE_MS = 90_000;

type SocketLiveness = { lastSeenMs: number; pingsSent: number };
const liveness = new Map<string, SocketLiveness>();
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/** Records inbound activity for an agent socket (any message or pong) and starts the sweep. */
export function touchSocket(agentId: string, now = Date.now()): void {
  const existing = liveness.get(agentId);
  if (existing) {
    existing.lastSeenMs = now;
    existing.pingsSent = 0;
  } else {
    liveness.set(agentId, { lastSeenMs: now, pingsSent: 0 });
  }
  ensureHeartbeat();
}

/** True when a socket has been silent past the heartbeat window (silent TCP drop). */
export function isSocketStale(lastSeenMs: number, now = Date.now(), staleMs = WS_HEARTBEAT_STALE_MS): boolean {
  return now - lastSeenMs > staleMs;
}

/**
 * Closes a socket (optionally forcing TCP teardown via `terminate()`), and
 * synchronously unregisters it via `socketClosed(ws)` so `connections` and
 * `liveness` never stay stale on silent drops or throw errors.
 */
function closeAndUnregisterSocket(
  ws: ServerWebSocket<SocketData>,
  code: number,
  reason: string,
  forceTerminate = false,
): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
  if (forceTerminate) {
    try {
      (ws as { terminate?: () => void }).terminate?.();
    } catch {
      // already terminated
    }
  }
  socketClosed(ws);
}

/**
 * One heartbeat sweep: pings sockets that have been idle for at least one interval and
 * forcefully tears down + unregisters sockets silent past the stale window, so `agentOnline()`
 * does not remain falsely online after a silent partition or close error.
 */
export function sweepStaleSockets(now = Date.now()): string[] {
  const closed: string[] = [];
  for (const [agentId, lv] of liveness) {
    const ws = connections.get(agentId);
    if (!ws) {
      liveness.delete(agentId);
      continue;
    }
    if (isSocketStale(lv.lastSeenMs, now)) {
      closeAndUnregisterSocket(ws, WS_CLOSE_LIVENESS_TIMEOUT, "heartbeat timeout", true);
      closed.push(agentId);
    } else if (now - lv.lastSeenMs > WS_HEARTBEAT_INTERVAL_MS) {
      lv.pingsSent++;
      try {
        ws.ping();
      } catch {
        // write failure surfaces as a close on the next read; nothing else to do
      }
    }
  }
  if (connections.size === 0) stopHeartbeat();
  return closed;
}

function ensureHeartbeat(): void {
  if (heartbeatTimer !== null || connections.size === 0) return;
  heartbeatTimer = setInterval(() => {
    sweepStaleSockets();
  }, WS_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/**
 * Effective collection time of a validated telemetry frame in epoch ms: `sampledAt` when
 * present (offline-queued backfill), otherwise the frame `timestamp`.
 */
export function telemetrySampledAtMs(m: AgentTelemetry, now = Date.now()): number {
  const timestampMs = parseAgentTimestamp(m.timestamp, now);
  if (timestampMs === null) return now; // unreachable after parseTelemetry validation
  if (m.sampledAt === undefined) return timestampMs;
  const sampledAtMs = parseAgentTimestamp(m.sampledAt, now, MAX_QUEUED_TELEMETRY_AGE_MS);
  return sampledAtMs ?? timestampMs;
}

/**
 * True when a sample is fresh enough to drive live threshold alerting. Backfilled queued
 * samples (old `sampledAt`) are persisted but must not open live incidents.
 */
export function isLiveSample(sampledAtMs: number, now = Date.now()): boolean {
  return now - sampledAtMs <= MAX_TELEMETRY_AGE_MS;
}

const secret = () => randomBytes(32).toString("base64url");

// Capability names come from a fixed allowlist, so a plain Postgres array literal is safe to bind.
const capsLiteral = (caps: readonly string[]) => `{${caps.join(",")}}`;

/** Consumes a single-use enrollment token and registers a new agent credential. */
export async function enrollAgent(
  token: string,
  hostname: string,
  version: string,
  protocolVersion = 1,
  capabilities: AgentCapability[] = [],
) {
  const hash = hashSecret(token);
  const agentSecret = secret();
  return await db.begin(async (tx) => {
    const claimed =
      await tx`UPDATE enrollment_tokens SET used_at=NOW() WHERE token_hash=${hash} AND used_at IS NULL AND expires_at>NOW() RETURNING id`;
    if (!claimed.length) return null;
    const rows =
      await tx`INSERT INTO agents(hostname,token_hash,version,protocol_version,capabilities)
        VALUES(${hostname.slice(0, 100)},${hashSecret(agentSecret)},${version.slice(0, 40)},${protocolVersion},${capsLiteral(capabilities)}::text[])
        RETURNING id`;
    await audit("agent.enrolled", rows[0].id, { hostname, protocolVersion, capabilities }, tx);
    return { agentId: rows[0].id as string, agentSecret };
  });
}

/**
 * Authenticates an agent request using `x-opspilot-agent-id` and a Bearer secret.
 * Revoked agents (`revoked_at IS NOT NULL`) are always rejected; the stored
 * SHA-256 hash is compared in constant time after the row lookup.
 */
export async function authenticateAgentSession(
  req: Request,
): Promise<{ agentId: string; protocolVersion: number | null; capabilities: AgentCapability[] } | null> {
  const id = req.headers.get("x-opspilot-agent-id") || "";
  const bearer = req.headers.get("authorization") || "";
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ||
    !bearer.startsWith("Bearer ")
  ) {
    return null;
  }

  const rows =
    await db<{ id: string; token_hash: string; revoked_at: Date | null; protocol_version: number | null; capabilities: AgentCapability[] }[]>`
      SELECT id,token_hash,revoked_at,protocol_version,capabilities FROM agents WHERE id=${id}`;
  const row = rows[0];
  if (!row || row.revoked_at !== null) {
    return null;
  }
  const expected = Buffer.from(row.token_hash, "utf8");
  const actual = Buffer.from(hashSecret(bearer.slice(7)), "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  return {
    agentId: row.id,
    protocolVersion: row.protocol_version,
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
  };
}

export async function authenticateAgent(req: Request): Promise<string | null> {
  const session = await authenticateAgentSession(req);
  return session?.agentId ?? null;
}

/** Immediately closes and unregisters the active WebSocket for an agent, if any. */
export function closeAgentSocket(agentId: string, code: number, reason: string): boolean {
  const socket = connections.get(agentId);
  if (!socket) return false;
  closeAndUnregisterSocket(socket, code, reason, false);
  return true;
}

/**
 * Revokes an agent credential: marks it revoked, closes any active WebSocket and
 * audits the action. Revoked agents fail all future HTTP/WS auth attempts.
 * Returns false when the agent does not exist or was already revoked.
 */
export async function revokeAgent(agentId: string): Promise<boolean> {
  const rows =
    await db<{ id: string }[]>`UPDATE agents SET revoked_at=NOW() WHERE id=${agentId} AND revoked_at IS NULL RETURNING id`;
  if (!rows.length) return false;
  closeAgentSocket(agentId, WS_CLOSE_AGENT_REVOKED, "Agent revoked");
  await audit("agent.revoked", agentId, { at: new Date().toISOString() });
  return true;
}

/**
 * Rotates an agent credential (immediate swap): issues a new secret, updates
 * token_hash, records last_rotated_at, disconnects stale WebSocket sessions and
 * audits the rotation. The revoked flag is deliberately NOT cleared — a revoked
 * agent stays revoked until explicitly re-enrolled. Returns the new secret
 * exactly once, or null when the agent does not exist.
 */
export async function rotateAgentCredential(agentId: string): Promise<{ agentSecret: string } | null> {
  const agentSecret = secret();
  const rows =
    await db<{ id: string }[]>`UPDATE agents SET token_hash=${hashSecret(agentSecret)},last_rotated_at=NOW() WHERE id=${agentId} RETURNING id`;
  if (!rows.length) return null;
  closeAgentSocket(agentId, WS_CLOSE_CREDENTIAL_ROTATED, "Credential rotated; reconnect with the new secret");
  await audit("agent.rotated", agentId, { at: new Date().toISOString() });
  return { agentSecret };
}

/** Issues a single-use agent enrollment token expiring in 10 minutes. */
export async function createEnrollmentToken() {
  const token = secret();
  await db`INSERT INTO enrollment_tokens(token_hash,expires_at) VALUES(${hashSecret(token)}, NOW()+INTERVAL '10 minutes')`;
  await audit("enrollment.created", null);
  return { token, expiresInSeconds: 600 };
}

/** Registers an active agent WebSocket. Liveness is the connection map, not agents.status. */
export function socketOpened(ws: ServerWebSocket<SocketData>) {
  const existing = connections.get(ws.data.agentId);
  connections.set(ws.data.agentId, ws);
  touchSocket(ws.data.agentId);
  replayGuard.open(ws.data.sessionId);
  // Record the transport session (migration 021) so the max-TTL policy and the
  // worker retention pass see every live socket across Hub replicas. Best-effort:
  // the in-memory TTL check below does not depend on this row.
  if (Number.isFinite(ws.data.expiresAtMs)) {
    void db`INSERT INTO agent_transport_sessions (session_id, agent_id, hub_instance, expires_at)
      VALUES (${ws.data.sessionId}, ${ws.data.agentId}, ${hubInstance}, ${new Date(ws.data.expiresAtMs).toISOString()})
      ON CONFLICT (session_id) DO NOTHING`
      .execute()
      .catch(console.error);
  }
  if (existing && existing !== ws) {
    try {
      existing.close(WS_CLOSE_SUPERSEDED, "Superseded by new session");
    } catch {
      // already closed
    }
  }
  void db<{ id: string }[]>`UPDATE agents SET last_seen_at=NOW() WHERE id=${ws.data.agentId} AND revoked_at IS NULL RETURNING id`
    .then((rows) => {
      if (rows.length === 0 && connections.get(ws.data.agentId) === ws) {
        closeAndUnregisterSocket(ws, WS_CLOSE_AGENT_REVOKED, "Agent revoked or deleted", true);
      }
    })
    .catch(console.error);
}

/** Unregisters a closing agent WebSocket if it is still the active session. */
export function socketClosed(ws: ServerWebSocket<SocketData>) {
  if (connections.get(ws.data.agentId) === ws) {
    connections.delete(ws.data.agentId);
    liveness.delete(ws.data.agentId);
    if (connections.size === 0) stopHeartbeat();
  }
  replayGuard.close(ws.data.sessionId);
  telemetryQuota.closeSession(ws.data.sessionId);
  void db`UPDATE agent_transport_sessions SET closed_at=NOW() WHERE session_id=${ws.data.sessionId} AND closed_at IS NULL`
    .execute()
    .catch(console.error);
}

/**
 * Records WebSocket control-frame activity (`ping`/`pong` callbacks) as socket liveness,
 * so agents whose telemetry interval exceeds the stale window are not swept while their
 * connection is still exchanging heartbeats. Only the currently registered socket counts:
 * heartbeats arriving on a superseded or stale connection are ignored.
 */
export function socketHeartbeat(ws: ServerWebSocket<SocketData>): void {
  if (connections.get(ws.data.agentId) === ws) touchSocket(ws.data.agentId);
}

/** Processes bounded telemetry, systemd status, workload inventory, host signals, and diagnostic results from an agent WebSocket. */
export async function socketMessage(
  ws: ServerWebSocket<SocketData>,
  message: string | Buffer,
) {
  const bytes = typeof message === "string" ? Buffer.byteLength(message) : message.length;
  if (bytes > MAX_WS_MESSAGE_BYTES) {
    ws.close(1009, "Message too large");
    return;
  }

  let msg: unknown;
  try {
    msg = JSON.parse(typeof message === "string" ? message : message.toString());
  } catch {
    return;
  }

  const agentId = ws.data.agentId;

  // Envelope-level replay fields (seq/msgId) are stripped before the strict typed parsers.
  const envelope = parseFrameEnvelope(msg);
  if (!envelope) return;
  const frame = envelope.payload;

  // Refuse agents speaking a newer wire protocol instead of silently misreading them.
  if (frame.type === "hello") {
    const advertised = "protocolVersion" in frame ? frame.protocolVersion : undefined;
    if (typeof advertised === "number" && Number.isSafeInteger(advertised) && advertised > PROTOCOL_VERSION) {
      ws.close(4000, "Unsupported protocol version");
      return;
    }
  }

  if (connections.get(agentId) !== ws) return;
  touchSocket(agentId);

  // Transport max-TTL: a socket older than the session TTL is closed (4006); the agent
  // reconnects and re-authenticates on the HTTP upgrade. Valid reconnects are unaffected
  // because every new socket gets a fresh TTL.
  if (Number.isFinite(ws.data.connectedAtMs) && isTransportSessionExpired(ws.data.connectedAtMs, Date.now(), ws.data.expiresAtMs - ws.data.connectedAtMs)) {
    closeAndUnregisterSocket(ws, WS_CLOSE_SESSION_TTL_EXCEEDED, "Transport session TTL exceeded; reconnect and re-authenticate", true);
    return;
  }

  // Protocol v3+ sessions (including hello itself) must carry both seq and msgId;
  // legacy v1/v2 sessions omit them and remain accepted.
  const helloVersion =
    frame.type === "hello" &&
    "protocolVersion" in frame &&
    typeof frame.protocolVersion === "number" &&
    Number.isSafeInteger(frame.protocolVersion)
      ? frame.protocolVersion
      : undefined;
  const effectiveProtocolVersion = Math.max(ws.data.protocolVersion ?? 0, helloVersion ?? 0);
  if (requiresReplayEnvelope(effectiveProtocolVersion) && !hasReplayEnvelope(envelope)) {
    return rejectReplayFrame(ws, "replay");
  }

  // Replay protection: monotonic per-session seq plus cross-replica msgId dedupe.
  if (envelope.seq !== null && !replayGuard.checkSeq(ws.data.sessionId, envelope.seq)) {
    return rejectReplayFrame(ws, "replay");
  }
  if (envelope.msgId !== null && (await msgIdAlreadySeen(db, agentId, envelope.msgId))) {
    return rejectReplayFrame(ws, "replay");
  }

  if (frame.type === "hello") {
    const hello = parseAgentHello(frame);
    if (!hello || connections.get(agentId) !== ws) return;
    ws.data.protocolVersion = Math.max(ws.data.protocolVersion ?? 0, hello.protocolVersion);
    const negotiated = negotiateCapabilities(hello.capabilities);
    ws.data.capabilities = negotiated;
    await db`UPDATE agents SET version=${hello.agentVersion},protocol_version=${hello.protocolVersion},capabilities=${capsLiteral(negotiated)}::text[],last_seen_at=NOW() WHERE id=${agentId}`;
    const ack: HelloAck = { type: "hello_ack", protocolVersion: PROTOCOL_VERSION, capabilities: negotiated };
    ws.send(JSON.stringify(ack));
  } else if (frame.type === "systemd_status") {
    const key = frameKey(agentId, "systemd_status");
    if (bytes > MAX_SYSTEMD_REPORT_BYTES || connections.get(agentId) !== ws || writingFrames.has(key)) return;
    const report = parseSystemdReport(frame);
    if (!report) return;
    writingFrames.add(key);
    try {
      await storeSystemdReport(agentId, ws.data.sessionId, report);
    } finally {
      writingFrames.delete(key);
    }
  } else if (frame.type === "workload_inventory") {
    const key = frameKey(agentId, "workload_inventory");
    if (bytes > MAX_WORKLOAD_INVENTORY_BYTES || connections.get(agentId) !== ws || writingFrames.has(key)) return;
    const report = parseWorkloadInventory(frame);
    if (!report) return;
    writingFrames.add(key);
    try {
      await storeWorkloadInventory(agentId, ws.data.sessionId, report);
    } finally {
      writingFrames.delete(key);
    }
  } else if (frame.type === "host_signals") {
    const key = frameKey(agentId, "host_signals");
    if (bytes > MAX_HOST_SIGNALS_BYTES || connections.get(agentId) !== ws || writingFrames.has(key)) return;
    const report = parseHostSignals(frame);
    if (!report) return;
    writingFrames.add(key);
    try {
      await storeHostSignals(agentId, ws.data.sessionId, report);
    } finally {
      writingFrames.delete(key);
    }
  } else if (frame.type === "config_snapshot") {
    const key = frameKey(agentId, "config_snapshot");
    if (bytes > MAX_CONFIG_SNAPSHOT_BYTES || connections.get(agentId) !== ws || writingFrames.has(key)) return;
    const parsed = parseConfigSnapshot(frame);
    if (!parsed) return;
    writingFrames.add(key);
    try {
      const options: ConfigTransitionOptions = parsed.status === "redacted_snapshot"
        ? { frameStatus: "redacted_snapshot", truncated: parsed.truncated, redactionCount: parsed.redactionCount }
        : { frameStatus: "hash_only", unavailableReason: parsed.unavailableReason };
      const content = parsed.status === "redacted_snapshot" ? parsed.contentRedacted : null;
      await recordConfigTransition(agentId, parsed.filePath, parsed.checksumSha256, content, options);
    } finally {
      writingFrames.delete(key);
    }
  } else if (frame.type === "security_events") {
    // Opt-in ack-gated capability: frames from agents that never negotiated
    // `security_events` are ignored (same opt-in model as config_diffs).
    const key = frameKey(agentId, "security_events");
    if (bytes > MAX_SECURITY_EVENTS_BYTES || connections.get(agentId) !== ws || writingFrames.has(key)) return;
    if (!ws.data.capabilities?.includes("security_events")) return;
    const parsed = parseSecurityEventsFrame(frame);
    if (!parsed) return;
    writingFrames.add(key);
    try {
      await recordAgentSecurityEvents(agentId, parsed.events);
    } finally {
      writingFrames.delete(key);
    }
  } else if (frame.type === "telemetry") {
    // Strict contract validation: finite bounded metrics, sane timestamp, bounded config
    // hashes, and an optional bounded sampledAt for offline-queued backfill samples.
    const m = parseTelemetry(frame);
    if (!m || connections.get(agentId) !== ws) return;

    // Per-agent resource accounting: a noisy agent gets bounded rejection frames and,
    // past the flood tolerance, a 4007 close — instead of exhausting Hub CPU/memory or
    // PostgreSQL write throughput.
    const quota = telemetryQuota.check(agentId, Object.keys(m.configHashes).length, ws.data.sessionId);
    if (!quota.allowed) {
      if (quota.shouldClose) {
        closeAndUnregisterSocket(ws, WS_CLOSE_TELEMETRY_FLOOD, "Telemetry quota exceeded", true);
        return;
      }
      try {
        ws.send(JSON.stringify(frameRejected(quota.reason, quota.rejected, quota.retryAfterSeconds)));
      } catch {
        // socket already gone
      }
      return;
    }
    // One serialized write chain per agent bounds concurrent DB work without dropping
    // frames: a reconnect backfill flush is processed in arrival order.
    const key = frameKey(agentId, "telemetry");
    const prev = telemetryChains.get(key) ?? Promise.resolve();
    const run = prev.then(() => processTelemetry(agentId, m));
    const chain = run.catch(() => {});
    telemetryChains.set(key, chain);
    void chain.finally(() => {
      if (telemetryChains.get(key) === chain) telemetryChains.delete(key);
    });
    await run;
  } else if (frame.type === "diagnostic_result") {
    // Strict frame validation first: exact shape, Hub-minted UUID requestId,
    // allowlisted tool, bounded content. Unrequested or mismatched requestId/tool
    // pairs are dropped because `pending` only holds what this Hub asked for.
    const r = parseDiagnosticResult(frame);
    if (!r) return;
    const p = pending.get(r.requestId);
    if (!p || p.agentId !== agentId || p.tool !== r.tool) {
      return;
    }

    clearTimeout(p.timer);
    pending.delete(r.requestId);
    // A compromised agent may emit ANSI escapes, control characters, NUL bytes,
    // prompt-injection directives or credentials in tool output: sanitize and
    // minimize deterministically per tool before anything is stored or sent to an
    // LLM. Stats (non-secret counters only) travel with the evidence row.
    const { text, summary } = minimizeDiagnosticOutput(r.content, r.tool);
    // Incident investigations persist the sanitized output as evidence; chat turns
    // (incidentId null) only hand the sanitized text back to the caller, which
    // frames it as untrusted input before it reaches the LLM.
    if (p.incidentId) {
      await addEvidence(
        p.incidentId,
        `tool:${r.tool}`,
        `success=${Boolean(r.ok)}; output=${text}`,
        db,
        { sanitization: summary },
      );
    }
    p.resolve({ ok: Boolean(r.ok), content: text });
  }
}

/** Persists one validated telemetry frame and runs live threshold/drift evaluation. */
async function processTelemetry(agentId: string, m: AgentTelemetry): Promise<void> {
  // Persist at the original collection time (sampledAt ?? timestamp) so draining a
  // reconnect backlog charts at real sample times instead of clustering at NOW().
  const sampledAtMs = telemetrySampledAtMs(m);
  const sampledAt = new Date(sampledAtMs).toISOString();
  await db`INSERT INTO metric_samples(agent_id,sampled_at,cpu_percent,memory_percent,disk_percent,network_rx_bytes,network_tx_bytes,uptime_seconds) VALUES(${agentId},${sampledAt},${m.cpuPercent},${m.memoryPercent},${m.diskPercent},${m.networkRxBytes},${m.networkTxBytes},${m.uptimeSeconds})`;
  await db`UPDATE agents SET last_seen_at=NOW() WHERE id=${agentId}`;
  // Only fresh samples drive live threshold incidents; hours of queued backfill drained
  // on reconnect must not trigger a false alert storm. Config-hash drift still applies.
  if (isLiveSample(sampledAtMs)) {
    await checkThresholds(agentId, m);
  }
  for (const [path, checksum] of Object.entries(m.configHashes).slice(0, 20)) {
    await recordConfigTransition(agentId, path, checksum, null);
  }
}

/**
 * Handles a replayed frame: counts it, sends one bounded `frame_rejected` control frame,
 * and closes the socket with 4005 once the session exceeds the replay tolerance.
 */
function rejectReplayFrame(ws: ServerWebSocket<SocketData>, reason: "replay"): void {
  const replays = replayGuard.noteReplay(ws.data.sessionId);
  if (replayGuard.shouldClose(ws.data.sessionId)) {
    closeAndUnregisterSocket(ws, WS_CLOSE_REPLAY_DETECTED, "Replayed frame detected", true);
    return;
  }
  try {
    ws.send(JSON.stringify(frameRejected(reason, replays)));
  } catch {
    // socket already gone
  }
}

/** Returns true if an agent currently holds an active WebSocket connection on this hub. */
export function agentOnline(id: string): boolean {
  return connections.has(id);
}

/** Live sockets on this hub. This map is liveness; `agents.status` is not written or read. */
export function connectedAgentCount(): number {
  return connections.size;
}

/** Enrollment-token, revoke, and rotate. Called only behind the admin auth and CSRF guards. */
export async function agentAdminRoutes(req: Request, path: string, method: string): Promise<Response | null> {
  if (path === "/api/agents/enrollment-token" && method === "POST") {
    return j(await createEnrollmentToken(), 201);
  }
  const agentAction = path.match(/^\/api\/agents\/([^/]+)\/(revoke|rotate)$/);
  if (!(agentAction && method === "POST")) return null;
  const agentId = agentAction[1];
  if (!urlUUID(agentId)) return invalid("Invalid agent id");
  if (agentAction[2] === "revoke") {
    const revoked = await revokeAgent(agentId);
    if (!revoked) return invalid("Agent not found or already revoked", 404);
    return j({ ok: true, agentId, revoked: true });
  }
  const rotated = await rotateAgentCredential(agentId);
  if (!rotated) return invalid("Agent not found", 404);
  return j({ ok: true, agentId, agentSecret: rotated.agentSecret });
}

/** Returns the opaque current connection identity for the systemd read model. */
export function agentSession(id: string): string | undefined {
  return connections.get(id)?.data.sessionId;
}

/** Sends a bounded diagnostic request to a connected agent with a 6-second timeout. */
export async function requestDiagnostics(
  agentId: string,
  incidentId: string,
  tool: DiagnosticTool,
  service?: string,
): Promise<boolean> {
  const result = await requestDiagnosticContent(agentId, incidentId, tool, service);
  return result.ok;
}

/**
 * Sends a bounded diagnostic request to a connected agent and resolves with the
 * sanitized, minimized output text (6-second timeout, agent offline -> `{ok:false}`).
 * With a non-null `incidentId` the output is also stored as evidence; with null
 * (assistant chat turns) it is only returned to the caller. This is the dispatcher
 * the Hub chat orchestrator wires as its live `runAgentDiagnostic`.
 */
export async function requestDiagnosticContent(
  agentId: string,
  incidentId: string | null,
  tool: DiagnosticTool,
  service?: string,
): Promise<{ ok: boolean; content: string }> {
  const socket = connections.get(agentId);
  if (!socket) {
    return { ok: false, content: "" };
  }

  const requestId = crypto.randomUUID();
  return new Promise<{ ok: boolean; content: string }>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      resolve({ ok: false, content: "" });
    }, 6000);
    pending.set(requestId, { agentId, incidentId, tool, resolve, timer });
    try {
      socket.send(
        JSON.stringify({
          type: "diagnostic_request",
          requestId,
          tool,
          ...(service ? { service } : {}),
        }),
      );
    } catch {
      clearTimeout(timer);
      pending.delete(requestId);
      resolve({ ok: false, content: "" });
    }
  });
}
