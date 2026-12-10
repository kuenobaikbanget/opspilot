import { isIP } from "node:net";
import type { SQL } from "bun";

/**
 * Rate limiting for sensitive hub endpoints.
 *
 * Two interchangeable stores implement the same {@link RateLimitStore} interface:
 *  - {@link MemoryRateLimitStore}: per-process sliding window (unit tests, dev,
 *    `RATE_LIMIT_STORE=memory`). Intentionally small; a brute-force backstop.
 *  - {@link PostgresRateLimitStore}: shared fixed-window counters in PostgreSQL
 *    (migration 021), so multiple Hub replicas enforce ONE shared quota for
 *    login / enroll / admin-write. PostgreSQL remains the source of truth for
 *    sessions and agent credentials; the worker prunes expired window rows.
 */

export type RateLimitBucket = {
  windowMs: number;
  max: number;
};

export type RateLimitResult = {
  allowed: boolean;
  /** Seconds until the oldest hit in the window expires; 0 when allowed. */
  retryAfterSeconds: number;
  remaining: number;
};

/** Store interface: `hit` records one hit for `key` inside `bucket` and reports the verdict. */
export interface RateLimitStore {
  hit(key: string, bucket: RateLimitBucket): Promise<RateLimitResult>;
}

/** Longest bucket key persisted or kept in memory; keys are derived from scope + client IP. */
export const RATE_LIMIT_KEY_MAX = 200;

type Hit = { at: number };

export class RateLimiter {
  private readonly hits = new Map<string, Hit[]>();
  private readonly bucket: RateLimitBucket;
  /** Optional clock injection for tests. */
  private readonly now: () => number;

  constructor(bucket: RateLimitBucket, now: () => number = Date.now) {
    if (!Number.isFinite(bucket.windowMs) || bucket.windowMs <= 0) {
      throw new Error("windowMs must be a positive number");
    }
    if (!Number.isInteger(bucket.max) || bucket.max < 1) {
      throw new Error("max must be a positive integer");
    }
    this.bucket = bucket;
    this.now = now;
  }

  /** Records a hit for `key` and reports whether it is within the budget. */
  hit(key: string): RateLimitResult {
    const now = this.now();
    const windowStart = now - this.bucket.windowMs;
    const existing = (this.hits.get(key) ?? []).filter((h) => h.at > windowStart);
    if (existing.length >= this.bucket.max) {
      const oldest = existing[0].at;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.bucket.windowMs - now) / 1000));
      this.hits.set(key, existing);
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }
    existing.push({ at: now });
    this.hits.set(key, existing);
    this.prune(now);
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: this.bucket.max - existing.length,
    };
  }

  /** Drops fully-expired keys so the map cannot grow without bound. */
  private prune(now: number): void {
    if (this.hits.size < 10_000) return;
    const windowStart = now - this.bucket.windowMs;
    for (const [key, hits] of this.hits) {
      const fresh = hits.filter((h) => h.at > windowStart);
      if (fresh.length) this.hits.set(key, fresh);
      else this.hits.delete(key);
    }
  }
}

const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min && value <= max ? Math.floor(value) : fallback;
};

/** Per-IP buckets for the sensitive endpoints. Tunable via environment, bounded. */
export const loginBucket = (): RateLimitBucket => ({
  windowMs: envInt("RATE_LIMIT_LOGIN_WINDOW_MS", 5 * 60_000, 1_000, 3_600_000),
  max: envInt("RATE_LIMIT_LOGIN_MAX", 5, 1, 1_000),
});

export const enrollBucket = (): RateLimitBucket => ({
  windowMs: envInt("RATE_LIMIT_ENROLL_WINDOW_MS", 10 * 60_000, 1_000, 3_600_000),
  max: envInt("RATE_LIMIT_ENROLL_MAX", 10, 1, 1_000),
});

export const adminWriteBucket = (): RateLimitBucket => ({
  windowMs: envInt("RATE_LIMIT_ADMIN_WINDOW_MS", 60_000, 1_000, 3_600_000),
  max: envInt("RATE_LIMIT_ADMIN_MAX", 600, 1, 100_000),
});

/** Tighter bucket for synthetic webhook test sends (bounded outbound egress per client). */
export const notificationTestBucket = (): RateLimitBucket => ({
  windowMs: envInt("RATE_LIMIT_NOTIFICATION_TEST_WINDOW_MS", 60_000, 1_000, 3_600_000),
  max: envInt("RATE_LIMIT_NOTIFICATION_TEST_MAX", 10, 1, 1_000),
});

/**
 * In-memory store: one {@link RateLimiter} per distinct bucket, so unit tests without
 * a database exercise the exact sliding-window semantics. Per-process by design.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly limiters = new Map<string, RateLimiter>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async hit(key: string, bucket: RateLimitBucket): Promise<RateLimitResult> {
    const id = `${bucket.windowMs}:${bucket.max}`;
    let limiter = this.limiters.get(id);
    if (!limiter) {
      limiter = new RateLimiter(bucket, this.now);
      this.limiters.set(id, limiter);
    }
    return limiter.hit(key.slice(0, RATE_LIMIT_KEY_MAX));
  }
}

/**
 * Shared PostgreSQL-backed store (migration 021 `rate_limit_windows`). Each hit is one
 * atomic upsert on the aligned fixed window; the sliding-window estimate is the current
 * window's hits plus the previous window's hits weighted by the remaining overlap, which
 * is the standard fixed-window approximation of a sliding window. All Hub replicas that
 * share the database enforce the same quota.
 */
export class PostgresRateLimitStore implements RateLimitStore {
  constructor(
    private readonly db: SQL,
    private readonly now: () => number = Date.now,
  ) {}

  async hit(key: string, bucket: RateLimitBucket): Promise<RateLimitResult> {
    const now = this.now();
    const windowMs = bucket.windowMs;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const windowEnd = windowStart + windowMs;
    const bucketKey = key.slice(0, RATE_LIMIT_KEY_MAX);
    // Fraction of the previous window still inside the sliding window.
    const overlap = Math.min(1, Math.max(0, (windowEnd - now) / windowMs));
    const curStartIso = new Date(windowStart).toISOString();
    const prevStartIso = new Date(windowStart - windowMs).toISOString();
    // Conditional atomic upsert: increment `hits` only when the resulting sliding-window
    // estimate remains within `bucket.max`, so rejected 429 requests never inflate `hits`
    // into the next window and concurrent callers serialize on the window row lock.
    const rows = await this.db<{ cur: number | null; prev: number }[]>`
      WITH prev AS (
        SELECT COALESCE((
          SELECT hits FROM rate_limit_windows
          WHERE bucket_key = ${bucketKey} AND window_start = ${prevStartIso}
        ), 0) AS hits
      ), upserted AS (
        INSERT INTO rate_limit_windows (bucket_key, window_start, hits)
        SELECT ${bucketKey}, ${curStartIso}, 1
        FROM prev
        WHERE 1 + prev.hits * ${overlap}::double precision <= ${bucket.max}::double precision
        ON CONFLICT (bucket_key, window_start) DO UPDATE
          SET hits = rate_limit_windows.hits + 1
          WHERE (rate_limit_windows.hits + 1) + (SELECT hits FROM prev) * ${overlap}::double precision <= ${bucket.max}::double precision
        RETURNING hits
      )
      SELECT (SELECT hits FROM upserted) AS cur, (SELECT hits FROM prev) AS prev`;
    const curRaw = rows[0]?.cur;
    const cur = curRaw === null || curRaw === undefined ? null : Number(curRaw);
    const prev = Number(rows[0]?.prev ?? 0);
    if (cur === null) {
      // Capacity frees when the current fixed window rolls over (bounded by windowMs).
      const retryAfterSeconds = Math.max(1, Math.ceil((windowEnd - now) / 1000));
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }
    const effective = cur + prev * overlap;
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, Math.floor(bucket.max - effective)),
    };
  }

  /** Bounded cleanup of expired window rows; also run by the worker's retention pass. */
  async pruneExpired(olderThanMs: number, limit = 10_000): Promise<number> {
    const [row] = await this.db<{ n: number }[]>`
      WITH deleted AS (
        DELETE FROM rate_limit_windows
        WHERE ctid IN (
          SELECT ctid FROM rate_limit_windows
          WHERE window_start < NOW() - ${olderThanMs} * INTERVAL '1 millisecond'
          LIMIT ${limit}
        )
        RETURNING 1
      ) SELECT COUNT(*)::int AS n FROM deleted`;
    return row?.n ?? 0;
  }
}

/**
 * Production store selection: PostgreSQL (shared across Hub replicas) by default;
 * `RATE_LIMIT_STORE=memory` forces the per-process store (tests/dev escape hatch).
 */
export function sharedRateLimitStore(db: SQL): RateLimitStore {
  const mode = (process.env.RATE_LIMIT_STORE ?? "postgres").trim().toLowerCase();
  return mode === "memory" ? new MemoryRateLimitStore() : new PostgresRateLimitStore(db);
}

/** Tighter per-process limiter kept for direct callers/unit tests. */
export const notificationTestLimiter = () => new RateLimiter(notificationTestBucket());

type IpMatcher = (ip: string) => boolean;

function normalizeIp(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    const mapped = trimmed.slice(7);
    if (isIP(mapped) === 4) return mapped;
  }
  return trimmed;
}

function ipv4ToUint32(ip: string): number {
  return ip.split(".").reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}

function ipv6ToBigInt(ip: string): bigint | null {
  let addr = ip;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.includes(".")) {
    const v4 = addr.slice(lastColon + 1);
    if (isIP(v4) !== 4) return null;
    const n = ipv4ToUint32(v4);
    addr = `${addr.slice(0, lastColon + 1)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    const n = Number.parseInt(g, 16);
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) return null;
    value = (value << 16n) | BigInt(n);
  }
  return value;
}

function compileTrustedProxyEntry(entry: string): IpMatcher | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    const target = normalizeIp(trimmed);
    const kind = isIP(target);
    if (kind === 0) return null;
    if (kind === 4) return (ip) => isIP(ip) === 4 && ip === target;
    const targetVal = ipv6ToBigInt(target);
    if (targetVal === null) return null;
    return (ip) => isIP(ip) === 6 && ipv6ToBigInt(ip) === targetVal;
  }

  const base = normalizeIp(trimmed.slice(0, slash));
  const prefixRaw = trimmed.slice(slash + 1);
  if (!/^\d+$/.test(prefixRaw)) return null;
  const prefix = Number(prefixRaw);
  const kind = isIP(base);
  if (kind === 4 && Number.isInteger(prefix) && prefix >= 1 && prefix <= 32) {
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    const net = (ipv4ToUint32(base) & mask) >>> 0;
    return (ip) => isIP(ip) === 4 && ((ipv4ToUint32(ip) & mask) >>> 0) === net;
  }
  if (kind === 6 && Number.isInteger(prefix) && prefix >= 1 && prefix <= 128) {
    const baseVal = ipv6ToBigInt(base);
    if (baseVal === null) return null;
    const shift = BigInt(128 - prefix);
    const mask = ((1n << 128n) - 1n) ^ ((1n << shift) - 1n);
    const net = baseVal & mask;
    return (ip) => {
      if (isIP(ip) !== 6) return false;
      const v = ipv6ToBigInt(ip);
      return v !== null && (v & mask) === net;
    };
  }
  return null;
}

let cachedProxyRaw: string | undefined;
let cachedProxyMatchers: IpMatcher[] = [];

function getTrustedProxyMatchers(override?: string): IpMatcher[] {
  const raw = override !== undefined ? override : (process.env.TRUSTED_PROXY_IPS ?? "");
  if (override === undefined && raw === cachedProxyRaw) return cachedProxyMatchers;
  const matchers = raw
    .split(",")
    .map(compileTrustedProxyEntry)
    .filter((m): m is IpMatcher => m !== null);
  if (override === undefined) {
    cachedProxyRaw = raw;
    cachedProxyMatchers = matchers;
  }
  return matchers;
}

/**
 * Resolves the client IP for rate limiting. By default (when `TRUSTED_PROXY_IPS` is unset)
 * only the socket `remoteAddress` is used so `X-Forwarded-For` cannot be spoofed. When
 * `remoteAddress` matches an explicit trusted proxy IP/CIDR, `X-Forwarded-For` is walked
 * right-to-left to find the nearest untrusted hop (falling back to `X-Real-IP`).
 */
export function resolveClientIp(
  req: Request,
  info?: { remoteAddress?: string | null },
  trustedProxies?: string,
): string {
  const rawRemote = info?.remoteAddress;
  if (!rawRemote) return "unknown";
  const remote = normalizeIp(rawRemote);
  if (!remote) return "unknown";

  const matchers = getTrustedProxyMatchers(trustedProxies);
  if (matchers.length === 0) return remote;
  const isTrusted = (ip: string) => matchers.some((m) => m(ip));
  if (!isTrusted(remote)) return remote;

  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff
      .split(",")
      .map(normalizeIp)
      .filter((ip) => isIP(ip) !== 0);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!isTrusted(hops[i])) return hops[i];
    }
    if (hops.length > 0) return hops[0];
  }

  const realIp = req.headers.get("x-real-ip");
  if (realIp) {
    const normalized = normalizeIp(realIp);
    if (isIP(normalized) !== 0) return normalized;
  }

  return remote;
}

/** Client identity for rate limiting: socket address or trusted-proxy forwarded client IP. */
export function rateLimitKey(
  req: Request,
  scope: string,
  info?: { remoteAddress?: string | null },
  trustedProxies?: string,
): string {
  return `${scope}:${resolveClientIp(req, info, trustedProxies)}`;
}
