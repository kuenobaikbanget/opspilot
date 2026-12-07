import type { SQL } from "bun";
import { WS_CLOSE_AGENT_REVOKED } from "@opspilot/contracts";
import type { DeleteHostResponse } from "@opspilot/contracts/host-lifecycle";
import { aiOrigin, j, invalid, urlUUID } from "./http";

/**
 * Dependencies for host deletion. Passed in so unit tests can supply fakes
 * without Bun's process-global `mock.module`, which is never restored and leaks
 * into every other file in the same `bun test` process.
 */
export type HostLifecycleDeps = {
  db: SQL;
  audit: (action: string, targetId: string | null, data?: object) => Promise<void>;
  closeAgentSocket: (agentId: string, code: number, reason: string) => boolean;
};

/**
 * Guard for `DELETE /api/hosts/:id`: the request must carry exactly the configured
 * `ALLOWED_ORIGIN` (the generic state-changing origin check in index.ts allows an
 * absent Origin header; this stricter check does not) and a valid UUID path id.
 * Returns the error Response to send, or null when the request may proceed.
 * Auth + CSRF are enforced by the router in index.ts before this module is reached.
 */
export function guardDeleteHost(req: Request, id: string): Response | null {
  const forbidden = aiOrigin(req);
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
export function createHostLifecycleRoutes(deps: HostLifecycleDeps) {
  return async function hostLifecycleRoutes(req: Request, path: string, method: string): Promise<Response | null> {
    const match = path.match(/^\/api\/hosts\/([^/]+)$/);
    if (match && method === "DELETE") {
      const id = match[1];
      const guard = guardDeleteHost(req, id);
      if (guard) return guard;
      const deleted = await deps.db<{ id: string; hostname: string }[]>`DELETE FROM agents WHERE id=${id} RETURNING id,hostname`;
      if (!deleted.length) {
        return invalid("Host not found", 404);
      }
      deps.closeAgentSocket(id, WS_CLOSE_AGENT_REVOKED, "Host deleted");
      await deps.audit("host.deleted", id, { hostname: deleted[0].hostname });
      const response: DeleteHostResponse = { ok: true, id };
      return j(response, 200);
    }
    return null;
  };
}
