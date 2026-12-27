import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { CSRF_COOKIE, CSRF_HEADER } from "@opspilot/contracts";
import { audit, db, hashSecret } from "./db";
import { invalid, j, jsonBody, urlUUID } from "./http";
import { resolveClientIp } from "./ratelimit";
import { recordHubAuthEvent } from "./security";

export { CSRF_COOKIE, CSRF_HEADER };

/** Returns true only in non-production when `DISABLE_AUTH=true`; throws if enabled in production. */
export function isAuthDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const disabled = env.DISABLE_AUTH === "true";
  if (env.NODE_ENV === "production" && disabled) {
    throw new Error("DISABLE_AUTH cannot be enabled in production");
  }
  return env.NODE_ENV !== "production" && disabled;
}

const secret = process.env.SESSION_SECRET || "";
if (!isAuthDisabled() && secret.length < 32) {
  throw new Error("SESSION_SECRET must have >= 32 chars");
}

const cookieName = "opspilot_session";

const sign = (payload: string) =>
  createHmac("sha256", secret).update(payload).digest("base64url");

const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min && value <= max ? Math.floor(value) : fallback;
};

/** Absolute session lifetime; the token exp claim mirrors this but the DB enforces it. */
export const SESSION_MAX_AGE_SECONDS = envInt("SESSION_MAX_AGE_SECONDS", 8 * 3600, 60, 30 * 86_400);
/** Idle timeout enforced server-side via sessions.last_seen_at. */
export const SESSION_IDLE_TIMEOUT_SECONDS = envInt("SESSION_IDLE_TIMEOUT_SECONDS", 3600, 60, 30 * 86_400);

export type SessionTokenPayload = {
  sub: "single-admin";
  jti: string;
  iat: number;
  exp: number;
};

export type IssuedSession = {
  token: string;
  csrfToken: string;
  sessionHash: string;
  csrfHash: string;
  expiresAt: Date;
};

/** Creates a signed single-admin session token and its session-bound CSRF token. */
export function createSession(now = Date.now()): IssuedSession {
  if (secret.length < 32) {
    throw new Error("SESSION_SECRET must have >= 32 chars");
  }
  const iat = Math.floor(now / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      sub: "single-admin",
      jti: randomUUID(),
      iat,
      exp: iat + SESSION_MAX_AGE_SECONDS,
    } satisfies SessionTokenPayload),
  ).toString("base64url");
  const token = `${payload}.${sign(payload)}`;
  const csrfToken = randomUUID() + randomUUID().replaceAll("-", "");
  return {
    token,
    csrfToken,
    sessionHash: hashSecret(token),
    csrfHash: hashSecret(csrfToken),
    expiresAt: new Date((iat + SESSION_MAX_AGE_SECONDS) * 1000),
  };
}

/** Verifies only the HMAC signature and exp claim of a session token (pure, no DB). */
export function verifySession(token: string, now = Date.now()): SessionTokenPayload | null {
  if (secret.length < 32) {
    return null;
  }
  const [payload, signature, ...extra] = token.split(".");
  if (!payload || !signature || extra.length) {
    return null;
  }

  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (
      data.sub !== "single-admin" ||
      typeof data.exp !== "number" ||
      typeof data.jti !== "string" ||
      data.exp <= Math.floor(now / 1000)
    ) {
      return null;
    }
    return data as SessionTokenPayload;
  } catch {
    return null;
  }
}

/** Extracts the raw session token from the request cookie header. */
export function sessionTokenFromRequest(req: Request): string | null {
  const raw = req.headers.get("cookie") || "";
  const token = raw
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`))
    ?.slice(cookieName.length + 1);
  return token || null;
}

export type AdminSession = {
  sessionHash: string;
  csrfHash: string;
  jti: string;
};

type SessionRow = {
  id: string;
  session_hash: string;
  csrf_hash: string;
  last_seen_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
};

// Throttle last_seen_at writes: at most one UPDATE per session per 30s, shared across
// ALL Hub replicas. The throttle lives in the `sessions` row itself: the conditional
// UPDATE below only fires while the stored `last_seen_at` is older than the interval,
// so N hub processes seeing the same stale row still land a single write, and no
// per-process map (bounded or not) is needed.
export const LAST_SEEN_TOUCH_INTERVAL_MS = 30_000;

/**
 * True when the stored `last_seen_at` is older than the shared touch interval.
 * Pure and exported for tests; the DB row is the cross-instance source of truth.
 */
export function shouldTouchLastSeen(
  lastSeenAtMs: number,
  now: number = Date.now(),
  intervalMs: number = LAST_SEEN_TOUCH_INTERVAL_MS,
): boolean {
  return now - lastSeenAtMs > intervalMs;
}

/**
 * Full server-side session validation: HMAC + exp, then the PostgreSQL row must
 * exist, be unrevoked, be within the absolute expiry, and be within the idle
 * timeout. A replayed cookie after logout/revocation/expiry is rejected here.
 */
export async function authenticateRequest(
  req: Request,
  now = Date.now(),
): Promise<AdminSession | null> {
  if (isAuthDisabled()) {
    return { sessionHash: "auth-disabled", csrfHash: "auth-disabled", jti: "auth-disabled" };
  }
  const token = sessionTokenFromRequest(req);
  if (!token) return null;
  const payload = verifySession(token, now);
  if (!payload) return null;

  const sessionHash = hashSecret(token);
  const rows = await db<SessionRow[]>`
    SELECT id,session_hash,csrf_hash,last_seen_at,expires_at,revoked_at
    FROM sessions WHERE session_hash=${sessionHash}`;
  const row = rows[0];
  if (!row || row.revoked_at !== null) return null;
  if (row.expires_at.getTime() <= now) return null;
  if (now - row.last_seen_at.getTime() > SESSION_IDLE_TIMEOUT_SECONDS * 1000) return null;

  // Shared cross-instance touch: the WHERE guard keeps the throttle in the DB row, so
  // concurrent Hub replicas cannot each write last_seen_at and no per-process state grows.
  if (shouldTouchLastSeen(row.last_seen_at.getTime(), now)) {
    void db`UPDATE sessions SET last_seen_at=NOW()
      WHERE session_hash=${sessionHash} AND last_seen_at < NOW() - INTERVAL '30 seconds'`
      .execute()
      .catch(console.error);
  }
  return { sessionHash: row.session_hash, csrfHash: row.csrf_hash, jti: payload.jti };
}

/** Returns true when dev auth bypass is active or the request carries a valid, live admin session. */
export async function isAuthed(req: Request): Promise<boolean> {
  return (await authenticateRequest(req)) !== null;
}

/** Persists a freshly issued session row. `remote` is the Bun server socket info, when available. */
export async function storeSession(
  session: IssuedSession,
  req?: Request,
  remote?: { remoteAddress?: string | null },
): Promise<void> {
  await db`INSERT INTO sessions(session_hash,csrf_hash,expires_at,user_agent,ip)
    VALUES(${session.sessionHash},${session.csrfHash},${session.expiresAt},${req?.headers.get("user-agent")?.slice(0, 200) ?? null},${req ? clientIp(req, remote) : null})`;
}

/** Marks the session matching this raw token revoked (logout). */
export async function revokeSessionToken(token: string): Promise<boolean> {
  const rows = await db<{ id: string }[]>`
    UPDATE sessions SET revoked_at=NOW()
    WHERE session_hash=${hashSecret(token)} AND revoked_at IS NULL
    RETURNING id`;
  return rows.length > 0;
}

/** Marks one session revoked by id; returns false when unknown or already revoked. */
export async function revokeSessionById(id: string): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return false;
  }
  const rows = await db<{ id: string }[]>`
    UPDATE sessions SET revoked_at=NOW()
    WHERE id=${id} AND revoked_at IS NULL
    RETURNING id`;
  return rows.length > 0;
}

/** Revokes every live session (single-admin hub: all rows). */
export async function revokeAllSessions(exceptToken?: string | null): Promise<number> {
  const except = exceptToken ? hashSecret(exceptToken) : null;
  const rows = await db<{ id: string }[]>`
    UPDATE sessions SET revoked_at=NOW()
    WHERE revoked_at IS NULL AND (${except}::text IS NULL OR session_hash <> ${except})
    RETURNING id`;
  return rows.length;
}

export type SessionInfo = {
  id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  user_agent: string | null;
  ip: string | null;
  current: boolean;
};

/** Lists all sessions (live and revoked) for the admin, flagging the caller's own. The session hash itself is never returned. */
export async function listSessions(currentSessionHash: string | null): Promise<SessionInfo[]> {
  const rows = await db<(Omit<SessionInfo, "created_at" | "last_seen_at" | "expires_at" | "revoked_at" | "current"> & {
    session_hash: string;
    created_at: Date;
    last_seen_at: Date;
    expires_at: Date;
    revoked_at: Date | null;
  })[]>`SELECT id,session_hash,created_at,last_seen_at,expires_at,revoked_at,user_agent,ip FROM sessions ORDER BY created_at DESC LIMIT 100`;
  return rows.map((row) => ({
    id: row.id,
    created_at: row.created_at.toISOString(),
    last_seen_at: row.last_seen_at.toISOString(),
    expires_at: row.expires_at.toISOString(),
    revoked_at: row.revoked_at?.toISOString() ?? null,
    user_agent: row.user_agent,
    ip: row.ip,
    current: currentSessionHash !== null && row.session_hash === currentSessionHash,
  }));
}

/** Constant-time CSRF check: header value hashed and compared to the session-bound hash. */
export function checkCsrfToken(req: Request, session: AdminSession): boolean {
  if (isAuthDisabled()) return true;
  const header = req.headers.get(CSRF_HEADER);
  if (!header || header.length > 256) return false;
  const expected = Buffer.from(session.csrfHash, "utf8");
  const actual = Buffer.from(hashSecret(header), "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Best-effort client IP for session records. `X-Forwarded-For` is NEVER trusted blindly:
 * - When the socket `info` is supplied, the resolution is delegated to
 *   `resolveClientIp` (trusted-proxy right-to-left walk) from `./ratelimit`.
 * - When `info` is omitted, the forwarded header is only honored when
 *   `TRUSTED_PROXY_IPS` is explicitly configured AND the direct peer (the rightmost
 *   forwarded hop) matches it; otherwise `null` is returned so a spoofed
 *   `X-Forwarded-For` from an untrusted direct peer is ignored.
 */
export function clientIp(req: Request, info?: { remoteAddress?: string | null }): string | null {
  if (info) {
    const resolved = resolveClientIp(req, info);
    return resolved === "unknown" ? null : resolved;
  }
  const trusted = (process.env.TRUSTED_PROXY_IPS ?? "").trim();
  if (!trusted) return null;
  const forwarded = req.headers.get("x-forwarded-for");
  if (!forwarded) return null;
  const hops = forwarded.split(",").map((hop) => hop.trim()).filter(Boolean);
  const peer = hops[hops.length - 1];
  if (!peer) return null;
  const resolved = resolveClientIp(req, { remoteAddress: peer }, trusted);
  // The presumed direct peer did not match a trusted proxy: the header is not trustworthy.
  if (resolved === peer || resolved === "unknown") return null;
  return resolved.length <= 45 ? resolved : null;
}

const attrs = (maxAge: number) =>
  `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${
    process.env.COOKIE_SECURE === "true" ? "; Secure" : ""
  }`;

/** Formats the `Set-Cookie` header value for an authenticated admin session. */
export const sessionCookie = (token: string) => `${cookieName}=${token}; ${attrs(SESSION_MAX_AGE_SECONDS)}`;

/** Formats the `Set-Cookie` header for the JS-readable CSRF double-submit cookie (NOT HttpOnly). */
export const csrfCookie = (token: string) =>
  `${CSRF_COOKIE}=${token}; Path=/; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SECONDS}${
    process.env.COOKIE_SECURE === "true" ? "; Secure" : ""
  }`;

/** Formats the `Set-Cookie` header value that clears the admin session cookie. */
export const logoutCookie = () =>
  `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${
    process.env.COOKIE_SECURE === "true" ? "; Secure" : ""
  }`;

/** Formats the `Set-Cookie` header value that clears the CSRF double-submit cookie. */
export const clearCsrfCookie = () =>
  `${CSRF_COOKIE}=; Path=/; SameSite=Strict; Max-Age=0${
    process.env.COOKIE_SECURE === "true" ? "; Secure" : ""
  }`;

/** Verifies the submitted admin password against `ADMIN_PASSWORD_HASH` (or local `ADMIN_PASSWORD`). */
export async function checkPassword(password: string): Promise<boolean> {
  if (process.env.ADMIN_PASSWORD_HASH) {
    return Bun.password.verify(password, process.env.ADMIN_PASSWORD_HASH);
  }
  if (process.env.NODE_ENV !== "production" && process.env.ADMIN_PASSWORD) {
    const a = Buffer.from(password);
    const b = Buffer.from(process.env.ADMIN_PASSWORD);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  throw new Error(
    "ADMIN_PASSWORD_HASH required (production), or ADMIN_PASSWORD (local only)",
  );
}

type AuthRoute =
  | { kind: "login" }
  | { kind: "me" }
  | { kind: "logout" }
  | { kind: "logout-all" }
  | { kind: "sessions" }
  | { kind: "session-delete"; id: string };

function matchAuthRoute(path: string, method: string): AuthRoute | null {
  if (path === "/api/auth/login" && method === "POST") return { kind: "login" };
  if (path === "/api/auth/me" && method === "GET") return { kind: "me" };
  if (path === "/api/auth/logout" && method === "POST") return { kind: "logout" };
  if (path === "/api/auth/logout-all" && method === "POST") return { kind: "logout-all" };
  if (path === "/api/auth/sessions" && method === "GET") return { kind: "sessions" };
  const match = path.match(/^\/api\/auth\/sessions\/([^/]+)$/);
  if (match && method === "DELETE") return { kind: "session-delete", id: match[1] };
  return null;
}

/**
 * Auth HTTP. `isAuthDisabled` is handled once here. Live handlers assume a real session.
 * Login is reachable with `session === null` (it runs before the session gate). Other
 * routes return null until the caller has a session, so the disabled branch for those
 * routes runs only after the rate-limit and CSRF gates.
 */
export async function authRoutes(
  req: Request,
  path: string,
  method: string,
  session: AdminSession | null,
  remote?: { remoteAddress?: string | null },
): Promise<Response | null> {
  const route = matchAuthRoute(path, method);
  if (!route) return null;

  if (isAuthDisabled()) {
    if (route.kind === "login") return j({ ok: true, authDisabled: true });
    if (!session) return null;
    if (route.kind === "me") return j({ authenticated: true, role: "admin", authDisabled: true });
    if (route.kind === "logout") return j({ ok: true });
    if (route.kind === "logout-all") {
      await audit("admin.logout_all", null, { revoked: 0 });
      return j({ ok: true, revoked: 0 });
    }
    if (route.kind === "sessions") return j({ sessions: await listSessions(null) });
    if (!urlUUID(route.id)) return invalid("Invalid session id");
    return invalid("Session not found or already revoked", 404);
  }

  if (route.kind === "login") {
    if (session) return null;
    return login(req, remote);
  }
  if (!session) return null;
  return liveAuth(route, req, session);
}

async function login(req: Request, remote?: { remoteAddress?: string | null }): Promise<Response> {
  const data = await jsonBody(req);
  const password = String(data.password || "");
  if (password.length > 256) {
    // Fail-safe: security logging never changes the rejection response.
    await recordHubAuthEvent({
      category: "auth_failure",
      severity: "medium",
      ruleName: "admin_login_failed",
      srcIp: clientIp(req, remote),
      summary: "Admin login failed (oversized password)",
    });
    return invalid("Invalid credentials", 401);
  }
  if (!(await checkPassword(password))) {
    await recordHubAuthEvent({
      category: "auth_failure",
      severity: "medium",
      ruleName: "admin_login_failed",
      srcIp: clientIp(req, remote),
      summary: "Admin login failed",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    return invalid("Invalid credentials", 401);
  }
  const session = createSession();
  await storeSession(session, req, remote);
  await audit("admin.login", null);
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  headers.append("Set-Cookie", sessionCookie(session.token));
  headers.append("Set-Cookie", csrfCookie(session.csrfToken));
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

async function liveAuth(route: Exclude<AuthRoute, { kind: "login" }>, req: Request, session: AdminSession): Promise<Response> {
  if (route.kind === "me") return j({ authenticated: true, role: "admin", authDisabled: false });
  if (route.kind === "logout") {
    const token = sessionTokenFromRequest(req);
    if (token) {
      await revokeSessionToken(token);
      await audit("admin.logout", null);
    }
    const headers = new Headers({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    headers.append("Set-Cookie", logoutCookie());
    headers.append("Set-Cookie", clearCsrfCookie());
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }
  if (route.kind === "logout-all") {
    const token = sessionTokenFromRequest(req);
    const revoked = await revokeAllSessions(token);
    await audit("admin.logout_all", null, { revoked });
    return j({ ok: true, revoked });
  }
  if (route.kind === "sessions") return j({ sessions: await listSessions(session.sessionHash) });
  if (!urlUUID(route.id)) return invalid("Invalid session id");
  const revoked = await revokeSessionById(route.id);
  if (!revoked) return invalid("Session not found or already revoked", 404);
  await audit("session.revoked", route.id);
  return j({ ok: true });
}
