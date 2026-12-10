import type { SQL } from "bun";
import {
  AGENT_REPLAY_TTL_SECONDS,
  DEFAULT_AGENT_TRANSPORT_TTL_SECONDS,
  MAX_REPLAYED_FRAMES_PER_SESSION,
  TELEMETRY_MAX_CONFIG_HASHES_PER_WINDOW,
  TELEMETRY_MAX_FRAMES_PER_WINDOW,
  TELEMETRY_MAX_REJECTED_BEFORE_CLOSE,
  TELEMETRY_QUOTA_MAX_AGENTS,
  TELEMETRY_QUOTA_WINDOW_MS,
} from "@opspilot/contracts";

/**
 * Agent transport hardening (migration 021): replay protection, transport session
 * max-TTL and per-agent telemetry resource accounting. The stateful guards here are
 * deliberately pure/in-memory per Hub replica and bounded; cross-replica state
 * (consumed msgIds) lives in PostgreSQL.
 */

const envInt = (env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number => {
  const value = Number(env[name]);
  return Number.isFinite(value) && value >= min && value <= max ? Math.floor(value) : fallback;
};

/**
 * Effective maximum agent transport session TTL. Sockets older than this are closed
 * with `WS_CLOSE_SESSION_TTL_EXCEEDED` and the agent must reconnect (re-authenticating
 * on the HTTP upgrade), so a stolen or hijacked socket cannot live forever.
 */
export function agentTransportTtlMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return envInt(env, "AGENT_SESSION_MAX_TTL_SECONDS", DEFAULT_AGENT_TRANSPORT_TTL_SECONDS, 1, 30 * 86_400) * 1000;
}

/** True when a transport session started at `connectedAtMs` outlived its max TTL. */
export function isTransportSessionExpired(connectedAtMs: number, now: number, ttlMs = agentTransportTtlMs()): boolean {
  return now - connectedAtMs > ttlMs;
}

type SessionReplayState = { lastSeq: number; replays: number };

/**
 * Per-transport-session replay guard. Tracks the last accepted monotonic `seq` and
 * counts replayed frames; the map is keyed by session id and pruned on close, and is
 * hard-capped so it can never grow without bound.
 */
export class ReplayGuard {
  private readonly sessions = new Map<string, SessionReplayState>();
  private readonly maxReplays: number;

  constructor(maxReplays: number = MAX_REPLAYED_FRAMES_PER_SESSION) {
    this.maxReplays = Math.max(1, maxReplays);
  }

  /** Registers a new transport session (called on socket open). */
  open(sessionId: string): void {
    if (this.sessions.size >= 100_000) this.pruneSessions();
    this.sessions.set(sessionId, { lastSeq: 0, replays: 0 });
  }

  /**
   * Checks a frame `seq` against the session's monotonic counter. Returns true when
   * the seq is strictly newer (accepted, counter advanced); false when it is a replay
   * or regression (counter untouched). Frames without a seq (null) always pass.
   */
  checkSeq(sessionId: string, seq: number | null): boolean {
    if (seq === null) return true;
    const state = this.sessions.get(sessionId);
    if (!state) return false; // unknown/closed session: treat as replay
    if (seq <= state.lastSeq) return false;
    state.lastSeq = seq;
    return true;
  }

  /**
   * Records a replayed frame and returns the session's replay count. When the count
   * reaches the tolerance the caller should close the socket with 4005.
   */
  noteReplay(sessionId: string): number {
    const state = this.sessions.get(sessionId);
    if (!state) return this.maxReplays; // unknown session: maximum suspicion
    state.replays += 1;
    return state.replays;
  }

  /** True when the session has exceeded the replay tolerance. */
  shouldClose(sessionId: string): boolean {
    const state = this.sessions.get(sessionId);
    return !state || state.replays >= this.maxReplays;
  }

  /** Replay count for a session (test/observability hook). */
  replayCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.replays ?? 0;
  }

  /** Number of tracked sessions (test/observability hook). */
  get size(): number {
    return this.sessions.size;
  }

  /** Drops a closed session. */
  close(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Hard cap: drops the oldest sessions when the map exceeds the bound. */
  private pruneSessions(): void {
    const max = 100_000;
    if (this.sessions.size < max) return;
    const oldest = [...this.sessions.keys()];
    for (let i = 0; i < oldest.length - max + 1; i++) this.sessions.delete(oldest[i]);
  }
}

/**
 * Cross-replica msgId dedupe (migration 021 `agent_replay_seen`): the insert succeeds
 * only the first time a (agent, msgId) pair arrives within its TTL, on any Hub
 * replica. Returns true when the msgId was already consumed (a replay).
 */
export async function msgIdAlreadySeen(
  db: SQL,
  agentId: string,
  msgId: string,
  ttlSeconds: number = AGENT_REPLAY_TTL_SECONDS,
  now = Date.now(),
): Promise<boolean> {
  const rows = await db<{ msg_id: string }[]>`
    INSERT INTO agent_replay_seen (agent_id, msg_id, seen_at, expires_at)
    VALUES (${agentId}, ${msgId}, ${new Date(now).toISOString()}, ${new Date(now + ttlSeconds * 1000).toISOString()})
    ON CONFLICT (agent_id, msg_id) DO NOTHING
    RETURNING msg_id`;
  return rows.length === 0;
}

type AgentQuotaState = {
  frameTimes: number[];
  hashTimes: number[];
};

export type TelemetryQuotaVerdict =
  | { allowed: true; rejected: number }
  | { allowed: false; reason: "rate_limited" | "work_quota"; retryAfterSeconds: number; rejected: number; shouldClose: boolean };

/**
 * Bounded per-agent telemetry resource accounting: a sliding window of frame
 * timestamps (rate/burst budget) and config-hash entries (DB write work budget)
 * keyed by `agentId`, plus a per-session consecutive-rejection counter that
 * escalates to a socket close (4007) when a session keeps flooding. Tracking
 * rejections per session ensures a `4007` reconnect gets fresh flood tolerance
 * (and `frame_rejected` + `retryAfterSeconds`) instead of immediately closing
 * again while the per-agent rate window remains enforced.
 */
export class TelemetryQuota {
  private readonly agents = new Map<string, AgentQuotaState>();
  private readonly sessionRejected = new Map<string, number>();
  private readonly windowMs: number;
  private readonly maxFrames: number;
  private readonly maxHashes: number;
  private readonly maxRejected: number;
  private readonly maxAgents: number;
  private readonly now: () => number;

  constructor(options: {
    windowMs?: number;
    maxFrames?: number;
    maxHashes?: number;
    maxRejectedBeforeClose?: number;
    maxAgents?: number;
    now?: () => number;
  } = {}) {
    this.windowMs = options.windowMs ?? TELEMETRY_QUOTA_WINDOW_MS;
    this.maxFrames = options.maxFrames ?? TELEMETRY_MAX_FRAMES_PER_WINDOW;
    this.maxHashes = options.maxHashes ?? TELEMETRY_MAX_CONFIG_HASHES_PER_WINDOW;
    this.maxRejected = options.maxRejectedBeforeClose ?? TELEMETRY_MAX_REJECTED_BEFORE_CLOSE;
    this.maxAgents = options.maxAgents ?? TELEMETRY_QUOTA_MAX_AGENTS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Accounts one telemetry frame carrying `configHashCount` hash entries for `agentId`
   * on transport `sessionId` (defaults to `agentId`). Allowed frames consume per-agent
   * budget and reset the session's rejection streak; rejected frames increment the
   * session counter and report `shouldClose` once the flood tolerance is spent.
   */
  check(agentId: string, configHashCount: number, sessionId: string = agentId): TelemetryQuotaVerdict {
    const now = this.now();
    const windowStart = now - this.windowMs;
    let state = this.agents.get(agentId);
    if (!state) {
      if (this.agents.size >= this.maxAgents) this.pruneAgents(now);
      state = { frameTimes: [], hashTimes: [] };
      this.agents.set(agentId, state);
    }
    state.frameTimes = state.frameTimes.filter((t) => t > windowStart);
    state.hashTimes = state.hashTimes.filter((t) => t > windowStart);

    if (state.frameTimes.length >= this.maxFrames) {
      return this.reject(sessionId, "rate_limited", state.frameTimes[0] + this.windowMs - now);
    }
    if (state.hashTimes.length + configHashCount > this.maxHashes) {
      return this.reject(sessionId, "work_quota", state.hashTimes[0] ? state.hashTimes[0] + this.windowMs - now : this.windowMs);
    }
    state.frameTimes.push(now);
    for (let i = 0; i < configHashCount; i++) state.hashTimes.push(now);
    this.sessionRejected.delete(sessionId);
    return { allowed: true, rejected: 0 };
  }

  private reject(sessionId: string, reason: "rate_limited" | "work_quota", waitMs: number): TelemetryQuotaVerdict {
    if (!this.sessionRejected.has(sessionId) && this.sessionRejected.size >= 100_000) {
      this.pruneSessions();
    }
    const rejected = (this.sessionRejected.get(sessionId) ?? 0) + 1;
    this.sessionRejected.set(sessionId, rejected);
    return {
      allowed: false,
      reason,
      retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
      rejected,
      shouldClose: rejected >= this.maxRejected,
    };
  }

  /** Drops per-session rejection state when a WebSocket transport session closes. */
  closeSession(sessionId: string): void {
    this.sessionRejected.delete(sessionId);
  }

  /** Number of tracked agents (test/observability hook). */
  get size(): number {
    return this.agents.size;
  }

  /** Consecutive rejections for one session (or agent when no sessionId was passed). */
  rejectedCount(sessionId: string): number {
    return this.sessionRejected.get(sessionId) ?? 0;
  }

  /** Hard cap: evicts agents with no in-window activity, oldest first. */
  private pruneAgents(now: number): void {
    const windowStart = now - this.windowMs;
    for (const [id, state] of this.agents) {
      state.frameTimes = state.frameTimes.filter((t) => t > windowStart);
      state.hashTimes = state.hashTimes.filter((t) => t > windowStart);
      if (state.frameTimes.length === 0 && state.hashTimes.length === 0) {
        this.agents.delete(id);
      }
    }
    while (this.agents.size >= this.maxAgents) {
      const oldest = this.agents.keys().next();
      if (oldest.done) break;
      this.agents.delete(oldest.value);
    }
  }

  /** Hard cap: drops oldest session rejection counters when the map hits its bound. */
  private pruneSessions(): void {
    const max = 100_000;
    while (this.sessionRejected.size >= max) {
      const oldest = this.sessionRejected.keys().next();
      if (oldest.done) break;
      this.sessionRejected.delete(oldest.value);
    }
  }
}
