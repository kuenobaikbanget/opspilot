import type { SQL } from "bun";
import type { AlertCondition, Host, HostMetric, HostThresholds } from "@opspilot/contracts";
import { parseThresholdsUpdate } from "@opspilot/contracts";
import {
  escapeLike,
  LIST_MAX_LIMIT,
  parseHostListQuery,
  type HostListPage,
  type HostWithLifecycle,
} from "@opspilot/contracts/host-lifecycle";
import { agentOnline, connectedAgentCount } from "./agents";
import { audit, db } from "./db";
import { apiError, invalid, j, jsonBody, urlUUID } from "./http";
import { effectiveThresholds, hostThresholds } from "./incidents";

type HostRow = Omit<Host, "status" | "last_seen_at" | "created_at" | "sampled_at"> & {
  last_seen_at: Date | null;
  created_at: Date;
  sampled_at: Date | null;
  revoked_at: Date | null;
  last_rotated_at: Date | null;
};

type HostMetricRow = Omit<HostMetric, "sampled_at"> & { sampled_at: Date };

function resetAlertConditions(tx: SQL, hostId: string) {
  return tx`UPDATE alert_conditions SET state='ok',consecutive=0,cooldown_until=NULL,incident_id=NULL,updated_at=NOW() WHERE agent_id=${hostId}`;
}

/** Host list, metric history, and threshold routes. DELETE /api/hosts/:id stays in host-lifecycle.ts. */
export async function hostRoutes(req: Request, path: string, method: string): Promise<Response | null> {
  if (path === "/api/hosts" && method === "GET") return hostList(req);

  const metrics = path.match(/^\/api\/hosts\/([^/]+)\/metrics$/);
  if (metrics && method === "GET") return metricHistory(req, metrics[1]);

  const thresholds = path.match(/^\/api\/hosts\/([^/]+)\/thresholds$/);
  if (thresholds) return thresholdRoutes(req, thresholds[1], method);

  return null;
}

async function hostList(req: Request): Promise<Response> {
  const query = parseHostListQuery(new URL(req.url).searchParams);
  if (!query) {
    return apiError(`limit must be an integer between 1 and ${LIST_MAX_LIMIT}, offset a non-negative integer, q at most 100 characters`, "invalid_request");
  }
  const { limit, offset, q } = query;
  const like = q === null ? null : `%${escapeLike(q)}%`;
  const [countRows, rows] = await Promise.all([
    db<{ count: string }[]>`SELECT COUNT(*)::text AS count FROM agents WHERE (${like}::text IS NULL OR hostname ILIKE ${like} ESCAPE '\\')`,
    db<HostRow[]>`SELECT a.id,a.hostname,a.version,a.protocol_version,a.capabilities,a.last_seen_at,a.created_at,a.revoked_at,a.last_rotated_at, m.cpu_percent,m.memory_percent,m.disk_percent, m.sampled_at
      FROM agents a LEFT JOIN LATERAL (SELECT cpu_percent,memory_percent,disk_percent,sampled_at FROM metric_samples WHERE agent_id=a.id ORDER BY sampled_at DESC LIMIT 1) m ON true
      WHERE (${like}::text IS NULL OR a.hostname ILIKE ${like} ESCAPE '\\')
      ORDER BY a.created_at DESC,a.id LIMIT ${limit} OFFSET ${offset}`,
  ]);
  const hosts: HostWithLifecycle[] = rows.map((row) => ({
    ...row,
    status: agentOnline(row.id) ? "online" : "offline",
    last_seen_at: row.last_seen_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
    sampled_at: row.sampled_at?.toISOString() ?? null,
    revoked_at: row.revoked_at?.toISOString() ?? null,
    last_rotated_at: row.last_rotated_at?.toISOString() ?? null,
  }));
  const total = Number(countRows[0]?.count ?? 0);
  const result: HostListPage = {
    hosts,
    total,
    online: connectedAgentCount(),
    limit,
    observed_at: new Date().toISOString(),
    stale_after_seconds: 60,
    thresholds: hostThresholds(),
    offset,
    has_more: offset + rows.length < total,
  };
  return j(result);
}

async function metricHistory(req: Request, hostId: string): Promise<Response> {
  if (!urlUUID(hostId)) return invalid("Invalid host id");
  const host = await db<{ id: string }[]>`SELECT id FROM agents WHERE id=${hostId}`;
  if (!host.length) return invalid("Host not found", 404);

  const params = new URL(req.url).searchParams;
  const resolutionParam = params.get("resolution") ?? "auto";
  if (!["auto", "raw", "hourly"].includes(resolutionParam)) {
    return invalid("resolution must be auto, raw or hourly");
  }
  let limit = 120;
  const limitParam = params.get("limit");
  if (limitParam !== null) {
    const parsed = Number(limitParam);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 2000) {
      return invalid("limit must be an integer between 1 and 2000");
    }
    limit = parsed;
  }
  const fromParam = params.get("from");
  const toParam = params.get("to");
  let from: Date | null = null;
  let to: Date | null = null;
  if (fromParam !== null || toParam !== null) {
    const fromMs = fromParam === null ? NaN : Date.parse(fromParam);
    const toMs = toParam === null ? NaN : Date.parse(toParam);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
      return invalid("from and to must be ISO timestamps with from before to");
    }
    if (toMs - fromMs > 366 * 86_400_000) {
      return invalid("range too large (max 366 days)");
    }
    from = new Date(fromMs);
    to = new Date(toMs);
  }
  const rawRetentionHours = (() => {
    const value = Number(process.env.METRIC_RAW_RETENTION_HOURS || 168);
    return Number.isFinite(value) && value >= 1 && value <= 8760 ? value : 168;
  })();
  const resolution =
    resolutionParam === "auto"
      ? from && to && to.getTime() - from.getTime() > rawRetentionHours * 3_600_000
        ? "hourly"
        : "raw"
      : resolutionParam;

  const rows = resolution === "hourly"
    ? await db<HostMetricRow[]>`SELECT hour AS sampled_at,
        cpu_avg AS cpu_percent, memory_avg AS memory_percent, disk_avg AS disk_percent,
        network_rx_bytes::double precision AS network_rx_bytes, network_tx_bytes::double precision AS network_tx_bytes
        FROM metric_samples_hourly
        WHERE agent_id=${hostId}
          AND (${from}::timestamptz IS NULL OR hour >= date_trunc('hour', ${from}::timestamptz))
          AND (${to}::timestamptz IS NULL OR hour < ${to}::timestamptz)
        ORDER BY hour DESC LIMIT ${limit}`
    : await db<HostMetricRow[]>`SELECT sampled_at,cpu_percent,memory_percent,disk_percent,network_rx_bytes::double precision AS network_rx_bytes,network_tx_bytes::double precision AS network_tx_bytes
        FROM metric_samples
        WHERE agent_id=${hostId}
          AND (${from}::timestamptz IS NULL OR sampled_at >= ${from}::timestamptz)
          AND (${to}::timestamptz IS NULL OR sampled_at < ${to}::timestamptz)
        ORDER BY sampled_at DESC LIMIT ${limit}`;
  const metrics: HostMetric[] = rows.map((row) => ({
    ...row,
    sampled_at: row.sampled_at.toISOString(),
  }));
  return j(metrics);
}

async function thresholdRoutes(req: Request, hostId: string, method: string): Promise<Response> {
  if (!urlUUID(hostId)) return invalid("Invalid host id");
  const host = await db<{ id: string }[]>`SELECT id FROM agents WHERE id=${hostId}`;
  if (!host.length) return invalid("Host not found", 404);

  if (method === "GET") {
    const thresholds = await effectiveThresholds(hostId);
    const conditions = await db<(Omit<AlertCondition, "cooldown_until" | "updated_at"> & {
      cooldown_until: Date | null;
      updated_at: Date;
    })[]>`SELECT agent_id,metric,state,consecutive,cooldown_until,incident_id,updated_at FROM alert_conditions WHERE agent_id=${hostId} ORDER BY metric`;
    const override = await db<{ agent_id: string }[]>`SELECT agent_id FROM alert_thresholds WHERE agent_id=${hostId}`;
    return j({
      thresholds,
      conditions: conditions.map((row) => ({
        ...row,
        cooldown_until: row.cooldown_until?.toISOString() ?? null,
        updated_at: row.updated_at.toISOString(),
      })),
      defaults: hostThresholds(),
      overridden: override.length > 0,
    });
  }

  if (method === "PUT") {
    const data = await jsonBody(req);
    const update = parseThresholdsUpdate(data);
    if (!update) return apiError("Thresholds must be null or finite numbers in 0-100", "invalid_request");
    const thresholds = await effectiveThresholds(hostId);
    const next: HostThresholds = {
      cpu_percent: "cpu_percent" in update ? update.cpu_percent! : thresholds.cpu_percent,
      memory_percent: "memory_percent" in update ? update.memory_percent! : thresholds.memory_percent,
      disk_percent: "disk_percent" in update ? update.disk_percent! : thresholds.disk_percent,
    };
    await db.begin(async (tx) => {
      await tx`INSERT INTO alert_thresholds(agent_id,cpu_percent,memory_percent,disk_percent,updated_at)
        VALUES(${hostId},${next.cpu_percent},${next.memory_percent},${next.disk_percent},NOW())
        ON CONFLICT (agent_id) DO UPDATE SET
          cpu_percent=excluded.cpu_percent,memory_percent=excluded.memory_percent,
          disk_percent=excluded.disk_percent,updated_at=NOW()`;
      await resetAlertConditions(tx, hostId);
    });
    await audit("thresholds.updated", hostId, { thresholds: next });
    return j({ thresholds: next });
  }

  if (method === "DELETE") {
    await db.begin(async (tx) => {
      await tx`DELETE FROM alert_thresholds WHERE agent_id=${hostId}`;
      await resetAlertConditions(tx, hostId);
    });
    await audit("thresholds.reset", hostId);
    return j({ thresholds: await effectiveThresholds(hostId) });
  }

  return invalid("Method not allowed", 405);
}
