import type { SQL } from "bun";
import {
  ALLOWED_TOOLS,
  CHAT_DB_READ_TOOLS,
  CHAT_READ_ONLY_TOOLS,
  SECURITY_EVENT_SOURCES,
  SECURITY_SEVERITIES,
  SKILL_SLUG_PATTERN,
  isChatReadOnlyTool,
  type ChatCitation,
  type ChatReadOnlyTool,
  type DiagnosticTool,
  type SecurityEventCategory,
  type SecurityEventSource,
  type SecuritySeverity,
} from "@opspilot/contracts";
import { redact } from "@opspilot/ai";
import { searchIncidentMemories } from "./memory-retrieval";

/**
 * Phase 2B AI Assistant: the read-only chat tool registry and executor.
 *
 * Safety invariants (mirrors AGENTS.md):
 * - There is NO generic remote shell execution tool. The only callable tools are
 *   the enumerated entries of {@link CHAT_READ_ONLY_TOOLS}: ten read-only Hub DB
 *   tools plus the eight existing agent diagnostic tools from {@link ALLOWED_TOOLS}.
 * - Live agent diagnostics are opt-in per thread (`allowLiveAgentChecks`) and fail
 *   closed when disabled: the injected `runAgentDiagnostic` is never invoked.
 * - Every argument is validated locally before any query or dispatch: UUIDs, integer
 *   limits, slug and service-name patterns. Unknown tool names and unknown argument
 *   keys are rejected, never passed through.
 * - Live diagnostic output is bounded by a 5s timeout, redacted via `redact` from
 *   `@opspilot/ai` and capped at {@link MAX_TOOL_OUTPUT_CHARS} characters.
 * - All SQL goes through the injected `SQL` executor (same pattern as privacy.ts and
 *   skills.ts); this module never imports the Hub DB singleton.
 * - Every invocation writes a non-secret audit event (`assistant.chat_tool_called`;
 *   rejections write `assistant.chat_tool_rejected`). Audit payloads carry tool name,
 *   ok flag, duration and validated IDs only — never raw log content or secrets.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Context for one tool execution: injected SQL executor plus the thread's gates. */
export type ChatToolContext = {
  db: SQL;
  allowLiveAgentChecks: boolean;
  threadId?: string;
  actor?: string;
  /** Injected dispatcher for live agent diagnostics; absent means unavailable. */
  runAgentDiagnostic?: (
    hostId: string,
    tool: DiagnosticTool,
    service?: string,
  ) => Promise<{ ok: boolean; content: string }>;
};

export type ChatToolCall = {
  name: string;
  arguments: Record<string, unknown>;
};

export type ChatToolResult = {
  ok: boolean;
  tool: string;
  summary: string;
  output: string;
  citations: ChatCitation[];
  skillLoaded?: { slug: string; title: string };
  durationMs: number;
  errorCode?: string;
};

/** One JSON-schema tool definition exposed to the chat model. */
export type ChatToolDefinition = {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: false;
  };
};

// ---------------------------------------------------------------------------
// Bounds & validation patterns
// ---------------------------------------------------------------------------

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Systemd unit / docker container style names: no spaces, no shell metacharacters. */
const SERVICE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@/-]{0,79}$/;

const LIMITS = {
  list_hosts: { max: 50, fallback: 20 },
  get_host_telemetry: { max: 50, fallback: 20 },
  list_active_alerts: { max: 30, fallback: 10 },
  get_recent_drift: { max: 20, fallback: 10 },
  search_incident_memory: { max: 5, fallback: 3 },
  list_security_events: { max: 30, fallback: 10 },
} as const;

/** Hard cap for any tool output string (live diagnostics and DB JSON alike). */
export const MAX_TOOL_OUTPUT_CHARS = 8000;
/** Deadline for one live agent diagnostic call. */
export const LIVE_TOOL_TIMEOUT_MS = 5000;
/** Evidence rows returned by get_incident_detail. */
const EVIDENCE_ROWS_MAX = 20;
/** Per-row evidence content cap after redaction. */
const EVIDENCE_CONTENT_MAX = 2000;
const QUERY_MAX_CHARS = 500;

/** Tools that require a validated `service` argument. */
const SERVICE_REQUIRED_TOOLS = new Set<string>(["service_status", "recent_logs", "docker_logs"]);

// ---------------------------------------------------------------------------
// Tool definitions (JSON schema)
// ---------------------------------------------------------------------------

const HOST_ID_PARAM: Record<string, unknown> = {
  type: "string",
  format: "uuid",
  description: "Enrolled agent (host) UUID from the agents table.",
};

const LIMIT_PARAM = (max: number, description: string): Record<string, unknown> => ({
  type: "integer",
  minimum: 1,
  maximum: max,
  description,
});

const SERVICE_PARAM: Record<string, unknown> = {
  type: "string",
  pattern: SERVICE_NAME_PATTERN.source,
  maxLength: 80,
  description: "Systemd unit or docker container name, e.g. nginx.service or web-1. Required for service_status, recent_logs and docker_logs.",
};

/**
 * The full read-only tool registry: 10 DB read tools + 8 live agent diagnostic tools.
 * Order matches CHAT_READ_ONLY_TOOLS (DB tools first, then ALLOWED_TOOLS).
 */
export const CHAT_TOOL_DEFINITIONS: ChatToolDefinition[] = [
  {
    name: "list_hosts",
    description:
      "List enrolled agents (hosts) with id, hostname, persisted status, last_seen_at and the latest measured CPU/RAM/disk sample. Read-only, bounded by limit.",
    parameters: {
      type: "object",
      properties: { limit: LIMIT_PARAM(50, `Maximum hosts to return (1-50).`) },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "get_host_telemetry",
    description: "Recent metric_samples rows (cpu/memory/disk/network/uptime) for one host, newest first. Read-only.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM, limit: LIMIT_PARAM(50, "Maximum samples to return (1-50).") },
      required: ["hostId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_host_signals",
    description: "Latest persisted host_signals snapshot (load, os, mounts, interfaces) for one host. Read-only.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM },
      required: ["hostId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_active_alerts",
    description: "Open incidents and non-ok alert_conditions (breaching/breached/cooldown), optionally scoped to one host. Read-only.",
    parameters: {
      type: "object",
      properties: {
        hostId: { ...HOST_ID_PARAM, description: "Optional host UUID to scope the result." },
        limit: LIMIT_PARAM(30, "Maximum rows per section (1-30)."),
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "get_recent_drift",
    description:
      "Recent config drift entries (config_snapshots with a previous baseline) newest first, optionally scoped to one host. Never returns unredacted file content. Read-only.",
    parameters: {
      type: "object",
      properties: {
        hostId: { ...HOST_ID_PARAM, description: "Optional host UUID to scope the result." },
        limit: LIMIT_PARAM(20, "Maximum drift entries (1-20)."),
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "search_incident_memory",
    description: "Search human-confirmed incident resolutions (incident_memory) with bounded full-text search. Only human-confirmed resolutions, never AI hypotheses.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: QUERY_MAX_CHARS, description: "Free-text search over confirmed incident resolutions (1-500 chars)." },
        limit: LIMIT_PARAM(5, "Maximum memories to return (1-5)."),
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_incident_detail",
    description: "One incident by UUID with a bounded set of its evidence rows and the latest investigation hypothesis. Read-only.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "string", format: "uuid", description: "Incident UUID from the incidents table." },
      },
      required: ["incidentId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_security_events",
    description:
      "Recent MEASURED security events (security_events: IDS adapter, opt-in agent collector and Hub auth signals) newest first, optionally filtered by host, severity or source. Read-only. These are detector outputs, not AI hypotheses or confirmed incidents.",
    parameters: {
      type: "object",
      properties: {
        hostId: { ...HOST_ID_PARAM, description: "Optional host UUID to scope the result (Hub-level hub_auth events have no host)." },
        severity: {
          type: "string",
          enum: [...SECURITY_SEVERITIES],
          description: `Optional severity filter: ${SECURITY_SEVERITIES.join(", ")}.`,
        },
        source: {
          type: "string",
          enum: [...SECURITY_EVENT_SOURCES],
          description: `Optional source filter: ${SECURITY_EVENT_SOURCES.join(", ")}.`,
        },
        limit: LIMIT_PARAM(30, "Maximum events to return (1-30, default 10)."),
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "get_security_summary",
    description:
      "Counts of MEASURED security events over a trailing window (default 24h): totals by severity and source, top categories, and how many escalated to incidents. Read-only.",
    parameters: {
      type: "object",
      properties: {
        hours: {
          type: "integer",
          minimum: 1,
          maximum: 720,
          description: "Trailing window in hours (1-720, default 24).",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "load_skill",
    description: "Load the Markdown playbook (contentMd) of one ENABLED skill by slug from ai_skills. Disabled or unknown slugs are rejected.",
    parameters: {
      type: "object",
      properties: {
        slug: { type: "string", pattern: SKILL_SLUG_PATTERN.source, description: "Skill slug, ^[a-z0-9][a-z0-9-]{1,63}$." },
      },
      required: ["slug"],
      additionalProperties: false,
    },
  },
  {
    name: "service_status",
    description: "Live read-only check: systemd unit active state on the host. Requires the thread to allow live agent checks.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM, service: SERVICE_PARAM },
      required: ["hostId", "service"],
      additionalProperties: false,
    },
  },
  {
    name: "listening_ports",
    description: "Live read-only check: listening TCP/UDP ports on the host. Requires the thread to allow live agent checks.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM },
      required: ["hostId"],
      additionalProperties: false,
    },
  },
  {
    name: "docker_status",
    description: "Live read-only check: docker container status on the host. Requires the thread to allow live agent checks.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM },
      required: ["hostId"],
      additionalProperties: false,
    },
  },
  {
    name: "disk_usage",
    description: "Live read-only check: disk usage per mount on the host. Requires the thread to allow live agent checks.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM },
      required: ["hostId"],
      additionalProperties: false,
    },
  },
  {
    name: "recent_logs",
    description: "Live read-only check: recent journalctl lines for one systemd unit. Requires the thread to allow live agent checks.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM, service: SERVICE_PARAM },
      required: ["hostId", "service"],
      additionalProperties: false,
    },
  },
  {
    name: "top_processes",
    description: "Live read-only check: top processes by resource usage on the host. Requires the thread to allow live agent checks.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM },
      required: ["hostId"],
      additionalProperties: false,
    },
  },
  {
    name: "oom_events",
    description: "Live read-only check: recent kernel OOM kill events on the host. Requires the thread to allow live agent checks.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM },
      required: ["hostId"],
      additionalProperties: false,
    },
  },
  {
    name: "docker_logs",
    description: "Live read-only check: recent logs of one docker container. Requires the thread to allow live agent checks.",
    parameters: {
      type: "object",
      properties: { hostId: HOST_ID_PARAM, service: SERVICE_PARAM },
      required: ["hostId", "service"],
      additionalProperties: false,
    },
  },
];

/**
 * Tool definitions for one chat thread: only the 10 DB read tools when
 * `allowLiveAgentChecks` is false, all 18 read-only tools when true.
 */
export function getToolDefinitionsForThread(allowLiveAgentChecks: boolean): ChatToolDefinition[] {
  if (allowLiveAgentChecks) return CHAT_TOOL_DEFINITIONS;
  return CHAT_TOOL_DEFINITIONS.filter((definition) =>
    (CHAT_DB_READ_TOOLS as readonly string[]).includes(definition.name),
  );
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

type ToolOutcome =
  | { ok: true; summary: string; output: string; citations: ChatCitation[]; skillLoaded?: { slug: string; title: string } }
  | { ok: false; errorCode: string; summary: string; output?: string; citations?: ChatCitation[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Redacts and hard-caps a tool output string; truncation is marked, never silent. */
function boundOutput(text: string, max = MAX_TOOL_OUTPUT_CHARS): string {
  const clean = redact(text);
  if (clean.length <= max) return clean;
  const note = `\n… [truncated ${clean.length - max} chars]`;
  return clean.slice(0, max) + note;
}

function parseLimit(value: unknown, max: number, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) return null;
  return value;
}

function parseUuidArg(value: unknown): string | null {
  return typeof value === "string" && UUID_PATTERN.test(value) ? value.toLowerCase() : null;
}

/** Strict enum argument: only exact members of the allowlisted values are accepted. */
function parseEnumArg<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function parseServiceArg(value: unknown, required: boolean): { service?: string } | null {
  if (value === undefined) return required ? null : {};
  if (typeof value !== "string" || !SERVICE_NAME_PATTERN.test(value)) return null;
  return { service: value };
}

/** Rejects any argument key outside the tool's known set (strict parsing). */
function checkKeys(args: Record<string, unknown>, allowed: string[]): string | null {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

async function writeAudit(
  db: SQL,
  action: "assistant.chat_tool_called" | "assistant.chat_tool_rejected",
  targetId: string | null,
  data: Record<string, unknown>,
): Promise<void> {
  await db`INSERT INTO audit_events(action,target_id,data) VALUES(${action},${targetId},${data}::jsonb)`;
}

/** Extracts only validated, non-secret identifiers from the call arguments for auditing. */
function auditIds(args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const hostId = parseUuidArg(args.hostId);
  if (hostId) out.hostId = hostId;
  const incidentId = parseUuidArg(args.incidentId);
  if (incidentId) out.incidentId = incidentId;
  if (typeof args.slug === "string" && SKILL_SLUG_PATTERN.test(args.slug)) out.slug = args.slug;
  return out;
}

function finish(
  name: string,
  outcome: ToolOutcome,
  startedAt: number,
): ChatToolResult {
  return {
    ok: outcome.ok,
    tool: name,
    summary: outcome.summary,
    output: outcome.ok ? outcome.output : (outcome.output ?? ""),
    citations: outcome.ok ? outcome.citations : (outcome.citations ?? []),
    ...(outcome.ok && outcome.skillLoaded ? { skillLoaded: outcome.skillLoaded } : {}),
    durationMs: Date.now() - startedAt,
    ...(outcome.ok ? {} : { errorCode: outcome.errorCode }),
  };
}

function invalid(summary: string): ToolOutcome {
  return { ok: false, errorCode: "invalid_arguments", summary };
}

/**
 * Executes one read-only chat tool call. Never throws: every failure path returns a
 * structured {@link ChatToolResult} with an `errorCode` and is audited.
 */
export async function executeChatTool(ctx: ChatToolContext, call: ChatToolCall): Promise<ChatToolResult> {
  const startedAt = Date.now();
  const rawName = typeof call?.name === "string" ? call.name : "";
  const name = rawName.slice(0, 64);
  const args = isRecord(call?.arguments) ? call.arguments : {};

  // Rule 1: only enumerated read-only tools may ever run. No shell, no pass-through.
  if (!isChatReadOnlyTool(name)) {
    await writeAudit(ctx.db, "assistant.chat_tool_rejected", ctx.threadId ?? null, {
      tool: name || null,
      reason: "unknown_tool",
      threadId: ctx.threadId ?? null,
      actor: ctx.actor ?? null,
    });
    return finish(name || "unknown", { ok: false, errorCode: "unknown_tool", summary: `Tool is not on the read-only allowlist (${CHAT_READ_ONLY_TOOLS.length} tools).` }, startedAt);
  }

  const isLiveTool = (ALLOWED_TOOLS as readonly string[]).includes(name);

  // Rule 2: live agent diagnostics fail closed when the thread does not allow them.
  if (isLiveTool && !ctx.allowLiveAgentChecks) {
    await writeAudit(ctx.db, "assistant.chat_tool_rejected", ctx.threadId ?? null, {
      tool: name,
      reason: "live_agent_checks_disabled",
      threadId: ctx.threadId ?? null,
      actor: ctx.actor ?? null,
    });
    return finish(name, {
      ok: false,
      errorCode: "live_agent_checks_disabled",
      summary: `Live agent checks are disabled for this thread; only the ${CHAT_DB_READ_TOOLS.length} read-only DB tools are available.`,
    }, startedAt);
  }

  const auditBase = {
    tool: name,
    threadId: ctx.threadId ?? null,
    actor: ctx.actor ?? null,
    ...auditIds(args),
  };

  try {
    const outcome = isLiveTool
      ? await runLiveTool(ctx, name as DiagnosticTool, args)
      : await runDbTool(ctx, name as ChatReadOnlyTool, args);
    const result = finish(name, outcome, startedAt);
    // Rule 5: non-secret audit of every allowlisted invocation (ok or failed).
    await writeAudit(ctx.db, "assistant.chat_tool_called",
      ctx.threadId ?? auditIds(args).hostId ?? auditIds(args).incidentId ?? null,
      { ...auditBase, ok: result.ok, durationMs: result.durationMs, errorCode: result.errorCode ?? null });
    return result;
  } catch {
    const result = finish(name, { ok: false, errorCode: "tool_error", summary: "Tool execution failed unexpectedly." }, startedAt);
    await writeAudit(ctx.db, "assistant.chat_tool_called",
      ctx.threadId ?? auditIds(args).hostId ?? auditIds(args).incidentId ?? null,
      { ...auditBase, ok: false, durationMs: result.durationMs, errorCode: "tool_error" });
    return result;
  }
}

// ---------------------------------------------------------------------------
// DB read tools
// ---------------------------------------------------------------------------

type AgentRow = { id: string; hostname: string };

async function requireAgent(db: SQL, hostId: string): Promise<AgentRow | null> {
  const rows = await db<AgentRow[]>`SELECT id,hostname FROM agents WHERE id=${hostId} AND revoked_at IS NULL`;
  return rows[0] ?? null;
}

async function runDbTool(ctx: ChatToolContext, name: ChatReadOnlyTool, args: Record<string, unknown>): Promise<ToolOutcome> {
  const db = ctx.db;
  switch (name) {
    case "list_hosts": {
      const badKey = checkKeys(args, ["limit"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      const limit = parseLimit(args.limit, LIMITS.list_hosts.max, LIMITS.list_hosts.fallback);
      if (limit === null) return invalid(`limit must be an integer between 1 and ${LIMITS.list_hosts.max}.`);
      const rows = await db<(AgentRow & {
        status: string; last_seen_at: Date | string | null; version: string;
        cpu_percent: number | null; memory_percent: number | null; disk_percent: number | null; sampled_at: Date | string | null;
      })[]>`
        SELECT a.id,a.hostname,a.status,a.last_seen_at,a.version,
               m.cpu_percent,m.memory_percent,m.disk_percent,m.sampled_at
        FROM agents a
        LEFT JOIN LATERAL (
          SELECT cpu_percent,memory_percent,disk_percent,sampled_at
          FROM metric_samples WHERE agent_id=a.id ORDER BY sampled_at DESC LIMIT 1
        ) m ON true
        WHERE a.revoked_at IS NULL
        ORDER BY a.last_seen_at DESC NULLS LAST, a.hostname ASC, a.id ASC
        LIMIT ${limit}`;
      const hosts = rows.map((row) => ({
        id: row.id,
        hostname: row.hostname,
        status: row.status,
        lastSeenAt: iso(row.last_seen_at),
        version: row.version,
        latestMetrics: row.sampled_at
          ? {
            sampledAt: iso(row.sampled_at),
            cpuPercent: row.cpu_percent,
            memoryPercent: row.memory_percent,
            diskPercent: row.disk_percent,
          }
          : null,
      }));
      const online = hosts.filter((host) => host.status === "online").length;
      return {
        ok: true,
        summary: `${hosts.length} enrolled host(s) (${online} online), newest last_seen first, limit ${limit}.`,
        output: boundOutput(JSON.stringify({ hosts }, null, 2)),
        citations: hosts.map((host) => ({ kind: "host" as const, id: host.id, label: host.hostname })),
      };
    }

    case "get_host_telemetry": {
      const badKey = checkKeys(args, ["hostId", "limit"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      const hostId = parseUuidArg(args.hostId);
      if (!hostId) return invalid("hostId must be a valid UUID.");
      const limit = parseLimit(args.limit, LIMITS.get_host_telemetry.max, LIMITS.get_host_telemetry.fallback);
      if (limit === null) return invalid(`limit must be an integer between 1 and ${LIMITS.get_host_telemetry.max}.`);
      const agent = await requireAgent(db, hostId);
      if (!agent) return { ok: false, errorCode: "host_not_found", summary: "No enrolled (non-revoked) host with this hostId." };
      const rows = await db<{
        sampled_at: Date | string; cpu_percent: number; memory_percent: number; disk_percent: number;
        network_rx_bytes: number; network_tx_bytes: number; uptime_seconds: number;
      }[]>`
        SELECT sampled_at,cpu_percent,memory_percent,disk_percent,
               network_rx_bytes::double precision AS network_rx_bytes,
               network_tx_bytes::double precision AS network_tx_bytes,
               uptime_seconds
        FROM metric_samples WHERE agent_id=${hostId}
        ORDER BY sampled_at DESC LIMIT ${limit}`;
      const samples = rows.map((row) => ({
        sampledAt: iso(row.sampled_at),
        cpuPercent: row.cpu_percent,
        memoryPercent: row.memory_percent,
        diskPercent: row.disk_percent,
        networkRxBytes: row.network_rx_bytes,
        networkTxBytes: row.network_tx_bytes,
        uptimeSeconds: row.uptime_seconds,
      }));
      return {
        ok: true,
        summary: `${samples.length} telemetry sample(s) for host ${agent.hostname} (${hostId}), newest first, limit ${limit}.`,
        output: boundOutput(JSON.stringify({ hostId, hostname: agent.hostname, samples }, null, 2)),
        citations: [{ kind: "host", id: hostId, label: agent.hostname }],
      };
    }

    case "get_host_signals": {
      const badKey = checkKeys(args, ["hostId"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      const hostId = parseUuidArg(args.hostId);
      if (!hostId) return invalid("hostId must be a valid UUID.");
      const agent = await requireAgent(db, hostId);
      if (!agent) return { ok: false, errorCode: "host_not_found", summary: "No enrolled (non-revoked) host with this hostId." };
      const rows = await db<{
        status: string; reason: string | null; observed_at: Date | string;
        load: unknown; os: unknown; mounts: unknown; interfaces: unknown;
      }[]>`
        SELECT status,reason,observed_at,load,os,mounts,interfaces
        FROM host_signal_reports WHERE agent_id=${hostId}`;
      const row = rows[0];
      const payload = row
        ? {
          status: row.status,
          reason: row.reason,
          observedAt: iso(row.observed_at),
          load: row.load,
          os: row.os,
          mounts: row.mounts,
          interfaces: row.interfaces,
        }
        : null;
      return {
        ok: true,
        summary: row
          ? `Latest host_signals for ${agent.hostname}: ${row.status} at ${iso(row.observed_at)}.`
          : `No host_signals reported yet for host ${agent.hostname} (${hostId}).`,
        output: boundOutput(JSON.stringify({ hostId, hostname: agent.hostname, signals: payload }, null, 2)),
        citations: [{ kind: "host", id: hostId, label: agent.hostname }],
      };
    }

    case "list_active_alerts": {
      const badKey = checkKeys(args, ["hostId", "limit"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      const hostId = args.hostId === undefined ? null : parseUuidArg(args.hostId);
      if (args.hostId !== undefined && !hostId) return invalid("hostId must be a valid UUID when provided.");
      const limit = parseLimit(args.limit, LIMITS.list_active_alerts.max, LIMITS.list_active_alerts.fallback);
      if (limit === null) return invalid(`limit must be an integer between 1 and ${LIMITS.list_active_alerts.max}.`);
      if (hostId) {
        const agent = await requireAgent(db, hostId);
        if (!agent) return { ok: false, errorCode: "host_not_found", summary: "No enrolled (non-revoked) host with this hostId." };
      }
      const incidents = await db<{
        id: string; agent_id: string; hostname: string; title: string; category: string; status: string; created_at: Date | string;
      }[]>`
        SELECT i.id,i.agent_id,a.hostname,i.title,i.category,i.status,i.created_at
        FROM incidents i JOIN agents a ON a.id=i.agent_id
        WHERE i.status='open' AND (${hostId}::uuid IS NULL OR i.agent_id=${hostId}::uuid)
        ORDER BY i.created_at DESC, i.id DESC LIMIT ${limit}`;
      const conditions = await db<{
        agent_id: string; hostname: string; metric: string; state: string; consecutive: number;
        cooldown_until: Date | string | null; incident_id: string | null; updated_at: Date | string;
      }[]>`
        SELECT c.agent_id,a.hostname,c.metric,c.state,c.consecutive,c.cooldown_until,c.incident_id,c.updated_at
        FROM alert_conditions c JOIN agents a ON a.id=c.agent_id
        WHERE c.state <> 'ok' AND (${hostId}::uuid IS NULL OR c.agent_id=${hostId}::uuid)
        ORDER BY c.updated_at DESC, c.agent_id ASC, c.metric ASC LIMIT ${limit}`;
      const payload = {
        openIncidents: incidents.map((row) => ({
          id: row.id, hostId: row.agent_id, hostname: row.hostname, title: row.title,
          category: row.category, status: row.status, createdAt: iso(row.created_at),
        })),
        alertConditions: conditions.map((row) => ({
          hostId: row.agent_id, hostname: row.hostname, metric: row.metric, state: row.state,
          consecutive: row.consecutive, cooldownUntil: iso(row.cooldown_until),
          incidentId: row.incident_id, updatedAt: iso(row.updated_at),
        })),
      };
      const citations: ChatCitation[] = [
        ...incidents.map((row) => ({ kind: "incident" as const, id: row.id, label: row.title })),
        ...conditions.map((row) => ({
          kind: "alert" as const,
          id: `${row.agent_id}:${row.metric}`,
          label: `${row.hostname} ${row.metric} ${row.state}`,
        })),
      ];
      return {
        ok: true,
        summary: `${incidents.length} open incident(s), ${conditions.length} active alert condition(s) (limit ${limit}${hostId ? `, host ${hostId}` : ""}).`,
        output: boundOutput(JSON.stringify(payload, null, 2)),
        citations,
      };
    }

    case "get_recent_drift": {
      const badKey = checkKeys(args, ["hostId", "limit"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      const hostId = args.hostId === undefined ? null : parseUuidArg(args.hostId);
      if (args.hostId !== undefined && !hostId) return invalid("hostId must be a valid UUID when provided.");
      const limit = parseLimit(args.limit, LIMITS.get_recent_drift.max, LIMITS.get_recent_drift.fallback);
      if (limit === null) return invalid(`limit must be an integer between 1 and ${LIMITS.get_recent_drift.max}.`);
      if (hostId) {
        const agent = await requireAgent(db, hostId);
        if (!agent) return { ok: false, errorCode: "host_not_found", summary: "No enrolled (non-revoked) host with this hostId." };
      }
      // Metadata only: content_redacted / semantic_diff_json are never selected here,
      // so unredacted secrets can never leave the database through this tool.
      const rows = await db<{
        id: string; agent_id: string; hostname: string; file_path: string; checksum_sha256: string;
        diff_status: string; unavailable_reason: string | null; diff_summary: string | null;
        redaction_count: number; incident_id: string | null; captured_at: Date | string;
      }[]>`
        SELECT s.id,s.agent_id,a.hostname,s.file_path,s.checksum_sha256,s.diff_status,
               s.unavailable_reason,s.diff_summary,s.redaction_count,s.incident_id,s.captured_at
        FROM config_snapshots s JOIN agents a ON a.id=s.agent_id
        WHERE s.previous_snapshot_id IS NOT NULL
          AND (${hostId}::uuid IS NULL OR s.agent_id=${hostId}::uuid)
        ORDER BY s.captured_at DESC, s.id DESC LIMIT ${limit}`;
      const entries = rows.map((row) => ({
        id: row.id,
        hostId: row.agent_id,
        hostname: row.hostname,
        filePath: row.file_path,
        checksumSha256: row.checksum_sha256,
        diffStatus: row.diff_status,
        unavailableReason: row.unavailable_reason,
        diffSummary: row.diff_summary,
        redactionCount: Number(row.redaction_count),
        incidentId: row.incident_id,
        capturedAt: iso(row.captured_at),
      }));
      const citations: ChatCitation[] = entries.map((entry) => ({
        kind: "drift" as const,
        id: entry.id,
        label: `${entry.hostname} ${entry.filePath}`,
      }));
      if (hostId) citations.push({ kind: "host", id: hostId, label: entries[0]?.hostname });
      return {
        ok: true,
        summary: `${entries.length} recent config drift entr${entries.length === 1 ? "y" : "ies"}, newest first, limit ${limit}${hostId ? `, host ${hostId}` : ""}.`,
        output: boundOutput(JSON.stringify({ drift: entries }, null, 2)),
        citations,
      };
    }

    case "search_incident_memory": {
      const badKey = checkKeys(args, ["query", "limit"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      if (typeof args.query !== "string" || !args.query.trim().length || args.query.length > QUERY_MAX_CHARS) {
        return invalid(`query must be a non-empty string of at most ${QUERY_MAX_CHARS} characters.`);
      }
      const limit = parseLimit(args.limit, LIMITS.search_incident_memory.max, LIMITS.search_incident_memory.fallback);
      if (limit === null) return invalid(`limit must be an integer between 1 and ${LIMITS.search_incident_memory.max}.`);
      const response = await searchIncidentMemories(db, args.query.trim(), { limit });
      const results = response.results.map((item) => ({
        id: item.id,
        incidentId: item.incident_id,
        summary: item.summary.slice(0, 400),
        resolution: item.resolution.slice(0, 600),
        retrievalMethod: item.retrieval_method,
        occurrenceCount: item.occurrence_count,
        lastConfirmedAt: item.last_confirmed_at,
        createdAt: item.created_at,
      }));
      return {
        ok: true,
        summary: `${results.length} human-confirmed incident resolution(s) found (${response.mode}).`,
        output: boundOutput(JSON.stringify({ mode: response.mode, results }, null, 2)),
        citations: response.results.map((item) => ({
          kind: "memory" as const,
          id: item.id,
          label: item.summary.slice(0, 80),
        })),
      };
    }

    case "get_incident_detail": {
      const badKey = checkKeys(args, ["incidentId"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      const incidentId = parseUuidArg(args.incidentId);
      if (!incidentId) return invalid("incidentId must be a valid UUID.");
      const incidents = await db<{
        id: string; agent_id: string; hostname: string; title: string; category: string; status: string;
        created_at: Date | string; resolved_at: Date | string | null; resolution: string | null;
      }[]>`
        SELECT i.id,i.agent_id,a.hostname,i.title,i.category,i.status,i.created_at,i.resolved_at,i.resolution
        FROM incidents i JOIN agents a ON a.id=i.agent_id WHERE i.id=${incidentId}`;
      const incident = incidents[0];
      if (!incident) return { ok: false, errorCode: "incident_not_found", summary: "No incident with this incidentId." };
      const evidenceRows = await db<{ id: string; source: string; content: string; created_at: Date | string }[]>`
        SELECT id,source,content,created_at FROM evidence
        WHERE incident_id=${incidentId} ORDER BY created_at DESC, id DESC LIMIT ${EVIDENCE_ROWS_MAX}`;
      const evidence = evidenceRows.map((row) => ({
        id: row.id,
        source: row.source,
        // Evidence content is sanitized at ingestion; redact again here and bound per row.
        content: boundOutput(row.content, EVIDENCE_CONTENT_MAX),
        createdAt: iso(row.created_at),
      }));
      const investigations = await db<{
        id: string; provider_name: string; status: string; result_json: unknown; error: string | null; completed_at: Date | string | null;
      }[]>`
        SELECT id,provider_name,status,result_json,error,completed_at FROM investigations
        WHERE incident_id=${incidentId} ORDER BY created_at DESC, id DESC LIMIT 1`;
      const latest = investigations[0] ?? null;
      const hypothesis = latest?.result_json && isRecord(latest.result_json)
        ? {
          investigationId: latest.id,
          provider: latest.provider_name,
          status: latest.status,
          probableCause: typeof latest.result_json.probable_cause === "string" ? latest.result_json.probable_cause.slice(0, 2000) : null,
          confidence: latest.result_json.confidence === "low" || latest.result_json.confidence === "medium" || latest.result_json.confidence === "high"
            ? latest.result_json.confidence
            : null,
          evidenceIds: Array.isArray(latest.result_json.evidence_ids)
            ? latest.result_json.evidence_ids.filter((id): id is string => typeof id === "string").slice(0, 50)
            : [],
          missingEvidence: Array.isArray(latest.result_json.missing_evidence)
            ? latest.result_json.missing_evidence.filter((item): item is string => typeof item === "string").slice(0, 20)
            : [],
          recommendedChecks: Array.isArray(latest.result_json.recommended_checks)
            ? latest.result_json.recommended_checks.filter((item): item is string => typeof item === "string").slice(0, 20)
            : [],
          completedAt: iso(latest.completed_at),
        }
        : null;
      const citations: ChatCitation[] = [
        { kind: "incident", id: incident.id, label: incident.title },
        ...evidence.map((row) => ({ kind: "evidence" as const, id: row.id, label: row.source })),
      ];
      return {
        ok: true,
        summary: `Incident "${incident.title}" (${incident.category}, ${incident.status}) on ${incident.hostname}: ${evidence.length} evidence row(s)${hypothesis ? ", latest investigation hypothesis included" : ", no investigation yet"}.`,
        output: boundOutput(JSON.stringify({
          incident: {
            id: incident.id,
            hostId: incident.agent_id,
            hostname: incident.hostname,
            title: incident.title,
            category: incident.category,
            status: incident.status,
            createdAt: iso(incident.created_at),
            resolvedAt: iso(incident.resolved_at),
            resolution: incident.resolution ? incident.resolution.slice(0, 600) : null,
          },
          evidence,
          latestHypothesis: hypothesis,
        }, null, 2)),
        citations,
      };
    }

    case "list_security_events": {
      const badKey = checkKeys(args, ["hostId", "severity", "source", "limit"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      const hostId = args.hostId === undefined ? null : parseUuidArg(args.hostId);
      if (args.hostId !== undefined && !hostId) return invalid("hostId must be a valid UUID when provided.");
      const severity = args.severity === undefined ? null : parseEnumArg(args.severity, SECURITY_SEVERITIES);
      if (args.severity !== undefined && severity === null) {
        return invalid(`severity must be one of ${SECURITY_SEVERITIES.join(",")} when provided.`);
      }
      const source = args.source === undefined ? null : parseEnumArg(args.source, SECURITY_EVENT_SOURCES);
      if (args.source !== undefined && source === null) {
        return invalid(`source must be one of ${SECURITY_EVENT_SOURCES.join(",")} when provided.`);
      }
      const limit = parseLimit(args.limit, LIMITS.list_security_events.max, LIMITS.list_security_events.fallback);
      if (limit === null) return invalid(`limit must be an integer between 1 and ${LIMITS.list_security_events.max}.`);
      // Metadata only: the details JSONB column is never selected, so unredacted detail
      // values can never leave the database through this tool; summary/src_ip were
      // already sanitized + redacted at ingest time.
      const rows = await db<{
        id: string; agent_id: string | null; source: SecurityEventSource; category: SecurityEventCategory;
        severity: SecuritySeverity; rule_name: string; src_ip: string | null; target_service: string | null;
        event_count: number; window_seconds: number; summary: string; incident_id: string | null;
        observed_at: Date | string;
      }[]>`SELECT id,agent_id,source,category,severity,rule_name,src_ip,target_service,event_count,window_seconds,summary,incident_id,observed_at
        FROM security_events
        WHERE (${hostId}::uuid IS NULL OR agent_id=${hostId}::uuid)
          AND (${severity}::text IS NULL OR severity=${severity})
          AND (${source}::text IS NULL OR source=${source})
        ORDER BY observed_at DESC, id DESC LIMIT ${limit}`;
      const events = rows.map((row) => ({
        id: row.id,
        hostId: row.agent_id,
        source: row.source,
        category: row.category,
        severity: row.severity,
        ruleName: row.rule_name,
        srcIp: row.src_ip,
        targetService: row.target_service,
        eventCount: row.event_count,
        windowSeconds: row.window_seconds,
        summary: row.summary.slice(0, 300),
        incidentId: row.incident_id,
        observedAt: iso(row.observed_at),
      }));
      const citations: ChatCitation[] = events.map((event) => ({
        kind: "security_event" as const,
        id: event.id,
        label: `${event.severity} ${event.category} ${event.ruleName}`.slice(0, 80),
      }));
      return {
        ok: true,
        summary: `${events.length} measured security event(s), newest first, limit ${limit}${hostId ? `, host ${hostId}` : ""}${severity ? `, severity ${severity}` : ""}${source ? `, source ${source}` : ""}. Detector outputs, not AI hypotheses.`,
        output: boundOutput(JSON.stringify({ events }, null, 2)),
        citations,
      };
    }

    case "get_security_summary": {
      const badKey = checkKeys(args, ["hours"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      const hours = parseLimit(args.hours, 720, 24);
      if (hours === null) return invalid("hours must be an integer between 1 and 720.");
      const [totals] = await db<
        { total: number; escalated: number; low: number; medium: number; high: number; critical: number }[]
      >`SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE incident_id IS NOT NULL)::int AS escalated,
          COUNT(*) FILTER (WHERE severity='low')::int AS low,
          COUNT(*) FILTER (WHERE severity='medium')::int AS medium,
          COUNT(*) FILTER (WHERE severity='high')::int AS high,
          COUNT(*) FILTER (WHERE severity='critical')::int AS critical
        FROM security_events WHERE observed_at > NOW() - make_interval(hours => ${hours})`;
      const sourceRows = await db<{ source: SecurityEventSource; n: number }[]>`SELECT source, COUNT(*)::int AS n
        FROM security_events WHERE observed_at > NOW() - make_interval(hours => ${hours}) GROUP BY source`;
      const categoryRows = await db<{ category: SecurityEventCategory; n: number }[]>`SELECT category, COUNT(*)::int AS n
        FROM security_events WHERE observed_at > NOW() - make_interval(hours => ${hours})
        GROUP BY category ORDER BY n DESC, category ASC LIMIT 5`;
      const bySource = Object.fromEntries(SECURITY_EVENT_SOURCES.map((name) => [name, 0])) as Record<SecurityEventSource, number>;
      for (const row of sourceRows) bySource[row.source] = row.n;
      const payload = {
        windowHours: hours,
        total: totals?.total ?? 0,
        escalated: totals?.escalated ?? 0,
        bySeverity: {
          low: totals?.low ?? 0,
          medium: totals?.medium ?? 0,
          high: totals?.high ?? 0,
          critical: totals?.critical ?? 0,
        },
        bySource,
        topCategories: categoryRows.map((row) => ({ category: row.category, count: row.n })),
      };
      return {
        ok: true,
        summary: `${payload.total} measured security event(s) in the trailing ${hours}h window (${payload.escalated} escalated to incidents). Counts are measured signals, not AI hypotheses.`,
        output: boundOutput(JSON.stringify(payload, null, 2)),
        citations: [],
      };
    }

    case "load_skill": {
      const badKey = checkKeys(args, ["slug"]);
      if (badKey) return invalid(`Unknown argument "${badKey}".`);
      if (typeof args.slug !== "string" || !SKILL_SLUG_PATTERN.test(args.slug)) {
        return invalid("slug must match ^[a-z0-9][a-z0-9-]{1,63}$.");
      }
      const rows = await db<{ slug: string; title: string; enabled: boolean; content_md: string; revision: number }[]>`
        SELECT slug,title,enabled,content_md,revision FROM ai_skills WHERE slug=${args.slug} LIMIT 1`;
      const skill = rows[0];
      if (!skill) {
        return { ok: false, errorCode: "skill_not_found", summary: `No skill with slug "${args.slug}".` };
      }
      if (!skill.enabled) {
        return { ok: false, errorCode: "skill_disabled", summary: `Skill "${args.slug}" is disabled and cannot be loaded.` };
      }
      return {
        ok: true,
        summary: `Loaded enabled skill "${skill.slug}" (${skill.title}, revision ${skill.revision}).`,
        output: boundOutput(skill.content_md, 16000),
        citations: [{ kind: "skill", id: skill.slug, label: skill.title }],
        skillLoaded: { slug: skill.slug, title: skill.title },
      };
    }
    default:
      // Live agent tools are dispatched by runLiveTool, never here.
      return invalid(`Tool "${name}" is not a DB read tool.`);
  }
}

// ---------------------------------------------------------------------------
// Live agent diagnostic tools (fail closed, bounded, redacted, audited)
// ---------------------------------------------------------------------------

async function runLiveTool(ctx: ChatToolContext, tool: DiagnosticTool, args: Record<string, unknown>): Promise<ToolOutcome> {
  const badKey = checkKeys(args, ["hostId", "service"]);
  if (badKey) return invalid(`Unknown argument "${badKey}".`);
  const hostId = parseUuidArg(args.hostId);
  if (!hostId) return invalid("hostId must be a valid UUID.");
  const service = parseServiceArg(args.service, SERVICE_REQUIRED_TOOLS.has(tool));
  if (service === null) {
    return SERVICE_REQUIRED_TOOLS.has(tool)
      ? invalid(`service is required for ${tool} and must match ${SERVICE_NAME_PATTERN}.`)
      : invalid(`service must match ${SERVICE_NAME_PATTERN} when provided.`);
  }
  const agent = await requireAgent(ctx.db, hostId);
  if (!agent) return { ok: false, errorCode: "host_not_found", summary: "No enrolled (non-revoked) host with this hostId." };
  if (!ctx.runAgentDiagnostic) {
    return {
      ok: false,
      errorCode: "live_agent_checks_unavailable",
      summary: "Live agent checks are enabled for this thread but no diagnostic dispatcher is configured.",
    };
  }

  // Rule 4: 5s deadline around the injected dispatcher.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = ctx.runAgentDiagnostic(hostId, tool, service.service);
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), LIVE_TOOL_TIMEOUT_MS);
    });
    const winner = await Promise.race([
      call.then((result) => ({ timedOut: false as const, result })),
      timeout,
    ]);
    if (winner.timedOut) {
      return {
        ok: false,
        errorCode: "diagnostic_timeout",
        summary: `Live ${tool} on host ${agent.hostname} exceeded the ${LIVE_TOOL_TIMEOUT_MS}ms deadline.`,
      };
    }
    const { result } = winner;
    // Redact first, then cap: secrets in agent output never reach the chat context.
    const output = boundOutput(result.content);
    if (!result.ok) {
      return {
        ok: false,
        errorCode: "diagnostic_failed",
        summary: `Live ${tool} on host ${agent.hostname} reported failure.`,
        output,
        citations: [
          { kind: "tool", id: tool, label: `${tool} on ${agent.hostname}` },
          { kind: "host", id: hostId, label: agent.hostname },
        ],
      };
    }
    return {
      ok: true,
      summary: `Live ${tool} on host ${agent.hostname} (${hostId})${service.service ? ` for ${service.service}` : ""}: ${output.length} chars of redacted output.`,
      output,
      citations: [
        { kind: "tool", id: tool, label: `${tool} on ${agent.hostname}` },
        { kind: "host", id: hostId, label: agent.hostname },
      ],
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
