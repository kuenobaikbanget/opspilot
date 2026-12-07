import type { SQL } from "bun";
import {
  HOST_SIGNALS_STALE_AFTER_SECONDS,
  parseHostSignals,
  type HostSignalsReport,
  type HostSignalsSnapshot,
} from "@opspilot/contracts";
import { apiError, j, urlUUID } from "./http";
import { reportIsCurrent } from "./report-freshness";

export type HostSignalRouteDeps = {
  db?: SQL;
  agentSession?: (id: string) => string | undefined;
  now?: () => Date;
};

type SignalRow = {
  agent_id: string;
  session_id: string | null;
  status: HostSignalsReport["status"] | null;
  reason: string | null;
  observed_at: Date | string | null;
  load: unknown;
  os: unknown;
  mounts: unknown;
  interfaces: unknown;
};

function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function observedDate(value: Date | string): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Persists the latest accepted host_signals frame. Older or equal observations do not replace it. */
export async function storeHostSignals(
  agentId: string,
  sessionId: string,
  report: HostSignalsReport,
  executor?: SQL,
) {
  const db = executor ?? (await import("./db")).db;
  const reason = report.status === "unavailable" ? report.reason : null;
  const load = report.status === "ok" ? report.load : null;
  const os = report.status === "ok" ? report.os : null;
  const mounts = report.status === "ok" ? report.mounts : null;
  const interfaces = report.status === "ok" ? report.interfaces : null;
  await db.begin(async (tx) => {
    await tx`INSERT INTO host_signal_reports(agent_id,session_id,status,reason,observed_at,load,os,mounts,interfaces)
      VALUES(${agentId},${sessionId},${report.status},${reason},${report.observedAt},${load}::jsonb,${os}::jsonb,${mounts}::jsonb,${interfaces}::jsonb)
      ON CONFLICT (agent_id) DO UPDATE SET session_id=excluded.session_id,status=excluded.status,reason=excluded.reason,
        observed_at=excluded.observed_at,load=excluded.load,os=excluded.os,mounts=excluded.mounts,interfaces=excluded.interfaces
      WHERE host_signal_reports.observed_at < excluded.observed_at`;
  });
}

/** Latest snapshot for one host. `current` is false when the socket changed or the row is older than 120 seconds. */
export async function readHostSignals(
  agentId: string,
  getSession: (id: string) => string | undefined,
  now = new Date(),
  executor?: SQL,
): Promise<HostSignalsSnapshot | null> {
  const db = executor ?? (await import("./db")).db;
  const [row] = await db<SignalRow[]>`SELECT a.id AS agent_id, r.session_id, r.status, r.reason, r.observed_at,
      r.load, r.os, r.mounts, r.interfaces
    FROM agents a LEFT JOIN host_signal_reports r ON r.agent_id = a.id WHERE a.id = ${agentId}`;
  if (!row) return null;
  const session = getSession(row.agent_id);
  const snapshot: HostSignalsSnapshot = {
    agent_id: row.agent_id,
    online: !!session,
    checked_at: now.toISOString(),
    current: false,
    stale_after_seconds: HOST_SIGNALS_STALE_AFTER_SECONDS,
    report: null,
  };
  if (!row.status || !row.observed_at) return snapshot;
  const observed = observedDate(row.observed_at);
  if (!observed) return snapshot;
  const observedAt = observed.toISOString();
  const frame = row.status === "ok"
    ? {
      type: "host_signals" as const,
      version: 1 as const,
      observedAt,
      status: "ok" as const,
      load: jsonValue(row.load),
      os: jsonValue(row.os),
      mounts: jsonValue(row.mounts),
      interfaces: jsonValue(row.interfaces),
    }
    : {
      type: "host_signals" as const,
      version: 1 as const,
      observedAt,
      status: "unavailable" as const,
      reason: row.reason,
    };
  const parsed = parseHostSignals(frame, observed.getTime());
  if (!parsed) return snapshot;
  snapshot.current = reportIsCurrent(row.session_id, session, observed, HOST_SIGNALS_STALE_AFTER_SECONDS, now);
  if (parsed.status === "unavailable") {
    snapshot.report = {
      status: "unavailable",
      reason: parsed.reason,
      observed_at: observedAt,
      load: null,
      os: null,
      mounts: null,
      interfaces: null,
    };
    return snapshot;
  }
  snapshot.report = {
    status: "ok",
    reason: null,
    observed_at: observedAt,
    load: parsed.load,
    os: parsed.os,
    mounts: parsed.mounts,
    interfaces: parsed.interfaces,
  };
  return snapshot;
}

/** GET /api/hosts/:id/signals. Returns null when the path is not this read. */
export async function hostSignalRoutes(
  _req: Request,
  path: string,
  method: string,
  deps: HostSignalRouteDeps = {},
): Promise<Response | null> {
  const match = path.match(/^\/api\/hosts\/([^/]+)\/signals$/);
  if (!(match && method === "GET")) return null;
  const id = match[1];
  if (!urlUUID(id)) return apiError("Invalid host id", "invalid_request");
  const getSession = deps.agentSession ?? (await import("./agents")).agentSession;
  const now = deps.now ? deps.now() : new Date();
  const snapshot = await readHostSignals(id, getSession, now, deps.db);
  return snapshot ? j(snapshot) : apiError("Host not found", "not_found", 404);
}
