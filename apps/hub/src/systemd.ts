import {
  SYSTEMD_STALE_AFTER_SECONDS,
  type HostSystemdStatus,
  type SystemdReport,
  type SystemdState,
} from "@opspilot/contracts";
import { agentSession } from "./agents";
import { db } from "./db";
import { apiError, j, urlUUID } from "./http";

const source = "agent_systemd";

export async function storeSystemdReport(agentId: string, sessionId: string, report: SystemdReport) {
  const unit = "unit" in report ? report.unit ?? null : null;
  const state = report.status === "observed" ? report.state : null;
  await db.begin(async tx => {
    const accepted = await tx`INSERT INTO host_systemd_reports(agent_id,session_id,status,observed_at,unit,state)
      VALUES(${agentId},${sessionId},${report.status},${report.observedAt},${unit},${state})
      ON CONFLICT (agent_id) DO UPDATE SET session_id=excluded.session_id,status=excluded.status,
        observed_at=excluded.observed_at,unit=excluded.unit,state=excluded.state
      WHERE host_systemd_reports.observed_at < excluded.observed_at RETURNING agent_id`;
    if (!accepted.length) return;
    // Inventory is the only host_services writer. Drop rows this collector used to insert.
    await tx`DELETE FROM host_services WHERE agent_id=${agentId} AND source=${source}`;
  });
}

type StatusRow = {
  agent_id: string;
  session_id: string | null;
  status: SystemdReport["status"] | null;
  reported_at: Date | null;
  unit: string | null;
  state: SystemdState | null;
};

export async function readSystemdStatus(agentId: string, getSession: (id: string) => string | undefined): Promise<HostSystemdStatus | null> {
  const [row] = await db<StatusRow[]>`SELECT a.id AS agent_id,r.session_id,r.status,r.observed_at AS reported_at,r.unit,r.state
    FROM agents a LEFT JOIN host_systemd_reports r ON r.agent_id=a.id WHERE a.id=${agentId}`;
  if (!row) return null;

  const session = getSession(row.agent_id);
  const now = new Date();
  const report = row.status && row.reported_at ? {
    status: row.status,
    observed_at: row.reported_at.toISOString(),
    current: reportIsCurrent(row.session_id, session, row.reported_at, SYSTEMD_STALE_AFTER_SECONDS, now),
  } : null;
  const unit = row.unit;
  const state = row.state;
  const reportedAt = row.reported_at;
  return {
    agent_id: row.agent_id,
    online: !!session,
    checked_at: now.toISOString(),
    report,
    service: report?.status === "observed" && unit && state && reportedAt ? {
      id: row.agent_id,
      agent_id: row.agent_id,
      name: unit,
      runtime: "systemd",
      source,
      state,
      observed_at: reportedAt.toISOString(),
      freshness: report.current && report.status === "observed" ? "fresh" : "stale",
    } : null,
  };
}

/** GET /api/hosts/:id/services. Returns null when the path is not this route. */
export async function systemdRoutes(_req: Request, path: string, method: string): Promise<Response | null> {
  const hostMatch = path.match(/^\/api\/hosts\/([^/]+)\/services$/);
  if (!(hostMatch && method === "GET")) return null;
  const id = hostMatch[1];
  if (!urlUUID(id)) return apiError("Invalid host id", "invalid_request");
  const status = await readSystemdStatus(id, agentSession);
  return status ? j(status) : apiError("Host not found", "not_found", 404);
}

/** True when a stored report came from the agent's current socket and is inside the stale window. */
export function reportIsCurrent(
  sessionId: string | null,
  currentSession: string | undefined,
  observedAt: Date,
  staleAfterSeconds: number,
  now = new Date(),
): boolean {
  return sessionId !== null && sessionId === currentSession &&
    now.getTime() - observedAt.getTime() <= staleAfterSeconds * 1000;
}
