import { ALLOWED_TOOLS, type DiagnosticTool } from "./diagnostic-tools";

export * from "./drift";
export * from "./notifications";
export * from "./security";

/** Maximum permitted WebSocket frame payload size in bytes. */
export const MAX_WS_MESSAGE_BYTES = 64 * 1024;

/**
 * CSRF double-submit contract for browser/admin traffic: the hub sets the
 * `opspilot_csrf` cookie at login (JS-readable, SameSite=Strict) and requires
 * the same value echoed in the `x-opspilot-csrf` header on every state-changing
 * cookie-authenticated request. The hub compares only the SHA-256 hash of the
 * header against the session-bound hash, so the raw token never leaves the
 * client. Bearer-authenticated agent endpoints are exempt.
 */
export const CSRF_HEADER = "x-opspilot-csrf";
export const CSRF_COOKIE = "opspilot_csrf";

/** WebSocket close codes used for agent session lifecycle events. */
export const WS_CLOSE_SUPERSEDED = 4001;
export const WS_CLOSE_CREDENTIAL_ROTATED = 4002;
export const WS_CLOSE_AGENT_REVOKED = 4003;
/** Hub closes sockets that stay unresponsive past the heartbeat window (silent TCP drop). */
export const WS_CLOSE_LIVENESS_TIMEOUT = 4004;
/** Hub closes the socket when an agent frame is a replay (duplicate msgId or non-increasing seq). */
export const WS_CLOSE_REPLAY_DETECTED = 4005;
/** Hub closes the socket when the transport session exceeds its max TTL; the agent must reconnect and re-authenticate. */
export const WS_CLOSE_SESSION_TTL_EXCEEDED = 4006;
/** Hub closes the socket when one agent floods telemetry past its bounded quota. */
export const WS_CLOSE_TELEMETRY_FLOOD = 4007;

/**
 * Envelope-level replay-protection fields every agent → Hub frame may carry.
 * `seq` is a strictly increasing per-connection sequence number (reset on each new
 * transport session, so valid reconnects are unaffected); `msgId` is a unique
 * message id deduplicated across all Hub replicas within its TTL. Both are
 * optional for backwards compatibility: legacy agents that omit them keep working.
 */
export const MAX_FRAME_MSG_ID_LENGTH = 128;
export const FRAME_MSG_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Parsed envelope of an agent → Hub frame: replay fields plus the stripped payload. */
export type AgentFrameEnvelope = {
  type: string;
  /** Monotonic per-connection sequence number, or null when the frame omits it. */
  seq: number | null;
  /** Unique message id, or null when the frame omits it. */
  msgId: string | null;
  /** The frame payload with `seq`/`msgId` removed, ready for the strict typed parsers. */
  payload: Record<string, unknown>;
};

/** Minimum wire protocol version that requires envelope replay fields (`seq` and `msgId`). */
export const PROTOCOL_REPLAY_MIN_VERSION = 3;

/** True when a session speaking `protocolVersion` must include `seq` and `msgId` on every frame. */
export function requiresReplayEnvelope(protocolVersion: number | null | undefined): boolean {
  return (
    typeof protocolVersion === "number" &&
    Number.isSafeInteger(protocolVersion) &&
    protocolVersion >= PROTOCOL_REPLAY_MIN_VERSION
  );
}

/** True when the envelope carries both a valid `seq` and `msgId`. */
export function hasReplayEnvelope(
  envelope: AgentFrameEnvelope,
): envelope is AgentFrameEnvelope & { seq: number; msgId: string } {
  return envelope.seq !== null && envelope.msgId !== null;
}

/**
 * Validates and strips the envelope-level replay fields from a raw agent frame.
 * Returns null when `type` is missing/not a string, `seq` is present but not a
 * positive safe integer, or `msgId` is present but malformed. `seq` and `msgId`
 * are removed from the returned payload so the strict per-type parsers (which
 * reject unknown keys) keep working unchanged.
 */
export function parseFrameEnvelope(value: unknown): AgentFrameEnvelope | null {
  if (!requestObject(value) || typeof value.type !== "string" || value.type.length === 0 || value.type.length > 64) {
    return null;
  }
  let seq: number | null = null;
  let msgId: string | null = null;
  const payload: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "seq") {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1) return null;
      seq = item;
      continue;
    }
    if (key === "msgId") {
      if (typeof item !== "string" || !FRAME_MSG_ID_PATTERN.test(item)) return null;
      msgId = item;
      continue;
    }
    payload[key] = item;
  }
  return { type: value.type, seq, msgId, payload };
}

/** Default maximum agent transport session TTL (6h); the Hub closes (4006) older sockets. */
export const DEFAULT_AGENT_TRANSPORT_TTL_SECONDS = 6 * 3600;
/** How long a consumed `msgId` is remembered for replay detection (10 minutes). */
export const AGENT_REPLAY_TTL_SECONDS = 600;
/** Per-session replay tolerance: after this many replayed frames the Hub closes with 4005. */
export const MAX_REPLAYED_FRAMES_PER_SESSION = 5;

/** Per-agent telemetry ingestion quota (window-scoped, enforced per Hub replica). */
export const TELEMETRY_QUOTA_WINDOW_MS = 60_000;
/** Max telemetry frames one agent may deliver per window (normal 15s interval = 4/min). */
export const TELEMETRY_MAX_FRAMES_PER_WINDOW = 40;
/** Max config-hash drift work (entries) one agent may trigger per window (20 per frame). */
export const TELEMETRY_MAX_CONFIG_HASHES_PER_WINDOW = 200;
/** Consecutive rejected telemetry frames after which the Hub closes with 4007. */
export const TELEMETRY_MAX_REJECTED_BEFORE_CLOSE = 10;
/** Hard cap on per-agent quota entries tracked in memory, so the map stays bounded. */
export const TELEMETRY_QUOTA_MAX_AGENTS = 10_000;

/** Hub → agent control frame: a frame was rejected with a bounded reason. */
export type FrameRejected = {
  type: "frame_rejected";
  reason: "replay" | "rate_limited" | "work_quota";
  /** Seconds the agent should wait before sending more of this kind, when known. */
  retryAfterSeconds?: number;
  /** Running count of rejected frames on this transport session. */
  rejected: number;
};

/** Builds the bounded rejection frame the Hub sends back to a misbehaving agent. */
export function frameRejected(reason: FrameRejected["reason"], rejected: number, retryAfterSeconds = 0): FrameRejected {
  return retryAfterSeconds > 0
    ? { type: "frame_rejected", reason, retryAfterSeconds, rejected }
    : { type: "frame_rejected", reason, rejected };
}

/** Parses a hub → agent `frame_rejected` control frame; null for anything else. */
export function parseFrameRejected(value: unknown): FrameRejected | null {
  if (!requestObject(value) || value.type !== "frame_rejected") return null;
  const keys = Object.keys(value);
  if (keys.length < 3 || keys.length > 4 || !keys.every((key) => ["type", "reason", "rejected", "retryAfterSeconds"].includes(key))) return null;
  if (value.reason !== "replay" && value.reason !== "rate_limited" && value.reason !== "work_quota") return null;
  if (typeof value.rejected !== "number" || !Number.isSafeInteger(value.rejected) || value.rejected < 1) return null;
  if (Object.hasOwn(value, "retryAfterSeconds") &&
      (typeof value.retryAfterSeconds !== "number" || !Number.isSafeInteger(value.retryAfterSeconds) || value.retryAfterSeconds < 0 || value.retryAfterSeconds > 3600)) {
    return null;
  }
  return value as FrameRejected;
}


export type {
  MemoryEmbeddingStatus,
  MemoryRetrievalMode,
  MemorySearchResponse,
  RetrievedMemoryItem,
} from "./memory";

export * from "./diagnostic-tools";

/** Wire protocol used by a stored AI connection, independent of its identity. */
export type ProviderProtocol = "openai-compatible" | "anthropic" | "gemini";

export const AI_PROVIDER_PRESETS = {
  openai: { name: "OpenAI", protocol: "openai-compatible", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4.1-mini" },
  anthropic: { name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1", defaultModel: "claude-sonnet-4-5" },
  gemini: { name: "Gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", defaultModel: "gemini-2.5-flash" },
} as const satisfies Record<string, { name: string; protocol: ProviderProtocol; baseUrl: string; defaultModel: string }>;

export type ProviderConnectionTest = {
  id: string;
  revision: number;
  model: string;
  status: "queued" | "running" | "completed" | "failed";
  errorCode: string | null;
  httpStatus: number | null;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  expiresAt: string;
};

/** Public metadata: credentials and encrypted envelopes are never included. */
export type AiProvider = {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  enabled: boolean;
  revision: number;
  hasApiKey: boolean;
  createdAt: string;
  updatedAt: string;
  lastTest: ProviderConnectionTest | null;
};

export type CreateAiProviderRequest = {
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
  enabled: boolean;
};
export type UpdateAiProviderRequest = Partial<CreateAiProviderRequest>;
export type InvestigateRequest = { providerId: string; providerRevision: number; model: string };
export type AiProviderApiError = { error: string; code: string };

export function isProviderProtocol(value: unknown): value is ProviderProtocol {
  return value === "openai-compatible" || value === "anthropic" || value === "gemini";
}

function requestObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

const providerFields = ["name", "protocol", "baseUrl", "apiKey", "defaultModel", "enabled"] as const;

/** Structural input validation; server-only endpoint policy is applied separately. */
export function parseUpdateAiProviderRequest(value: unknown): UpdateAiProviderRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !(providerFields as readonly string[]).includes(key))) return null;
  const result: UpdateAiProviderRequest = {};
  for (const key of providerFields) {
    if (!Object.hasOwn(value, key)) continue;
    const input = value[key];
    if (key === "enabled") {
      if (typeof input !== "boolean") return null;
      result.enabled = input;
    } else if (key === "protocol") {
      if (!isProviderProtocol(input)) return null;
      result.protocol = input;
    } else {
      const max = key === "name" ? 80 : key === "defaultModel" ? 200 : key === "baseUrl" ? 2048 : 4096;
      const parsed = trimmedString(input, max);
      if (parsed === null || (key === "apiKey" && /[\s\p{Cc}]/u.test(parsed))) return null;
      result[key] = parsed;
    }
  }
  return result;
}

export function parseCreateAiProviderRequest(value: unknown): CreateAiProviderRequest | null {
  const parsed = parseUpdateAiProviderRequest(value);
  if (!parsed || !providerFields.every((key) => Object.hasOwn(parsed, key))) return null;
  return parsed as CreateAiProviderRequest;
}

export function parseInvestigateRequest(value: unknown): InvestigateRequest | null {
  if (!requestObject(value) || Object.keys(value).length !== 3 ||
      !Object.keys(value).every((key) => ["providerId", "providerRevision", "model"].includes(key))) return null;
  if (typeof value.providerId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.providerId) ||
      typeof value.providerRevision !== "number" || !Number.isSafeInteger(value.providerRevision) || value.providerRevision < 1) return null;
  const model = trimmedString(value.model, 200);
  return model === null ? null : { providerId: value.providerId, providerRevision: value.providerRevision, model };
}

/** Explicit server-configured metadata for pinned Linux agent installation. */
export type AgentInstallConfig = {
  hubUrl: string;
  version: string;
  repository: string;
} & ({ mode: "https"; installerUrl: string } | { mode: "loopback-development" });

/** Periodic host telemetry message emitted by an enrolled agent. */
export type AgentTelemetry = {
  type: "telemetry";
  timestamp: string;
  /**
   * Optional original collection time (UTC RFC 3339) for offline-queued samples that
   * were re-stamped at flush time. Absent on live samples; validated like `timestamp`
   * but against the 24h queued-sample window and never more than MAX_CLOCK_SKEW_MS
   * ahead of `timestamp`.
   */
  sampledAt?: string;
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
  networkRxBytes: number;
  networkTxBytes: number;
  uptimeSeconds: number;
  configHashes: Record<string, string>;
};
/** Oldest telemetry timestamp the Hub accepts (queued samples are re-stamped at send time). */
export const MAX_TELEMETRY_AGE_MS = 120_000;
/** Maximum future clock skew accepted on agent timestamps. */
export const MAX_CLOCK_SKEW_MS = 5_000;
/**
 * Oldest `sampledAt` the Hub accepts on a backfilled (offline-queued) sample: 24 hours,
 * matching the agent's durable queue max age (`OPSPILOT_QUEUE_MAX_AGE_SECONDS` default).
 */
export const MAX_QUEUED_TELEMETRY_AGE_MS = 86_400_000;
/** Maximum config hash entries carried in one telemetry frame. */
export const MAX_CONFIG_HASH_ENTRIES = 20;

/**
 * Parses a canonical UTC RFC 3339 timestamp (`Z`, optional 1-3 digit fraction) and bounds it
 * to `[now - maxPastMs, now + MAX_CLOCK_SKEW_MS]`; returns epoch milliseconds or null.
 */
export function parseAgentTimestamp(
  value: unknown,
  now = Date.now(),
  maxPastMs = MAX_TELEMETRY_AGE_MS,
): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return null;
  const fraction = match[7] ?? "";
  const ms = fraction ? Number(fraction) * (fraction.length === 1 ? 100 : fraction.length === 2 ? 10 : 1) : 0;
  const time = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6], ms);
  if (!Number.isFinite(time)) return null;
  const canonical = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${String(ms).padStart(3, "0")}Z`;
  if (new Date(time).toISOString() !== canonical) return null;
  if (time < now - maxPastMs || time > now + MAX_CLOCK_SKEW_MS) return null;
  return time;
}

const TELEMETRY_KEYS = [
  "type",
  "timestamp",
  "cpuPercent",
  "memoryPercent",
  "diskPercent",
  "networkRxBytes",
  "networkTxBytes",
  "uptimeSeconds",
  "configHashes",
] as const;

const TELEMETRY_COUNTERS = ["networkRxBytes", "networkTxBytes", "uptimeSeconds"] as const;

/**
 * Accepts only the exact telemetry shape: finite percentages in [0, 100] (NaN/Inf rejected),
 * non-negative safe-integer counters, a bounded canonical timestamp and bounded config hashes.
 * The frame carries exactly the 9 base keys, plus the optional `sampledAt` (10 keys) for
 * offline-queued samples that were re-stamped at flush time: `sampledAt` must be a canonical
 * UTC timestamp within `[now - MAX_QUEUED_TELEMETRY_AGE_MS, now + MAX_CLOCK_SKEW_MS]` and no
 * more than `MAX_CLOCK_SKEW_MS` ahead of `timestamp`. Invalid or out-of-bounds values reject
 * the whole frame.
 */
export function parseTelemetry(value: unknown, now = Date.now()): AgentTelemetry | null {
  if (!requestObject(value) || value.type !== "telemetry") return null;
  const hasSampledAt = Object.hasOwn(value, "sampledAt");
  if (
    Object.keys(value).length !== TELEMETRY_KEYS.length + (hasSampledAt ? 1 : 0) ||
    !TELEMETRY_KEYS.every((key) => Object.hasOwn(value, key))
  ) {
    return null;
  }
  const timestampMs = parseAgentTimestamp(value.timestamp, now);
  if (timestampMs === null) return null;
  if (hasSampledAt) {
    const sampledAtMs = parseAgentTimestamp(value.sampledAt, now, MAX_QUEUED_TELEMETRY_AGE_MS);
    if (sampledAtMs === null || sampledAtMs > timestampMs + MAX_CLOCK_SKEW_MS) return null;
  }
  for (const key of ["cpuPercent", "memoryPercent", "diskPercent"] as const) {
    if (!finitePercent(value[key])) return null;
  }
  for (const key of TELEMETRY_COUNTERS) {
    const counter = value[key];
    if (typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 0) return null;
  }
  const hashes = value.configHashes;
  if (typeof hashes !== "object" || hashes === null || Array.isArray(hashes)) return null;
  const entries = Object.entries(hashes);
  if (entries.length > MAX_CONFIG_HASH_ENTRIES) return null;
  for (const [path, checksum] of entries) {
    if (!path.startsWith("/") || path.length > 256 || !/^[a-f0-9]{64}$/.test(checksum)) return null;
  }
  return value as AgentTelemetry;
}

/**
 * Wire protocol version understood by this Hub; agents above it are refused on hello.
 * v3 adds the envelope-level replay fields (`seq`/`msgId`) that strict per-type parsers
 * strip before validation; v1/v2 agents remain accepted.
 */
export const PROTOCOL_VERSION = 3;
/** Oldest agent wire protocol version still accepted. */
export const MIN_PROTOCOL_VERSION = 1;

/**
 * Capabilities an agent may advertise; the Hub negotiates the intersection with this list.
 * `workloads` is opt-in and sits immediately before `config_diffs`: agents advertise it
 * only when OPSPILOT_WORKLOADS_DOCKER or OPSPILOT_WORKLOADS_SYSTEMD is true. `config_diffs`
 * is opt-in: agents only advertise it when OPSPILOT_CONFIG_DIFFS=true. `host_signals` is
 * always advertised and stays silent until hello_ack includes it. `security_events` is
 * opt-in (ack-gated like `config_diffs`): the Hub ignores `security_events` frames from
 * agents that never negotiated it. Older agents that never advertise a name keep working.
 * Hello ignores unknown names; enrollment rejects them.
 */
export const AGENT_CAPABILITIES = ["telemetry", "systemd_status", "diagnostics", "workloads", "config_diffs", "host_signals", "security_events"] as const;

/** Union of advertised agent capability names. */
export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

/** First frame an agent sends on an authenticated socket: version and capability report. */
export type AgentHello = {
  type: "hello";
  protocolVersion: number;
  agentVersion: string;
  capabilities: AgentCapability[];
};

/** Hub reply recording the negotiated protocol version and capability intersection. */
export type HelloAck = {
  type: "hello_ack";
  protocolVersion: number;
  capabilities: AgentCapability[];
};

/** Validates an advertised capability list: known names only, no duplicates, bounded length. */
export function parseAgentCapabilities(value: unknown): AgentCapability[] | null {
  if (!Array.isArray(value) || value.length > AGENT_CAPABILITIES.length) return null;
  const out: AgentCapability[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !(AGENT_CAPABILITIES as readonly string[]).includes(item)) return null;
    if (out.includes(item as AgentCapability)) return null;
    out.push(item as AgentCapability);
  }
  return out;
}

/** Intersection of requested capabilities with the Hub-supported set, in canonical order. */
export function negotiateCapabilities(requested: readonly AgentCapability[]): AgentCapability[] {
  return AGENT_CAPABILITIES.filter((capability) => requested.includes(capability));
}

/** Accepts only the exact hello shape with a supported protocol version and bounded version string. */
export function parseAgentHello(value: unknown): AgentHello | null {
  if (!requestObject(value) || value.type !== "hello" || Object.keys(value).length !== 4) return null;
  if (
    typeof value.protocolVersion !== "number" ||
    !Number.isSafeInteger(value.protocolVersion) ||
    value.protocolVersion < MIN_PROTOCOL_VERSION ||
    value.protocolVersion > PROTOCOL_VERSION
  ) {
    return null;
  }
  const agentVersion = trimmedString(value.agentVersion, 40);
  if (agentVersion === null || !Array.isArray(value.capabilities) || value.capabilities.length > 32) return null;
  // Forward compatibility: keep only known capability names; unknown or duplicate entries are ignored.
  const capabilities: AgentCapability[] = [];
  for (const item of value.capabilities) {
    if (typeof item === "string" && (AGENT_CAPABILITIES as readonly string[]).includes(item) && !capabilities.includes(item as AgentCapability)) {
      capabilities.push(item as AgentCapability);
    }
  }
  return { type: "hello", protocolVersion: value.protocolVersion, agentVersion, capabilities };
}

/** Enrollment body: one-use token, hostname, agent version and optional protocol/capabilities. */
export type EnrollRequest = {
  token: string;
  hostname: string;
  version: string;
  protocolVersion: number;
  capabilities: AgentCapability[];
};

const ENROLL_KEYS = ["token", "hostname", "version", "protocolVersion", "capabilities"] as const;

/** Strict enrollment parser; unknown keys, empty token/hostname or unknown capabilities reject. */
export function parseEnrollRequest(value: unknown): EnrollRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.every((key) => (ENROLL_KEYS as readonly string[]).includes(key))) return null;
  const token = trimmedString(value.token, 256);
  const hostname = trimmedString(value.hostname, 100);
  if (token === null || hostname === null) return null;
  const version = Object.hasOwn(value, "version") ? trimmedString(value.version, 40) : "dev";
  if (version === null) return null;
  let protocolVersion = 1;
  if (Object.hasOwn(value, "protocolVersion")) {
    if (
      typeof value.protocolVersion !== "number" ||
      !Number.isSafeInteger(value.protocolVersion) ||
      value.protocolVersion < MIN_PROTOCOL_VERSION ||
      value.protocolVersion > PROTOCOL_VERSION
    ) {
      return null;
    }
    protocolVersion = value.protocolVersion;
  }
  let capabilities: AgentCapability[] = [];
  if (Object.hasOwn(value, "capabilities")) {
    const parsed = parseAgentCapabilities(value.capabilities);
    if (parsed === null) return null;
    capabilities = parsed;
  }
  return { token, hostname, version, protocolVersion, capabilities };
}

export const MAX_SYSTEMD_REPORT_BYTES = 512;
export const SYSTEMD_STALE_AFTER_SECONDS = 60;

export type SystemdState = "running" | "stopped" | "failed" | "unknown";
type SystemdReportBody =
  | { status: "observed"; unit: string; state: SystemdState }
  | { status: "disabled" }
  | { status: "unsupported"; unit: string }
  | { status: "unavailable"; unit?: string };

/** Agent-initiated snapshot of one locally configured systemd service (or collection status). */
export type SystemdReport = {
  type: "systemd_status";
  version: 1;
  observedAt: string;
} & SystemdReportBody;

/** Accept only the exact v1 shape and a recent canonical UTC millisecond timestamp. */
export function parseSystemdReport(value: unknown, now = Date.now()): SystemdReport | null {
  if (!requestObject(value) || value.type !== "systemd_status" || value.version !== 1 ||
      typeof value.observedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.observedAt)) return null;
  const time = Date.parse(value.observedAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value.observedAt ||
      time < now - 120_000 || time > now + 5_000) return null;

  const { unit, status, state } = value;
  const hasUnit = Object.hasOwn(value, "unit");
  if (hasUnit && (typeof unit !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,71}\.service(?![\s\S])/.test(unit))) return null;
  const size = Object.keys(value).length;
  switch (status) {
    case "observed":
      if (!hasUnit || size !== 6 ||
          (state !== "running" && state !== "stopped" && state !== "failed" && state !== "unknown")) return null;
      break;
    case "unsupported":
      if (!hasUnit || size !== 5) return null;
      break;
    case "disabled":
      if (hasUnit || size !== 4) return null;
      break;
    case "unavailable":
      if (size !== (hasUnit ? 5 : 4)) return null;
      break;
    default:
      return null;
  }
  return value as SystemdReport;
}
/** Maximum UTF-8 bytes of one workload inventory frame (well below the 64 KiB WS limit). */
export const MAX_WORKLOAD_INVENTORY_BYTES = 16 * 1024;
/** Maximum workload entries in one inventory report. */
export const MAX_WORKLOADS_PER_REPORT = 64;
/** Maximum workload rows returned by one fleet list page. */
export const WORKLOAD_LIST_LIMIT = 200;
/** Display freshness window for agent-collected workload inventory. */
export const WORKLOAD_STALE_AFTER_SECONDS = 120;
/** Highest CPU percent a workload may report (256 cores at 100%). */
export const MAX_WORKLOAD_CPU_PERCENT = 25_600;

export type WorkloadRuntime = "systemd" | "docker";
export type WorkloadState = "running" | "stopped" | "failed" | "unknown";
export type WorkloadCollectionStatus = "ok" | "disabled" | "unsupported" | "unavailable";
export type WorkloadCollector = "docker" | "systemd";
export type WorkloadUnavailableReason =
  | "docker_cli_missing"
  | "docker_daemon_unreachable"
  | "systemd_manager_missing"
  | "permission_denied"
  | "command_failed"
  | "command_timeout"
  | "output_overflow";

const WORKLOAD_UNAVAILABLE_REASONS: readonly string[] = [
  "docker_cli_missing",
  "docker_daemon_unreachable",
  "systemd_manager_missing",
  "permission_denied",
  "command_failed",
  "command_timeout",
  "output_overflow",
];
const WORKLOAD_COLLECTORS: readonly string[] = ["docker", "systemd"];
const dockerContainerNamePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const systemdUnitNamePattern = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,71}\.service$/;

/** One measured workload inside an inventory report; resource fields are optional and nullable. */
export type WorkloadEntry = {
  name: string;
  runtime: WorkloadRuntime;
  state: WorkloadState;
  cpuPercent?: number | null;
  memoryBytes?: number | null;
};

type WorkloadInventoryBody =
  | { status: "ok"; workloads: WorkloadEntry[]; skipped?: WorkloadCollector[] }
  | { status: "disabled" }
  | { status: "unsupported"; reason?: WorkloadUnavailableReason }
  | { status: "unavailable"; reason: WorkloadUnavailableReason };

/** Agent-initiated snapshot of the opt-in read-only Docker/systemd workload inventory. */
export type WorkloadInventoryReport = {
  type: "workload_inventory";
  version: 1;
  observedAt: string;
} & WorkloadInventoryBody;

const WORKLOAD_ENTRY_KEYS: Record<string, true> = {
  name: true, runtime: true, state: true, cpuPercent: true, memoryBytes: true,
};

function parseWorkloadEntry(value: unknown): WorkloadEntry | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length < 3 || keys.length > 5 || !keys.every(k => WORKLOAD_ENTRY_KEYS[k]) ||
      !("name" in value) || !("runtime" in value) || !("state" in value)) return null;
  const { name, runtime, state, cpuPercent, memoryBytes } = value;
  if (typeof name !== "string" || typeof runtime !== "string" || typeof state !== "string") return null;
  if (runtime !== "docker" && runtime !== "systemd") return null;
  if (runtime === "docker" ? !dockerContainerNamePattern.test(name) : !systemdUnitNamePattern.test(name)) return null;
  if (state !== "running" && state !== "stopped" && state !== "failed" && state !== "unknown") return null;
  if (Object.hasOwn(value, "cpuPercent") && cpuPercent !== null &&
      (typeof cpuPercent !== "number" || !Number.isFinite(cpuPercent) || cpuPercent < 0 || cpuPercent > MAX_WORKLOAD_CPU_PERCENT)) return null;
  if (Object.hasOwn(value, "memoryBytes") && memoryBytes !== null &&
      (typeof memoryBytes !== "number" || !Number.isSafeInteger(memoryBytes) || memoryBytes < 0)) return null;
  return value as WorkloadEntry;
}

/** Accept only the exact v1 shape, bounded item count and a recent canonical UTC millisecond timestamp. */
export function parseWorkloadInventory(value: unknown, now = Date.now()): WorkloadInventoryReport | null {
  if (!requestObject(value) || value.type !== "workload_inventory" || value.version !== 1 ||
      typeof value.observedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.observedAt)) return null;
  const time = Date.parse(value.observedAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value.observedAt ||
      time < now - 120_000 || time > now + 5_000) return null;

  const size = Object.keys(value).length;
  const { status, reason, skipped, workloads } = value;
  const hasReason = Object.hasOwn(value, "reason");
  const hasSkipped = Object.hasOwn(value, "skipped");
  const hasWorkloads = Object.hasOwn(value, "workloads");
  const validReason = typeof reason === "string" && WORKLOAD_UNAVAILABLE_REASONS.includes(reason);

  switch (status) {
    case "ok": {
      if (!hasWorkloads || hasReason || size !== (hasSkipped ? 6 : 5)) return null;
      if (!Array.isArray(workloads) || workloads.length > MAX_WORKLOADS_PER_REPORT) return null;
      const seen = new Set<string>();
      for (const entry of workloads) {
        const parsed = parseWorkloadEntry(entry);
        if (!parsed) return null;
        const key = `${parsed.runtime}:${parsed.name}`;
        if (seen.has(key)) return null;
        seen.add(key);
      }
      if (hasSkipped) {
        if (!Array.isArray(skipped) || skipped.length > 2) return null;
        const set = new Set<string>();
        for (const collector of skipped) {
          if (typeof collector !== "string" || !WORKLOAD_COLLECTORS.includes(collector) || set.has(collector)) return null;
          set.add(collector);
        }
      }
      return value as WorkloadInventoryReport;
    }
    case "disabled":
      if (hasReason || hasSkipped || hasWorkloads || size !== 4) return null;
      return value as WorkloadInventoryReport;
    case "unsupported":
      if (hasSkipped || hasWorkloads || size !== (hasReason ? 5 : 4) || (hasReason && !validReason)) return null;
      return value as WorkloadInventoryReport;
    case "unavailable":
      if (hasSkipped || hasWorkloads || size !== 5 || !hasReason || !validReason) return null;
      return value as WorkloadInventoryReport;
    default:
      return null;
  }
}

/** Hub-to-agent request to run an allowlisted read-only diagnostic tool. */
export type DiagnosticRequest = {
  type: "diagnostic_request";
  requestId: string;
  tool: DiagnosticTool;
  service?: string;
};

/** Agent-to-hub response carrying bounded diagnostic tool output. */
export type DiagnosticResult = {
  type: "diagnostic_result";
  requestId: string;
  tool: string;
  ok: boolean;
  content: string;
};

/**
 * Maximum characters of diagnostic tool output accepted in one `diagnostic_result`
 * frame (the WS frame itself is already capped at MAX_WS_MESSAGE_BYTES). The Hub
 * minimizes further per tool before storage.
 */
export const MAX_DIAGNOSTIC_RESULT_CONTENT_CHARS = 16_000;

const DIAGNOSTIC_RESULT_KEYS = ["type", "requestId", "tool", "ok", "content"] as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Strict validation of a `diagnostic_result` frame: exact key set, UUID requestId
 * (only the Hub mints these), allowlisted tool, boolean ok and bounded string
 * content. Anything else is rejected before it can reach the evidence pipeline.
 */
export function parseDiagnosticResult(value: unknown): DiagnosticResult | null {
  if (!requestObject(value) || value.type !== "diagnostic_result") return null;
  const keys = Object.keys(value);
  if (keys.length !== DIAGNOSTIC_RESULT_KEYS.length || !DIAGNOSTIC_RESULT_KEYS.every((key) => Object.hasOwn(value, key))) return null;
  if (typeof value.requestId !== "string" || !UUID_PATTERN.test(value.requestId)) return null;
  if (!safeTool(value.tool)) return null;
  if (typeof value.ok !== "boolean") return null;
  if (typeof value.content !== "string" || value.content.length > MAX_DIAGNOSTIC_RESULT_CONTENT_CHARS) return null;
  return value as DiagnosticResult;
}

/** Structured AI-generated diagnostic hypothesis constrained to cited evidence. */
export type Diagnosis = {
  probable_cause: string;
  confidence: "low" | "medium" | "high";
  evidence_ids: string[];
  missing_evidence: string[];
  recommended_checks: string[];
};

/** Deterministic, transparent reason tags produced by evidence-relevance scoring. */
export type EvidenceRelevanceSignal =
  | "cited_by_hypothesis"
  | "error_signal"
  | "category_match"
  | "keyword_overlap"
  | "source_priority";

/** Deterministic relevance data attached to an evidence item; computed without any LLM call. */
export type EvidenceRelevance = {
  /** Integer 0-100; higher means more relevant to the incident. */
  score: number;
  /** True only when the latest AI hypothesis cited this evidence ID. */
  cited: boolean;
  matchedSignals: EvidenceRelevanceSignal[];
};

/** An evidence item carrying its deterministic relevance annotation. */
export type ScoredEvidenceItem = {
  id: string;
  source: string;
  content: string;
  created_at: string | null;
  relevance: EvidenceRelevance;
};

/** Type guard verifying that a value is an allowlisted diagnostic tool name. */
export function safeTool(x: unknown): x is DiagnosticTool {
  return typeof x === "string" && (ALLOWED_TOOLS as readonly string[]).includes(x);
}

/** Type guard verifying that a value is a finite percentage in [0, 100]. */
export function finitePercent(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 100;
}

/** Host summary with latest status and most recent metric sample. */
export type Host = {
  id: string;
  hostname: string;
  version: string;
  protocol_version: number | null;
  capabilities: AgentCapability[];
  status: "online" | "offline";
  last_seen_at: string | null;
  created_at: string;
  sampled_at: string | null;
  cpu_percent: number | null;
  memory_percent: number | null;
  disk_percent: number | null;
};

/** Effective alert limits in percent; null disables that threshold. */
export type HostThresholds = {
  cpu_percent: number | null;
  memory_percent: number | null;
  disk_percent: number | null;
};

/** Persisted per-metric alert condition state used for breach and cooldown tracking. */
export type AlertCondition = {
  agent_id: string;
  metric: "cpu" | "memory" | "disk";
  state: "ok" | "breaching" | "breached" | "cooldown";
  consecutive: number;
  cooldown_until: string | null;
  incident_id: string | null;
  updated_at: string;
};

/** Body accepted by `PUT /api/hosts/:id/thresholds`: at least one limit, each null or 0-100 finite. */
export type UpdateHostThresholdsRequest = Partial<Record<keyof HostThresholds, number | null>>;

const THRESHOLD_KEYS = ["cpu_percent", "memory_percent", "disk_percent"] as const;

/** Strict threshold update parser: known keys only, non-empty, each null or a finite 0-100 number. */
export function parseThresholdsUpdate(value: unknown): UpdateHostThresholdsRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || !keys.every((key) => (THRESHOLD_KEYS as readonly string[]).includes(key))) return null;
  const result: UpdateHostThresholdsRequest = {};
  for (const key of keys) {
    const input = value[key];
    if (input !== null && !(typeof input === "number" && Number.isFinite(input) && input >= 0 && input <= 100)) {
      return null;
    }
    result[key as keyof HostThresholds] = input;
  }
  return result;
}

/** Fleet host listing payload returned by `GET /api/hosts`. */
export type HostList = {
  hosts: Host[];
  total: number;
  online: number;
  limit: number;
  observed_at: string;
  stale_after_seconds: number;
  thresholds: HostThresholds;
};

/** Single time-series host metric sample returned by `GET /api/hosts/:id/metrics`. */
export type HostMetric = {
  sampled_at: string;
  cpu_percent: number;
  memory_percent: number;
  disk_percent: number;
  network_rx_bytes: number;
  network_tx_bytes: number;
};

export type HostService = {
  id: string;
  agent_id: string;
  name: string;
  runtime: "systemd" | "docker" | "process";
  state: "running" | "stopped" | "failed" | "unknown";
  source: string;
  observed_at: string;
};

/** Systemd collection status and last measured state for the requested host only. */
export type HostSystemdStatus = {
  agent_id: string;
  online: boolean;
  checked_at: string;
  report: { status: SystemdReport["status"]; observed_at: string; current: boolean } | null;
  service: (HostService & { freshness: "fresh" | "stale" }) | null;
};

export type EndpointMonitorRunCounts = { total: number; up: number; down: number };

export type EndpointMonitor = {
  id: string;
  agent_id: string | null;
  service_name: string | null;
  name: string;
  target_url: string;
  expected_status: number;
  probe_location: string;
  enabled: boolean;
  check_interval_seconds: number;
  run_counts: EndpointMonitorRunCounts;
  last_status: "up" | "down" | "unknown";
  last_http_status: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  last_checked_at: string | null;
};

export type ServicesPayload = {
  endpoints: EndpointMonitor[];
};
export type WorkloadStateCounts = {
  total: number;
  running: number;
  stopped: number;
  failed: number;
  unknown: number;
};

/** Persisted per-host workload row scoped to one inventory collection source. */
export type Workload = {
  id: string;
  agent_id: string;
  name: string;
  runtime: "systemd" | "docker" | "process";
  state: WorkloadState;
  source: string;
  observed_at: string;
  cpu_percent: number | null;
  memory_bytes: number | null;
  /** True only when this systemd row is the host's current observed unit. Not an agent wire field. */
  selected: boolean;
};

/** Latest workload-inventory collection status for one host. */
export type WorkloadCollection = {
  status: WorkloadCollectionStatus;
  reason: WorkloadUnavailableReason | null;
  skipped: WorkloadCollector[];
  observed_at: string;
  current: boolean;
};

/** Host-scoped workload inventory with per-workload freshness and host-scoped counts. */
export type HostWorkloads = {
  agent_id: string;
  online: boolean;
  checked_at: string;
  collection: WorkloadCollection | null;
  workloads: (Workload & { freshness: "fresh" | "stale" })[];
  counts: WorkloadStateCounts;
};

/** Fleet workload listing; totals and counts cover the whole fleet, not the capped page. */
export type WorkloadList = {
  workloads: Workload[];
  total: number;
  hosts_total: number;
  hosts_online: number;
  hosts_collecting: number;
  counts: WorkloadStateCounts;
  limit: number;
  observed_at: string;
  stale_after_seconds: number;
};

/** One persisted, timestamped probe execution with its actual named probe location. */
export type EndpointMonitorRun = {
  id: string;
  monitor_id: string;
  probe_location: string;
  status: "up" | "down";
  http_status: number | null;
  latency_ms: number | null;
  error: string | null;
  started_at: string;
  finished_at: string;
  created_at: string;
};

export type EndpointRunsPayload = {
  runs: EndpointMonitorRun[];
  limit: number;
};

export type CreateEndpointMonitorRequest = {
  name: string;
  targetUrl: string;
  expectedStatus: number;
  agentId: string | null;
  serviceName: string | null;
  checkIntervalSeconds: number;
  enabled: boolean;
};

export type UpdateEndpointMonitorRequest = Partial<CreateEndpointMonitorRequest>;

export const ENDPOINT_NAME_MAX = 80;
export const ENDPOINT_TARGET_URL_MAX = 2048;
export const ENDPOINT_CHECK_INTERVAL_MIN_SECONDS = 15;
export const ENDPOINT_CHECK_INTERVAL_MAX_SECONDS = 86400;
export const ENDPOINT_RUNS_LIMIT = 50;
/** Bounded per-monitor run history retained in the database. */
export const ENDPOINT_RUNS_RETENTION = 200;

const ENDPOINT_MONITOR_FIELDS = ["name", "targetUrl", "expectedStatus", "agentId", "serviceName", "checkIntervalSeconds", "enabled"];

function hasOnlyEndpointFields(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => ENDPOINT_MONITOR_FIELDS.includes(key));
}

/** Integer in range. Strings and other types are rejected; nothing is coerced with Number(). */
function integerInRange(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

/** Absent, null, or "" is null. Any other non-string is rejected. */
function optionalAgentId(value: unknown): string | null | false {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return false;
  return value;
}

/**
 * Absent or null is null. A blank string clears the name. A non-string or an
 * over-long string is rejected instead of being stored as null.
 */
function optionalServiceName(value: unknown): string | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > ENDPOINT_NAME_MAX) return false;
  return trimmed;
}

/** Structural validation of a create payload; server-side URL egress policy is applied separately. */
export function parseCreateEndpointMonitorRequest(value: unknown): CreateEndpointMonitorRequest | null {
  if (!requestObject(value) || !hasOnlyEndpointFields(value)) return null;
  const name = trimmedString(value.name, ENDPOINT_NAME_MAX);
  const targetUrl = trimmedString(value.targetUrl, ENDPOINT_TARGET_URL_MAX);
  if (!name || !targetUrl) return null;
  const expectedStatus = value.expectedStatus === undefined ? 200 : integerInRange(value.expectedStatus, 100, 599);
  if (expectedStatus === null) return null;
  const checkIntervalSeconds = value.checkIntervalSeconds === undefined
    ? 60
    : integerInRange(value.checkIntervalSeconds, ENDPOINT_CHECK_INTERVAL_MIN_SECONDS, ENDPOINT_CHECK_INTERVAL_MAX_SECONDS);
  if (checkIntervalSeconds === null) return null;
  const agentId = optionalAgentId(value.agentId);
  if (agentId === false) return null;
  const serviceName = optionalServiceName(value.serviceName);
  if (serviceName === false) return null;
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") return null;
  return { name, targetUrl, expectedStatus, agentId, serviceName, checkIntervalSeconds, enabled };
}

/** Structural validation of a patch payload; at least one field must be present. */
export function parseUpdateEndpointMonitorRequest(value: unknown): UpdateEndpointMonitorRequest | null {
  if (!requestObject(value) || !hasOnlyEndpointFields(value)) return null;
  const out: UpdateEndpointMonitorRequest = {};
  if (value.name !== undefined) {
    const name = trimmedString(value.name, ENDPOINT_NAME_MAX);
    if (!name) return null;
    out.name = name;
  }
  if (value.targetUrl !== undefined) {
    const targetUrl = trimmedString(value.targetUrl, ENDPOINT_TARGET_URL_MAX);
    if (!targetUrl) return null;
    out.targetUrl = targetUrl;
  }
  if (value.expectedStatus !== undefined) {
    const expectedStatus = integerInRange(value.expectedStatus, 100, 599);
    if (expectedStatus === null) return null;
    out.expectedStatus = expectedStatus;
  }
  if (value.agentId !== undefined) {
    const agentId = optionalAgentId(value.agentId);
    if (agentId === false) return null;
    out.agentId = agentId;
  }
  if (value.serviceName !== undefined) {
    const serviceName = optionalServiceName(value.serviceName);
    if (serviceName === false) return null;
    out.serviceName = serviceName;
  }
  if (value.checkIntervalSeconds !== undefined) {
    const checkIntervalSeconds = integerInRange(
      value.checkIntervalSeconds,
      ENDPOINT_CHECK_INTERVAL_MIN_SECONDS,
      ENDPOINT_CHECK_INTERVAL_MAX_SECONDS,
    );
    if (checkIntervalSeconds === null) return null;
    out.checkIntervalSeconds = checkIntervalSeconds;
  }
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") return null;
    out.enabled = value.enabled;
  }
  return Object.keys(out).length ? out : null;
}

// Change events and the non-causal incident timeline (deployments/config changes
// linked to incidents as temporal context only, never as claimed root cause).
export * from "./changes";

// Privacy consent gate for external AI/LLM egress and redaction options.
export * from "./privacy";

// Memory deduplication and provenance: canonical incident memories, source
// attribution, per-investigation retrieved-memory attribution and the merge parser.
export * from "./memory-provenance";

export {
  HOST_SIGNALS_STALE_AFTER_SECONDS,
  MAX_HOST_SIGNALS_BYTES,
  parseHostSignals,
  type HostInterfaceRate,
  type HostLoad,
  type HostMount,
  type HostOsIdentity,
  type HostSignalUnavailableReason,
  type HostSignalsReport,
  type HostSignalsSnapshot,
} from "./host-signals";

// Phase 1 AI Assistant contracts: persona, skills, chat threads/messages and the
// read-only chat tool allowlist.
export * from "./assistant";
