import type { SQL } from "bun";
import {
  emptyRedactionSummary,
  mergeRedactionSummaries,
  redactText,
  sanitizeEvidenceText,
  type RedactionSummary,
} from "@opspilot/ai";
import {
  isValidSecuritySrcIp,
  MAX_SECURITY_DETAIL_VALUE_CHARS,
  MAX_SECURITY_RULE_NAME_CHARS,
  MAX_SECURITY_TRIAGE_NOTE_CHARS,
  parseTriageSecurityEventRequest,
  SECURITY_EVENT_CATEGORIES,
  SECURITY_EVENT_SOURCES,
  SECURITY_SEVERITIES,
  SECURITY_TRIAGE_STATUSES,
  type AgentSecurityEventItem,
  type EscalateSecurityEventResponse,
  type SecurityEventCategory,
  type SecurityEventRecord,
  type SecurityEventResponse,
  type SecurityEventSource,
  type SecurityEventsListResponse,
  type SecuritySeverity,
  type SecuritySummaryResponse,
  type SecurityTriageStatus,
  type TriageSecurityEventResponse,
} from "@opspilot/contracts";
import { audit, db } from "./db";
import { apiError, invalid, j, parseJsonBody, urlUUID } from "./http";
import { createIncident } from "./incidents";
import { enqueueHubSecurityAlertNotification } from "./notification-enqueue";
import { getPrivacySettings } from "./privacy";

/**
 * Hub security engine (Stage 1 IDS & Security Monitoring).
 *
 * Two event origins feed `security_events`:
 *  - agents, via opt-in ack-gated `security_events` WS batches (sources
 *    agent_port_drift / agent_fim / ids_fail2ban / ids_crowdsec — the wire parser
 *    rejects any agent claiming `hub_auth`), and
 *  - the Hub itself (`hub_auth`: failed admin logins, login rate-limit trips, invalid
 *    enrollment tokens, failed/revoked agent WS auth).
 *
 * Anti-alert-fatigue rules:
 *  - low/medium events stay in `security_events` ONLY — they never open incidents;
 *  - high/critical events auto-escalate to an incident ONLY when host-scoped
 *    (agent_id IS NOT NULL): `incidents.agent_id` is NOT NULL (migration 001), so
 *    Hub-level events surface through /api/security/events and /api/security/summary
 *    instead of opening incidents — and additionally page operators through
 *    cooldown-deduplicated `security_alert` outbound notifications
 *    (enqueueHubSecurityAlertNotification, fail-safe);
 *  - auth-failure bursts (>= SECURITY_AUTH_FAIL_BURST_THRESHOLD failures within
 *    SECURITY_AUTH_FAIL_BURST_WINDOW_SECONDS from the same src_ip, or same rule_name
 *    when no IP is known) promote low/medium events to high severity (critical is
 *    never downgraded) and persist that effective severity on the stored row;
 *  - auto-escalation is cooldown-deduplicated per (agent_id, source, category,
 *    rule_name): repeats within SECURITY_ESCALATION_COOLDOWN_SECONDS reuse the still-open
 *    incident instead of creating duplicates.
 *
 * Every recording path is fail-safe: a DB glitch in security logging never breaks the
 * auth rejection or ingestion path that produced the event.
 */

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min && value <= max ? Math.trunc(value) : fallback;
}

/** Cooldown seconds for auto-escalation dedup on (agent_id, source, category, rule_name). */
export function securityEscalationCooldownSeconds(): number {
  return envInt("SECURITY_ESCALATION_COOLDOWN_SECONDS", 900, 0, 86_400);
}

/** Auth-failure count within the burst window that promotes an event to high severity. */
export function securityAuthFailBurstThreshold(): number {
  return envInt("SECURITY_AUTH_FAIL_BURST_THRESHOLD", 10, 1, 1_000_000);
}

/** Trailing window for auth-failure burst detection (10 minutes). */
export const SECURITY_AUTH_FAIL_BURST_WINDOW_SECONDS = 600;

/** Stored summary cap (wire max is 500 chars; redaction replacements may expand text). */
const MAX_STORED_SUMMARY_CHARS = 1000;
/** Stored detail string cap (wire max 256 chars; redaction replacements may expand). */
const MAX_STORED_DETAIL_CHARS = MAX_SECURITY_DETAIL_VALUE_CHARS * 2;
/** Incident title cap (matches the manual incident creation bound). */
const MAX_INCIDENT_TITLE_CHARS = 160;

const AGENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A security event ready to persist; hub call sites construct these from trusted constants. */
export type NewSecurityEvent = {
  agentId: string | null;
  source: SecurityEventSource;
  category: SecurityEventCategory;
  severity: SecuritySeverity;
  ruleName: string;
  srcIp: string | null;
  targetService: string | null;
  eventCount: number;
  windowSeconds: number;
  summary: string;
  details: Record<string, string | number | boolean | null>;
  /** Canonical UTC RFC 3339 timestamp. */
  observedAt: string;
};

type StoredSecurityEvent = {
  id: string;
  summary: string;
  details: Record<string, string | number | boolean | null>;
};

/**
 * Records one security event (redacted) and evaluates escalation. Never throws: a
 * failure here must not break the auth/ingest path that produced the event.
 * Returns the new event id, or null when recording failed.
 */
export async function reportSecurityEvent(event: NewSecurityEvent, executor: SQL = db): Promise<string | null> {
  try {
    const stored = await insertSecurityEvent(event, executor);
    if (stored === null) return null;
    await escalateIfNeeded(stored, event, executor);
    return stored.id;
  } catch (error) {
    console.error("security event recording failed", error);
    return null;
  }
}

/** Redacts summary/details per the workspace privacy settings and persists the event. */
async function insertSecurityEvent(event: NewSecurityEvent, executor: SQL): Promise<StoredSecurityEvent | null> {
  const privacy = await getPrivacySettings(executor);
  const options = { redactEmail: privacy.redactPii, redactIp: privacy.redactPii };

  const summaryResult = redactText(sanitizeEvidenceText(event.summary).text, options);
  let detailsSummary: RedactionSummary = emptyRedactionSummary();
  const details: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(event.details)) {
    if (typeof value === "string") {
      const result = redactText(sanitizeEvidenceText(value).text, options);
      details[key] = result.text.slice(0, MAX_STORED_DETAIL_CHARS);
      detailsSummary = mergeRedactionSummaries(detailsSummary, result.summary);
    } else {
      details[key] = value;
    }
  }
  const summary = summaryResult.text.slice(0, MAX_STORED_SUMMARY_CHARS);
  const redactionSummary = mergeRedactionSummaries(summaryResult.summary, detailsSummary);

  const rows = await executor<{ id: string }[]>`INSERT INTO security_events(
      agent_id,source,category,severity,rule_name,src_ip,target_service,event_count,window_seconds,summary,details,redaction_summary,observed_at
    ) VALUES(${event.agentId},${event.source},${event.category},${event.severity},${event.ruleName.slice(0, MAX_SECURITY_RULE_NAME_CHARS)},${event.srcIp},${event.targetService},${event.eventCount},${event.windowSeconds},${summary},${details}::jsonb,${redactionSummary}::jsonb,${event.observedAt})
    RETURNING id`;
  const id = rows[0]?.id;
  return id ? { id, summary, details } : null;
}

/** Applies burst detection, the high/critical host-scoped auto-escalation rule and the Hub-level alert notification hook. */
async function escalateIfNeeded(stored: StoredSecurityEvent, event: NewSecurityEvent, executor: SQL): Promise<void> {
  let severity = event.severity;
  if (event.category === "auth_failure" || event.category === "agent_auth_failure") {
    const burst = await countRecentAuthFailures(event, executor);
    // Promote low/medium bursts to high, but never downgrade an already-critical event.
    if (burst >= securityAuthFailBurstThreshold() && severity !== "critical" && severity !== "high") {
      severity = "high";
    }
  }
  if (severity !== event.severity) {
    await executor`UPDATE security_events SET severity=${severity} WHERE id=${stored.id}`;
  }
  if (severity !== "high" && severity !== "critical") return;
  // Hub-level events (agent_id IS NULL) never auto-open incidents: incidents.agent_id
  // is NOT NULL. Operators still get paged: a cooldown-deduplicated, fail-safe
  // security_alert notification is enqueued for subscribed channels (host-scoped
  // escalations reach channels through createIncident -> enqueueIncidentNotifications,
  // which routes the `security_*` incident category to `security_alert`).
  if (event.agentId === null) {
    const privacy = await getPrivacySettings(executor);
    await enqueueHubSecurityAlertNotification(executor, {
      source: event.source,
      category: event.category,
      ruleName: event.ruleName,
      srcIp: event.srcIp,
      severity,
      summary: stored.summary,
      eventId: stored.id,
      cooldownSeconds: securityEscalationCooldownSeconds(),
      redactPii: privacy.redactPii,
    });
    return;
  }
  await escalateHostSecurityEvent(stored, { ...event, agentId: event.agentId, severity }, executor, true);
}

/** Counts trailing-window auth failures sharing the src_ip (or rule_name when no IP). */
async function countRecentAuthFailures(event: NewSecurityEvent, executor: SQL): Promise<number> {
  const window = SECURITY_AUTH_FAIL_BURST_WINDOW_SECONDS;
  const rows = event.srcIp !== null
    ? await executor<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM security_events
        WHERE category IN ('auth_failure','agent_auth_failure') AND src_ip=${event.srcIp}
          AND created_at > NOW() - make_interval(secs => ${window})`
    : await executor<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM security_events
        WHERE category IN ('auth_failure','agent_auth_failure') AND rule_name=${event.ruleName}
          AND created_at > NOW() - make_interval(secs => ${window})`;
  return rows[0]?.n ?? 0;
}

/**
 * Links a host-scoped event to an incident. With `respectCooldown`, a recent escalated
 * event with the same (agent_id, source, category, rule_name) whose incident is still
 * open is reused (anti-alert-fatigue); otherwise a new incident is created with bounded,
 * already-redacted evidence (source "security_event").
 */
async function escalateHostSecurityEvent(
  stored: StoredSecurityEvent,
  event: NewSecurityEvent & { agentId: string },
  executor: SQL,
  respectCooldown: boolean,
): Promise<string> {
  if (respectCooldown) {
    const cooldown = securityEscalationCooldownSeconds();
    const recent = await executor<{ incident_id: string }[]>`SELECT se.incident_id FROM security_events se
      JOIN incidents i ON i.id = se.incident_id
      WHERE se.agent_id=${event.agentId} AND se.source=${event.source} AND se.category=${event.category}
        AND se.rule_name=${event.ruleName} AND se.incident_id IS NOT NULL
        AND se.created_at > NOW() - make_interval(secs => ${cooldown}) AND i.status='open'
      ORDER BY se.created_at DESC LIMIT 1`;
    const existing = recent[0]?.incident_id;
    if (existing) {
      await executor`UPDATE security_events SET incident_id=${existing} WHERE id=${stored.id} AND incident_id IS NULL`;
      return existing;
    }
  }

  // The title derives from the bounded rule name (never the free-form summary) and is
  // sanitized; evidence content is sanitized + redacted again inside addEvidence.
  const title = sanitizeEvidenceText(`Security: ${event.ruleName} [${event.category}]`).text.slice(0, MAX_INCIDENT_TITLE_CHARS);
  const evidenceText = [
    `security_event source=${event.source} category=${event.category} severity=${event.severity}`,
    `rule=${event.ruleName} count=${event.eventCount} window=${event.windowSeconds}s`,
    event.srcIp !== null ? `src_ip=${event.srcIp}` : null,
    event.targetService !== null ? `target=${event.targetService}` : null,
    `summary=${stored.summary}`,
    `details=${JSON.stringify(stored.details)}`,
  ]
    .filter((part): part is string => part !== null)
    .join("; ");
  const incidentId = await createIncident(
    event.agentId,
    `security_${event.category}`,
    title,
    "security_event",
    evidenceText,
    executor,
  );
  await executor`UPDATE security_events SET incident_id=${incidentId} WHERE id=${stored.id} AND incident_id IS NULL`;
  return incidentId;
}

/** Persists one validated agent batch (bounded to MAX_SECURITY_EVENTS_PER_BATCH by the wire parser). */
export async function recordAgentSecurityEvents(
  agentId: string,
  events: AgentSecurityEventItem[],
  executor: SQL = db,
): Promise<void> {
  for (const item of events) {
    await reportSecurityEvent(
      {
        agentId,
        source: item.source,
        category: item.category,
        severity: item.severity,
        ruleName: item.ruleName,
        srcIp: item.srcIp,
        targetService: item.targetService,
        eventCount: item.eventCount,
        windowSeconds: item.windowSeconds,
        summary: item.summary,
        details: item.details,
        observedAt: item.observedAt,
      },
      executor,
    );
  }
}

/** Input for Hub-originated auth security events (admin login, enrollment, agent WS auth). */
export type HubAuthEventInput = {
  category: "auth_failure" | "agent_auth_failure";
  severity: SecuritySeverity;
  ruleName: string;
  srcIp: string | null;
  summary: string;
  details?: Record<string, string | number | boolean | null>;
};

/** Records a Hub-originated (`hub_auth`) security event; fail-safe, never throws. */
export async function recordHubAuthEvent(input: HubAuthEventInput, executor: SQL = db): Promise<string | null> {
  return await reportSecurityEvent(
    {
      agentId: null,
      source: "hub_auth",
      category: input.category,
      severity: input.severity,
      ruleName: input.ruleName,
      srcIp: input.srcIp,
      targetService: null,
      eventCount: 1,
      windowSeconds: 0,
      summary: input.summary,
      details: input.details ?? {},
      observedAt: new Date().toISOString(),
    },
    executor,
  );
}

/**
 * Records a failed agent WebSocket authentication. When the presented agent id exists,
 * the event is host-scoped and a revoked credential escalates to high severity
 * (`agent_ws_revoked_attempt`); unknown ids stay Hub-level (`agent_ws_auth_failed`).
 * The auth rejection itself is unaffected by any failure here.
 */
export async function recordAgentWsAuthFailure(
  agentIdHeader: string | null,
  srcIp: string | null,
  executor: SQL = db,
): Promise<void> {
  try {
    let agentId: string | null = null;
    let revoked = false;
    if (agentIdHeader !== null && AGENT_ID_PATTERN.test(agentIdHeader)) {
      const rows = await executor<{ revoked_at: Date | null }[]>`SELECT revoked_at FROM agents WHERE id=${agentIdHeader}`;
      if (rows.length) {
        agentId = agentIdHeader;
        revoked = rows[0].revoked_at !== null;
      }
    }
    await reportSecurityEvent(
      {
        agentId,
        source: "hub_auth",
        category: "agent_auth_failure",
        severity: revoked ? "high" : "medium",
        ruleName: revoked ? "agent_ws_revoked_attempt" : "agent_ws_auth_failed",
        srcIp,
        targetService: null,
        eventCount: 1,
        windowSeconds: 0,
        summary: revoked
          ? "Revoked agent attempted WebSocket authentication"
          : "Agent WebSocket authentication failed",
        details: {},
        observedAt: new Date().toISOString(),
      },
      executor,
    );
  } catch (error) {
    console.error("agent ws auth failure recording failed", error);
  }
}

// ---------------------------------------------------------------------------
// Admin HTTP API (mounted behind the shared admin session + CSRF guards)
// ---------------------------------------------------------------------------

type SecurityEventRow = {
  id: string;
  agent_id: string | null;
  source: SecurityEventSource;
  category: SecurityEventCategory;
  severity: SecuritySeverity;
  rule_name: string;
  src_ip: string | null;
  target_service: string | null;
  event_count: number;
  window_seconds: number;
  summary: string;
  details: Record<string, string | number | boolean | null> | string;
  incident_id: string | null;
  triage_status: SecurityTriageStatus;
  triaged_at: Date | null;
  triaged_by: string | null;
  triage_note: string | null;
  observed_at: Date;
  created_at: Date;
};

const SECURITY_EVENT_COLUMNS = `id,agent_id,source,category,severity,rule_name,src_ip,target_service,event_count,window_seconds,summary,details,incident_id,triage_status,triaged_at,triaged_by,triage_note,observed_at,created_at`;

function parseDetails(value: SecurityEventRow["details"]): Record<string, string | number | boolean | null> {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, string | number | boolean | null>;
      }
    } catch {
      // fall through to the empty object
    }
    return {};
  }
  return value;
}

function rowToRecord(row: SecurityEventRow): SecurityEventRecord {
  return {
    id: row.id,
    agent_id: row.agent_id,
    source: row.source,
    category: row.category,
    severity: row.severity,
    rule_name: row.rule_name,
    src_ip: row.src_ip,
    target_service: row.target_service,
    event_count: row.event_count,
    window_seconds: row.window_seconds,
    summary: row.summary,
    details: parseDetails(row.details),
    incident_id: row.incident_id,
    triage_status: row.triage_status,
    triaged_at: row.triaged_at ? row.triaged_at.toISOString() : null,
    triaged_by: row.triaged_by,
    triage_note: row.triage_note,
    observed_at: row.observed_at.toISOString(),
    created_at: row.created_at.toISOString(),
  };
}

function rowToNewEvent(row: SecurityEventRow): NewSecurityEvent & { agentId: string } {
  return {
    agentId: row.agent_id as string,
    source: row.source,
    category: row.category,
    severity: row.severity,
    ruleName: row.rule_name,
    srcIp: row.src_ip,
    targetService: row.target_service,
    eventCount: row.event_count,
    windowSeconds: row.window_seconds,
    summary: row.summary,
    details: parseDetails(row.details),
    observedAt: row.observed_at.toISOString(),
  };
}

/** Integer query param in [min, max]; null when absent (falls back), null-on-invalid otherwise. */
function parseIntParam(raw: string | null, min: number, max: number, fallback: number): number | null {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/** Maximum chars accepted for the `q` rule-name search param. */
const MAX_SECURITY_QUERY_CHARS = 120;

/** Escapes LIKE wildcards so a user-supplied search term matches literally. */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

async function listSecurityEvents(req: Request): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const agentId = params.get("agentId");
  if (agentId !== null && !urlUUID(agentId)) {
    return apiError("agentId must be a UUID", "invalid_request");
  }
  const scope = params.get("scope");
  if (scope !== null && scope !== "hub" && scope !== "host") {
    return apiError("scope must be 'hub' or 'host'", "invalid_request");
  }
  if (scope === "hub" && agentId !== null) {
    return apiError("scope=hub cannot be combined with agentId", "invalid_request");
  }
  const severity = params.get("severity");
  if (severity !== null && !(SECURITY_SEVERITIES as readonly string[]).includes(severity)) {
    return apiError(`severity must be one of ${SECURITY_SEVERITIES.join(",")}`, "invalid_request");
  }
  const source = params.get("source");
  if (source !== null && !(SECURITY_EVENT_SOURCES as readonly string[]).includes(source)) {
    return apiError(`source must be one of ${SECURITY_EVENT_SOURCES.join(",")}`, "invalid_request");
  }
  const category = params.get("category");
  if (category !== null && !(SECURITY_EVENT_CATEGORIES as readonly string[]).includes(category)) {
    return apiError(`category must be one of ${SECURITY_EVENT_CATEGORIES.join(",")}`, "invalid_request");
  }
  const triageStatus = params.get("triageStatus");
  if (triageStatus !== null && !(SECURITY_TRIAGE_STATUSES as readonly string[]).includes(triageStatus)) {
    return apiError(`triageStatus must be one of ${SECURITY_TRIAGE_STATUSES.join(",")}`, "invalid_request");
  }
  const srcIp = params.get("srcIp");
  if (srcIp !== null && !isValidSecuritySrcIp(srcIp)) {
    return apiError("srcIp must be a plain IPv4 or IPv6 address", "invalid_request");
  }
  const q = params.get("q");
  let searchPattern: string | null = null;
  if (q !== null) {
    const trimmed = q.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_SECURITY_QUERY_CHARS) {
      return apiError(`q must be between 1 and ${MAX_SECURITY_QUERY_CHARS} characters`, "invalid_request");
    }
    searchPattern = `%${escapeLikePattern(trimmed)}%`;
  }
  const escalatedRaw = params.get("escalated");
  if (escalatedRaw !== null && escalatedRaw !== "true" && escalatedRaw !== "false") {
    return apiError("escalated must be 'true' or 'false'", "invalid_request");
  }
  const limit = parseIntParam(params.get("limit"), 1, 200, 50);
  if (limit === null) return apiError("limit must be an integer between 1 and 200", "invalid_request");
  const offset = parseIntParam(params.get("offset"), 0, Number.MAX_SAFE_INTEGER, 0);
  if (offset === null) return apiError("offset must be a non-negative integer", "invalid_request");

  // Filters are strictly validated above; every value stays bound as a SQL parameter.
  // The WHERE clause is inlined in both statements (bun SQL interpolations bind values,
  // they never splice raw fragments). scope=hub filters agent_id IS NULL; scope=host
  // filters agent_id IS NOT NULL — expressed as bound-parameter comparisons so no SQL
  // fragment is ever interpolated. The q search uses a parameterized ILIKE with escaped
  // %/_ wildcards so user input matches literally.
  const [countRows, rows] = await Promise.all([
    db<{ count: string }[]>`SELECT COUNT(*)::text AS count FROM security_events
      WHERE (${agentId}::text IS NULL OR agent_id=${agentId})
        AND (${scope}::text IS NULL OR (${scope}::text = 'hub' AND agent_id IS NULL) OR (${scope}::text = 'host' AND agent_id IS NOT NULL))
        AND (${severity}::text IS NULL OR severity=${severity})
        AND (${source}::text IS NULL OR source=${source})
        AND (${category}::text IS NULL OR category=${category})
        AND (${triageStatus}::text IS NULL OR triage_status=${triageStatus})
        AND (${srcIp}::text IS NULL OR src_ip=${srcIp})
        AND (${searchPattern}::text IS NULL OR rule_name ILIKE ${searchPattern})
        AND (${escalatedRaw}::text IS NULL OR (incident_id IS NOT NULL)::text=${escalatedRaw})`,
    db<SecurityEventRow[]>`SELECT ${db.unsafe(SECURITY_EVENT_COLUMNS)} FROM security_events
      WHERE (${agentId}::text IS NULL OR agent_id=${agentId})
        AND (${scope}::text IS NULL OR (${scope}::text = 'hub' AND agent_id IS NULL) OR (${scope}::text = 'host' AND agent_id IS NOT NULL))
        AND (${severity}::text IS NULL OR severity=${severity})
        AND (${source}::text IS NULL OR source=${source})
        AND (${category}::text IS NULL OR category=${category})
        AND (${triageStatus}::text IS NULL OR triage_status=${triageStatus})
        AND (${srcIp}::text IS NULL OR src_ip=${srcIp})
        AND (${searchPattern}::text IS NULL OR rule_name ILIKE ${searchPattern})
        AND (${escalatedRaw}::text IS NULL OR (incident_id IS NOT NULL)::text=${escalatedRaw})
      ORDER BY observed_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`,
  ]);
  const response: SecurityEventsListResponse = {
    events: rows.map(rowToRecord),
    total: Number(countRows[0]?.count ?? 0),
    limit,
    offset,
  };
  return j(response);
}

async function securitySummary(req: Request): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const hours = parseIntParam(params.get("hours"), 1, 720, 24);
  if (hours === null) return apiError("hours must be an integer between 1 and 720", "invalid_request");
  const agentId = params.get("agentId");
  if (agentId !== null && !urlUUID(agentId)) {
    return apiError("agentId must be a UUID", "invalid_request");
  }

  const [totals] = await db<
    {
      total: number;
      escalated: number;
      low: number;
      medium: number;
      high: number;
      critical: number;
      triage_open: number;
      triage_acknowledged: number;
      triage_dismissed: number;
    }[]
  >`SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE incident_id IS NOT NULL)::int AS escalated,
      COUNT(*) FILTER (WHERE severity='low')::int AS low,
      COUNT(*) FILTER (WHERE severity='medium')::int AS medium,
      COUNT(*) FILTER (WHERE severity='high')::int AS high,
      COUNT(*) FILTER (WHERE severity='critical')::int AS critical,
      COUNT(*) FILTER (WHERE triage_status='open')::int AS triage_open,
      COUNT(*) FILTER (WHERE triage_status='acknowledged')::int AS triage_acknowledged,
      COUNT(*) FILTER (WHERE triage_status='dismissed')::int AS triage_dismissed
    FROM security_events
    WHERE observed_at > NOW() - make_interval(hours => ${hours})
      AND (${agentId}::text IS NULL OR agent_id=${agentId})`;
  const sourceRows = await db<{ source: SecurityEventSource; n: number }[]>`SELECT source, COUNT(*)::int AS n
    FROM security_events
    WHERE observed_at > NOW() - make_interval(hours => ${hours})
      AND (${agentId}::text IS NULL OR agent_id=${agentId})
    GROUP BY source`;
  const categoryRows = await db<{ category: SecurityEventCategory; n: number }[]>`SELECT category, COUNT(*)::int AS n
    FROM security_events
    WHERE observed_at > NOW() - make_interval(hours => ${hours})
      AND (${agentId}::text IS NULL OR agent_id=${agentId})
    GROUP BY category ORDER BY n DESC, category ASC LIMIT 5`;

  const bySource = Object.fromEntries(SECURITY_EVENT_SOURCES.map((name) => [name, 0])) as Record<SecurityEventSource, number>;
  for (const row of sourceRows) bySource[row.source] = row.n;
  const response: SecuritySummaryResponse = {
    window_hours: hours,
    total: totals?.total ?? 0,
    escalated: totals?.escalated ?? 0,
    by_severity: {
      low: totals?.low ?? 0,
      medium: totals?.medium ?? 0,
      high: totals?.high ?? 0,
      critical: totals?.critical ?? 0,
    },
    by_source: bySource,
    by_triage: {
      open: totals?.triage_open ?? 0,
      acknowledged: totals?.triage_acknowledged ?? 0,
      dismissed: totals?.triage_dismissed ?? 0,
    },
    top_categories: categoryRows.map((row) => ({ category: row.category, count: row.n })),
  };
  return j(response);
}

async function escalateSecurityEventRoute(id: string): Promise<Response> {
  if (!urlUUID(id)) return invalid("Invalid security event id");
  try {
    const outcome = await db.begin(async (tx): Promise<
      | { kind: "not_found" }
      | { kind: "not_escalatable" }
      | { kind: "existing"; id: string; incidentId: string }
      | { kind: "created"; id: string; incidentId: string }
    > => {
      const rows = await tx<SecurityEventRow[]>`SELECT
          id,agent_id,source,category,severity,rule_name,src_ip,target_service,event_count,window_seconds,summary,details,incident_id,triage_status,triaged_at,triaged_by,triage_note,observed_at,created_at
        FROM security_events WHERE id=${id} FOR UPDATE`;
      const row = rows[0];
      if (!row) return { kind: "not_found" };
      if (row.incident_id !== null) {
        // Idempotent: an already-escalated event returns its existing incident.
        return { kind: "existing", id: row.id, incidentId: row.incident_id };
      }
      if (row.agent_id === null) {
        return { kind: "not_escalatable" };
      }
      const stored: StoredSecurityEvent = { id: row.id, summary: row.summary, details: parseDetails(row.details) };
      const incidentId = await escalateHostSecurityEvent(stored, rowToNewEvent(row), tx, false);
      return { kind: "created", id: row.id, incidentId };
    });

    if (outcome.kind === "not_found") return invalid("Security event not found", 404);
    if (outcome.kind === "not_escalatable") {
      return apiError(
        "Hub-level security events cannot be escalated to a host incident (incidents require an agent)",
        "not_escalatable",
        400,
      );
    }
    if (outcome.kind === "existing") {
      const response: EscalateSecurityEventResponse = {
        ok: true,
        id: outcome.id,
        incident_id: outcome.incidentId,
        created: false,
      };
      return j(response);
    }
    const response: EscalateSecurityEventResponse = {
      ok: true,
      id: outcome.id,
      incident_id: outcome.incidentId,
      created: true,
    };
    return j(response, 201);
  } catch (error) {
    console.error("security event escalation failed", error);
    return apiError("Escalation failed", "internal_error", 500);
  }
}

/**
 * `POST /api/security/events/:id/triage` — records a human triage decision on one
 * measured security event. The update and its non-secret `audit_events` row are
 * atomic (`SELECT ... FOR UPDATE` + `audit(..., tx)` inside `db.begin`):
 * acknowledging/dismissing stamps triaged_at=NOW() and triaged_by='admin';
 * reopening to 'open' clears both back to NULL. An optional note is sanitized,
 * redacted per the workspace privacy settings, trimmed, and capped at
 * MAX_SECURITY_TRIAGE_NOTE_CHARS (stored as NULL if nothing remains after
 * sanitization). The audit row (`security.event_triaged`) records
 * { eventId, previousStatus, status, hasNote } — never the raw note content.
 */
async function triageSecurityEventRoute(req: Request, id: string): Promise<Response> {
  if (!urlUUID(id)) return invalid("Invalid security event id");
  const parsedBody = await parseJsonBody(req);
  if (parsedBody instanceof Response) return parsedBody;
  const triage = parseTriageSecurityEventRequest(parsedBody);
  if (triage === null) {
    return apiError(
      `Body must be { status: ${SECURITY_TRIAGE_STATUSES.join("|")}, note?: string<=${MAX_SECURITY_TRIAGE_NOTE_CHARS} }`,
      "invalid_request",
    );
  }

  try {
    const outcome = await db.begin(async (tx): Promise<
      | { kind: "not_found" }
      | { kind: "updated"; triagedAt: Date | null; triagedBy: string | null; storedNote: string | null }
    > => {
      const rows = await tx<{ triage_status: SecurityTriageStatus }[]>`
        SELECT triage_status FROM security_events WHERE id=${id} FOR UPDATE`;
      const row = rows[0];
      if (!row) return { kind: "not_found" };
      const previousStatus = row.triage_status;

      // Sanitize + redact the optional note per workspace privacy settings before storage.
      // Trim after sanitization/slicing so control/ANSI-only notes normalize to null.
      let storedNote: string | null = null;
      if (triage.note !== undefined) {
        const privacy = await getPrivacySettings(tx);
        const options = { redactEmail: privacy.redactPii, redactIp: privacy.redactPii };
        const cleaned = redactText(sanitizeEvidenceText(triage.note).text, options).text
          .trim()
          .slice(0, MAX_SECURITY_TRIAGE_NOTE_CHARS)
          .trim();
        storedNote = cleaned.length > 0 ? cleaned : null;
      }

      let triagedAt: Date | null = null;
      let triagedBy: string | null = null;
      if (triage.status === "open") {
        await tx`UPDATE security_events
          SET triage_status='open', triaged_at=NULL, triaged_by=NULL, triage_note=${storedNote}
          WHERE id=${id}`;
      } else {
        const updated = await tx<{ triaged_at: Date; triaged_by: string }[]>`
          UPDATE security_events
          SET triage_status=${triage.status}, triaged_at=NOW(), triaged_by='admin', triage_note=${storedNote}
          WHERE id=${id}
          RETURNING triaged_at, triaged_by`;
        triagedAt = updated[0]?.triaged_at ?? null;
        triagedBy = updated[0]?.triaged_by ?? null;
      }

      // Non-secret audit row in the same transaction: never the raw note content.
      await audit(
        "security.event_triaged",
        id,
        {
          eventId: id,
          previousStatus,
          status: triage.status,
          hasNote: storedNote !== null,
        },
        tx,
      );

      return { kind: "updated", triagedAt, triagedBy, storedNote };
    });

    if (outcome.kind === "not_found") return invalid("Security event not found", 404);

    const response: TriageSecurityEventResponse = {
      ok: true,
      id,
      triage_status: triage.status,
      triaged_at: outcome.triagedAt ? outcome.triagedAt.toISOString() : null,
      triaged_by: outcome.triagedBy,
      triage_note: outcome.storedNote,
    };
    return j(response);
  } catch (error) {
    console.error("security event triage failed", error);
    return apiError("Triage failed", "internal_error", 500);
  }
}

async function getSecurityEventRoute(id: string): Promise<Response> {
  if (!urlUUID(id)) return invalid("Invalid security event id");
  const rows = await db<SecurityEventRow[]>`SELECT ${db.unsafe(SECURITY_EVENT_COLUMNS)} FROM security_events WHERE id=${id}`;
  if (!rows.length) return invalid("Security event not found", 404);
  const response: SecurityEventResponse = { event: rowToRecord(rows[0]) };
  return j(response);
}

/** Security admin HTTP. Called only behind the admin auth and CSRF guards. */
export async function securityRoutes(req: Request, path: string, method: string): Promise<Response | null> {
  if (path === "/api/security/events" && method === "GET") return listSecurityEvents(req);
  if (path === "/api/security/summary" && method === "GET") return securitySummary(req);
  const detail = path.match(/^\/api\/security\/events\/([^/]+)$/);
  if (detail && method === "GET") return getSecurityEventRoute(detail[1]);
  const escalate = path.match(/^\/api\/security\/events\/([^/]+)\/escalate$/);
  if (escalate && method === "POST") return escalateSecurityEventRoute(escalate[1]);
  const triage = path.match(/^\/api\/security\/events\/([^/]+)\/triage$/);
  if (triage && method === "POST") return triageSecurityEventRoute(req, triage[1]);
  return null;
}
