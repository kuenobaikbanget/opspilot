import { MAX_WS_MESSAGE_BYTES, parseEnrollRequest } from "@opspilot/contracts";
import { isDevLoopbackInstallEnabled, loadHttpsAgentInstaller, readAgentInstallConfig } from "./agent-install";
import {
  agentAdminRoutes,
  agentTransportTtlMs,
  authenticateAgentSession,
  enrollAgent,
  requestDiagnosticContent,
  socketClosed,
  socketHeartbeat,
  socketMessage,
  socketOpened,
  type SocketData,
} from "./agents";
import { authenticateRequest, authRoutes, checkCsrfToken, clientIp, isAuthDisabled } from "./auth";
import { changeRoutes } from "./changes";
import { chatRoutes } from "./chat";
import { db } from "./db";
import { driftRoutes } from "./drift";
import { hostLifecycleRoutes } from "./host-lifecycle";
import { hostSignalRoutes } from "./host-signals";
import { hostRoutes } from "./hosts";
import { apiError, body, HttpError, invalid, j } from "./http";
import { incidentRoutes } from "./incidents";
import { memoryRoutes } from "./memory";
import { notificationRoutes } from "./notifications";
import { privacyRoutes } from "./privacy";
import { providerRoutes } from "./providers";
import { assistantRoutes } from "./skills";
import { adminWriteBucket, enrollBucket, loginBucket, notificationTestBucket, rateLimitKey, sharedRateLimitStore, type RateLimitBucket } from "./ratelimit";
import { recordAgentWsAuthFailure, recordHubAuthEvent, securityRoutes } from "./security";
import { serviceRoutes } from "./services";
import { systemdRoutes } from "./systemd";
import { workloadRoutes } from "./workloads";

const port = Number(process.env.PORT || 3001);
const isProduction = process.env.NODE_ENV === "production";
if (isProduction && !process.env.ADMIN_PASSWORD_HASH) {
  throw new Error("ADMIN_PASSWORD_HASH required in production");
}
if (isProduction && process.env.ADMIN_PASSWORD) {
  console.warn("WARNING: ADMIN_PASSWORD is set but ignored in production; remove it and keep only ADMIN_PASSWORD_HASH");
}
if (isProduction && process.env.ADMIN_PASSWORD_HASH && !/^\$argon2(id|i|d)\$/.test(process.env.ADMIN_PASSWORD_HASH)) {
  throw new Error('ADMIN_PASSWORD_HASH must be an Argon2 hash ($argon2id$/$argon2i$/$argon2d$); generate one with `bun run password:hash -- "..."`');
}
if (isProduction && process.env.SESSION_SECRET === "replace-with-at-least-32-random-characters-please") {
  throw new Error("SESSION_SECRET is still the .env.example placeholder; set a real >=32-char random secret (e.g. `openssl rand -hex 32`) in production");
}
if (isProduction && process.env.COOKIE_SECURE !== "true") {
  console.warn("WARNING: COOKIE_SECURE is not 'true' in production; set COOKIE_SECURE=true behind the HTTPS reverse proxy (compose.tls.yaml sets it)");
}
if (isProduction) {
  const allowedOrigin = (process.env.ALLOWED_ORIGIN ?? "").trim();
  if (!allowedOrigin || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/i.test(allowedOrigin)) {
    console.warn("WARNING: ALLOWED_ORIGIN is unset or a loopback origin in production; set it to the exact public dashboard origin (the loopback default only matches local `next dev` on port 3100)");
  }
}
if (isAuthDisabled()) {
  console.warn("WARNING: Admin login is disabled (DISABLE_AUTH=true, non-production only)");
}

// Shared rate-limit store: PostgreSQL-backed so multiple Hub replicas enforce one
// quota for login/enroll/admin writes (RATE_LIMIT_STORE=memory forces per-process).
const rateLimitStore = sharedRateLimitStore(db);
const loginBucketCfg = loginBucket();
const enrollBucketCfg = enrollBucket();
const adminWriteBucketCfg = adminWriteBucket();
const notificationTestBucketCfg = notificationTestBucket();

type RemoteInfo = { remoteAddress?: string | null } | undefined;

const remoteOf = (server: { requestIP(req: Request): { address: string } | null }, req: Request): RemoteInfo => ({
  remoteAddress: server.requestIP(req)?.address,
});

/** 429 with Retry-After when the shared bucket is exhausted. */
async function rateLimited(bucket: RateLimitBucket, key: string): Promise<Response | null> {
  const result = await rateLimitStore.hit(key, bucket);
  if (result.allowed) return null;
  return j(
    { error: "Too many requests", code: "rate_limited" },
    429,
    { "Retry-After": String(result.retryAfterSeconds) },
  );
}

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

async function router(req: Request, remote?: RemoteInfo): Promise<Response> {
  const path = new URL(req.url).pathname;
  const method = req.method.toUpperCase();

  if (path === "/healthz") {
    try {
      await db`SELECT 1`;
      return j({ ok: true, db: true });
    } catch {
      return j({ ok: false, db: false }, 503);
    }
  }

  if (STATE_CHANGING.has(method)) {
    const origin = req.headers.get("origin");
    // Default matches local development (`next dev -p 3100` in apps/web); production must
    // set ALLOWED_ORIGIN to the exact public dashboard origin.
    if (origin && origin !== (process.env.ALLOWED_ORIGIN || "http://localhost:3100")) {
      return apiError("Forbidden origin", "forbidden_origin", 403);
    }
  }

  if (path === "/api/auth/login" && method === "POST") {
    const limited = await rateLimited(loginBucketCfg, rateLimitKey(req, "login", remote));
    if (limited) {
      // Fail-safe: security logging never changes the 429 response.
      await recordHubAuthEvent({
        category: "auth_failure",
        severity: "high",
        ruleName: "admin_login_rate_limited",
        srcIp: clientIp(req, remote),
        summary: "Admin login rate limit triggered",
      });
      return limited;
    }
    const login = await authRoutes(req, path, method, null, remote);
    if (login) return login;
  }

  if (STATE_CHANGING.has(method)) {
    const limited = await rateLimited(adminWriteBucketCfg, rateLimitKey(req, "admin-write", remote));
    if (limited) return limited;
  }

  const session = await authenticateRequest(req);
  if (!session) return invalid("Unauthorized", 401);

  if (STATE_CHANGING.has(method) && !checkCsrfToken(req, session)) {
    return apiError("Missing or invalid CSRF token", "csrf_required", 403);
  }

  const authResponse = await authRoutes(req, path, method, session, remote);
  if (authResponse) return authResponse;

  if (path === "/api/agents/enrollment-token" && method === "POST") {
    const limited = await rateLimited(enrollBucketCfg, rateLimitKey(req, "enrollment-token", remote));
    if (limited) return limited;
  }

  if (method === "POST" && /^\/api\/notifications\/channels\/[^/]+\/test$/.test(path)) {
    const limited = await rateLimited(notificationTestBucketCfg, rateLimitKey(req, "notification-test", remote));
    if (limited) return limited;
  }

  const providerResponse = await providerRoutes(req, path, method);
  if (providerResponse) return providerResponse;
  const serviceResponse = await serviceRoutes(req, path, method);
  if (serviceResponse) return serviceResponse;
  const systemdResponse = await systemdRoutes(req, path, method);
  if (systemdResponse) return systemdResponse;
  const workloadResponse = await workloadRoutes(req, path, method);
  if (workloadResponse) return workloadResponse;
  const hostSignalResponse = await hostSignalRoutes(req, path, method);
  if (hostSignalResponse) return hostSignalResponse;
  const driftResponse = await driftRoutes(req, path, method);
  if (driftResponse) return driftResponse;
  const changeResponse = await changeRoutes(req, path, method);
  if (changeResponse) return changeResponse;
  const privacyResponse = await privacyRoutes(req, path, method, db);
  if (privacyResponse) return privacyResponse;
  const assistantResponse = await assistantRoutes(req, path, method, db);
  if (assistantResponse) return assistantResponse;
  // Phase 2C chat threads + SSE orchestrator. Live agent diagnostics are wired to the
  // agent WebSocket dispatcher (requestDiagnosticContent); streamTurn defaults to the
  // DNS-pinned provider adapter in @opspilot/ai.
  const chatResponse = await chatRoutes(req, path, method, db, {
    runAgentDiagnostic: (hostId, tool, service) => requestDiagnosticContent(hostId, null, tool, service),
  });
  if (chatResponse) return chatResponse;
  const hostLifecycleResponse = await hostLifecycleRoutes(req, path, method);
  if (hostLifecycleResponse) return hostLifecycleResponse;
  const hostResponse = await hostRoutes(req, path, method);
  if (hostResponse) return hostResponse;
  const incidentResponse = await incidentRoutes(req, path, method);
  if (incidentResponse) return incidentResponse;
  const securityResponse = await securityRoutes(req, path, method);
  if (securityResponse) return securityResponse;
  const notificationResponse = await notificationRoutes(req, path, method);
  if (notificationResponse) return notificationResponse;
  const agentResponse = await agentAdminRoutes(req, path, method);
  if (agentResponse) return agentResponse;
  const memoryResponse = await memoryRoutes(req, path, method);
  if (memoryResponse) return memoryResponse;

  if (path === "/api/agents/install-config" && method === "GET") {
    return installConfig ? j(installConfig) : invalid("Agent installation is not configured", 503);
  }

  return invalid("Not found", 404);
}

const server = Bun.serve<SocketData>({
  port,
  hostname: isDevLoopbackInstallEnabled(process.env) ? "127.0.0.1" : "0.0.0.0",
  maxRequestBodySize: 64 * 1024,
  async fetch(req, server) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/agents/install.sh") {
        if (req.method !== "GET") {
          return j({ error: "Method not allowed" }, 405, { Allow: "GET" });
        }
        if (installConfig?.mode !== "https") return invalid("HTTPS agent installation is not configured", 503);
        const agentInstaller = await (httpsInstaller ?? loadHttpsAgentInstaller(installConfig));
        if (!agentInstaller) return invalid("Agent installer is unavailable", 500);
        return new Response(agentInstaller, {
          headers: {
            "Content-Type": "text/x-shellscript; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (url.pathname === "/api/agents/enroll" && req.method === "POST") {
        const origin = req.headers.get("origin");
        if (origin) {
          return invalid("Agent requests must not have browser origin", 403);
        }
        const limited = await rateLimited(enrollBucketCfg, rateLimitKey(req, "enroll", remoteOf(server, req)));
        if (limited) return limited;
        const data = await body(req);
        const enrollment = parseEnrollRequest(data);
        if (!enrollment) {
          return invalid("Bad enrollment request");
        }
        const result = await enrollAgent(
          enrollment.token,
          enrollment.hostname,
          enrollment.version,
          enrollment.protocolVersion,
          enrollment.capabilities,
        );
        if (result) return j(result, 201);
        // Fail-safe: security logging never changes the 401 rejection.
        await recordHubAuthEvent({
          category: "agent_auth_failure",
          severity: "medium",
          ruleName: "enrollment_token_invalid",
          srcIp: clientIp(req, remoteOf(server, req)),
          summary: "Invalid or expired enrollment token attempted",
        });
        return invalid("Invalid/expired token", 401);
      }

      if (url.pathname === "/api/agents/connect") {
        const origin = req.headers.get("origin");
        if (origin) {
          return invalid("Browser WebSocket not allowed", 403);
        }
        const auth = await authenticateAgentSession(req);
        if (!auth) {
          // Fail-safe: security logging never changes the 401 rejection.
          await recordAgentWsAuthFailure(
            req.headers.get("x-opspilot-agent-id"),
            clientIp(req, remoteOf(server, req)),
          );
          return invalid("Invalid agent identity", 401);
        }
        if (
          server.upgrade(req, {
            data: {
              agentId: auth.agentId,
              sessionId: crypto.randomUUID(),
              connectedAtMs: Date.now(),
              expiresAtMs: Date.now() + agentTransportTtlMs(),
              protocolVersion: auth.protocolVersion ?? undefined,
              capabilities: auth.capabilities,
            },
          })
        ) {
          return;
        }
        return invalid("Upgrade failed", 400);
      }

      return await router(req, remoteOf(server, req));
    } catch (error: unknown) {
      const aiRequest = url.pathname.startsWith("/api/ai/providers") || /^\/api\/incidents\/[^/]+\/investigate$/.test(url.pathname);
      const assistantRequest =
        url.pathname.startsWith("/api/assistant") ||
        url.pathname.startsWith("/api/skills") ||
        url.pathname.startsWith("/api/chat") ||
        url.pathname.startsWith("/api/privacy");
      if (error instanceof HttpError) return apiError(error.message, "invalid_request", error.status);
      if (error instanceof SyntaxError) {
        return aiRequest || assistantRequest ? apiError("Invalid JSON body", "invalid_request") : invalid("Invalid JSON body", 400);
      }
      if (error instanceof Error && error.message === "Body too large") {
        return aiRequest || assistantRequest ? apiError("Body too large", "invalid_request", 413) : invalid("Body too large", 413);
      }
      console.error("Request failed");
      if (aiRequest) return apiError("Internal error", "provider_unavailable", 500);
      if (assistantRequest) return apiError("Internal error", "internal_error", 500);
      return invalid("Internal error", 500);
    }
  },
  websocket: {
    // Allow 1 KiB headroom above MAX_WS_MESSAGE_BYTES so socketMessage returns an explicit
    // 1009 close frame for slightly oversized frames while Bun still hard-drops huge payloads.
    maxPayloadLength: MAX_WS_MESSAGE_BYTES + 1024,
    sendPings: true,
    open(ws) {
      socketOpened(ws);
    },
    message(ws, msg) {
      void socketMessage(ws, msg).catch((e) =>
        console.error("WS message failed", e),
      );
    },
    ping(ws) {
      socketHeartbeat(ws);
    },
    pong(ws) {
      socketHeartbeat(ws);
    },
    close(ws) {
      socketClosed(ws);
    },
  },
});

const installConfig = readAgentInstallConfig(process.env, server.port);
const httpsInstaller =
  installConfig?.mode === "https" && process.env.NODE_ENV === "production"
    ? loadHttpsAgentInstaller(installConfig)
    : null;

console.log(`OpsPilot Hub listening on http://localhost:${server.port}`);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`OpsPilot Hub received ${signal}; shutting down`);
  server.stop();
  try {
    await db.close();
  } catch {
    // Pool already closed; nothing to release.
  }
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
