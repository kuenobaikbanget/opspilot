import type { SQL } from "bun";
import { WS_CLOSE_AGENT_REVOKED } from "@opspilot/contracts";
import type { DeleteHostResponse } from "@opspilot/contracts/host-lifecycle";
import type { closeAgentSocket as defaultCloseAgentSocket } from "./agents";
import type { audit as defaultAudit } from "./db";
import { aiOrigin, j, invalid, urlUUID } from "./http";

export type HostLifecycleDeps = {
  db?: SQL;
  audit?: typeof defaultAudit;
  closeAgentSocket?: typeof defaultCloseAgentSocket;
  allowedOrigin?: string;
};

/**
 * Guard for `DELETE /api/hosts/:id`: the request must carry exactly the configured
 * `ALLOWED_ORIGIN` (the generic state-changing origin check in index.ts allows an
 * absent Origin header; this stricter check does not) and a valid UUID path id.
 * Returns the error Response to send, or null when the request may proceed.
 * Auth + CSRF are enforced by the router in index.ts before this module is reached.
 */
export function guardDeleteHost(req: Request, id: string, allowedOrigin?: string): Response | null {
  const forbidden = aiOrigin(req, allowedOrigin);
  if (forbidden) return forbidden;
  if (!urlUUID(id)) return invalid("Invalid host id");
  return null;
}

/**
 * Host/agent lifecycle routes; called only behind the admin auth + CSRF guards.
 * `DELETE /api/hosts/:id` atomically deletes the agent row first (so concurrent
 * deletes or in-flight WebSocket reconnects cannot race), then closes any active
 * WebSocket and writes a non-secret audit event.
 */
export async function hostLifecycleRoutes(
  req: Request,
  path: string,
  method: string,
  deps: HostLifecycleDeps = {},
): Promise<Response | null> {
  const match = path.match(/^\/api\/hosts\/([^/]+)$/);
  if (match && method === "DELETE") {
    const id = match[1];
    const guard = guardDeleteHost(req, id, deps.allowedOrigin);
    if (guard) return guard;
    const db = deps.db ?? (await import("./db")).db;
    const deleted = await db<{ id: string; hostname: string }[]>`DELETE FROM agents WHERE id=${id} RETURNING id,hostname`;
    if (!deleted.length) {
      return invalid("Host not found", 404);
    }
    const closeAgentSocket = deps.closeAgentSocket ?? (await import("./agents")).closeAgentSocket;
    closeAgentSocket(id, WS_CLOSE_AGENT_REVOKED, "Host deleted");
    const audit = deps.audit ?? (await import("./db")).audit;
    await audit("host.deleted", id, { hostname: deleted[0].hostname });
    const response: DeleteHostResponse = { ok: true, id };
    return j(response, 200);
  }
  return null;
}
