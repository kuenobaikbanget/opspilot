/**
 * IDS & security monitoring wire contracts (Stage 1).
 *
 * Agents may — strictly opt-in: the `security_events` capability must be negotiated in
 * hello/hello_ack before the Hub accepts any batch — send bounded `security_events`
 * frames describing locally detected security signals (listening-port drift,
 * file-integrity tampering, fail2ban/crowdsec actions). The Hub re-validates and
 * re-redacts everything it receives. Agents can never claim the Hub-originated
 * `hub_auth` source, and every field is bounded before it reaches storage.
 *
 * Measured signals (`security_events`) stay distinct from escalated `incidents`, AI
 * hypotheses and human-confirmed resolutions: low/medium events never open incidents.
 */

import { parseAgentTimestamp } from "./index";

/** Maximum UTF-8 bytes of one whole `security_events` WebSocket frame. */
export const MAX_SECURITY_EVENTS_BYTES = 32 * 1024;
/** Maximum events carried in one `security_events` batch. */
export const MAX_SECURITY_EVENTS_PER_BATCH = 50;
/** Oldest accepted `observedAt`: buffered/aggregated windows may arrive up to 15 minutes late. */
export const MAX_SECURITY_EVENT_AGE_MS = 15 * 60 * 1000;

export const MAX_SECURITY_RULE_NAME_CHARS = 120;
export const MAX_SECURITY_SRC_IP_CHARS = 64;
export const MAX_SECURITY_TARGET_SERVICE_CHARS = 100;
export const MAX_SECURITY_EVENT_COUNT = 1_000_000;
export const MAX_SECURITY_WINDOW_SECONDS = 86_400;
export const MAX_SECURITY_SUMMARY_CHARS = 500;
export const MAX_SECURITY_DETAILS_KEYS = 16;
export const MAX_SECURITY_DETAIL_KEY_CHARS = 64;
export const MAX_SECURITY_DETAIL_VALUE_CHARS = 256;

/** Every security event source; `hub_auth` is recorded by the Hub itself, never by agents. */
export const SECURITY_EVENT_SOURCES = [
  "hub_auth",
  "agent_port_drift",
  "agent_fim",
  "ids_fail2ban",
  "ids_crowdsec",
] as const;
export type SecurityEventSource = (typeof SECURITY_EVENT_SOURCES)[number];

/** Sources an agent may claim on the wire; `hub_auth` is always rejected from agents. */
export const AGENT_SECURITY_EVENT_SOURCES = [
  "agent_port_drift",
  "agent_fim",
  "ids_fail2ban",
  "ids_crowdsec",
] as const;
export type AgentSecurityEventSource = (typeof AGENT_SECURITY_EVENT_SOURCES)[number];

export const SECURITY_EVENT_CATEGORIES = [
  "auth_failure",
  "agent_auth_failure",
  "port_exposed",
  "config_tamper",
  "ssh_bruteforce",
  "web_scan",
  "web_exploit",
  "ban_action",
  "runtime_alert",
  "other",
] as const;
export type SecurityEventCategory = (typeof SECURITY_EVENT_CATEGORIES)[number];

export const SECURITY_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type SecuritySeverity = (typeof SECURITY_SEVERITIES)[number];

/** Human triage states for a measured security event (distinct from severity and incidents). */
export const SECURITY_TRIAGE_STATUSES = ["open", "acknowledged", "dismissed"] as const;
export type SecurityTriageStatus = (typeof SECURITY_TRIAGE_STATUSES)[number];

/** Maximum UTF-16 chars of an optional human triage note. */
export const MAX_SECURITY_TRIAGE_NOTE_CHARS = 500;

/** One validated security signal inside an agent `security_events` batch. */
export type AgentSecurityEventItem = {
  source: AgentSecurityEventSource;
  category: SecurityEventCategory;
  severity: SecuritySeverity;
  ruleName: string;
  srcIp: string | null;
  targetService: string | null;
  eventCount: number;
  windowSeconds: number;
  summary: string;
  details: Record<string, string | number | boolean | null>;
  /** Canonical UTC RFC 3339 timestamp (validated with `parseAgentTimestamp`). */
  observedAt: string;
};

/** Agent-to-hub batch of bounded security signals (opt-in capability `security_events`). */
export type AgentSecurityEventsFrame = {
  type: "security_events";
  events: AgentSecurityEventItem[];
};

/** One persisted security event as returned by the admin API (snake_case mirrors the row). */
export type SecurityEventRecord = {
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
  details: Record<string, string | number | boolean | null>;
  incident_id: string | null;
  triage_status: SecurityTriageStatus;
  triaged_at: string | null;
  triaged_by: string | null;
  triage_note: string | null;
  observed_at: string;
  created_at: string;
};

/** `GET /api/security/events` response. */
export type SecurityEventsListResponse = {
  events: SecurityEventRecord[];
  total: number;
  limit: number;
  offset: number;
};

/** `GET /api/security/events/:id` response. */
export type SecurityEventResponse = {
  event: SecurityEventRecord;
};

/** `GET /api/security/summary` response: counts over the requested trailing window. */
export type SecuritySummaryResponse = {
  window_hours: number;
  total: number;
  escalated: number;
  by_severity: Record<SecuritySeverity, number>;
  by_source: Record<SecurityEventSource, number>;
  by_triage: Record<SecurityTriageStatus, number>;
  top_categories: { category: SecurityEventCategory; count: number }[];
};

/** `POST /api/security/events/:id/escalate` response (`created` false on idempotent reuse). */
export type EscalateSecurityEventResponse = {
  ok: true;
  id: string;
  incident_id: string;
  created: boolean;
};

/** `POST /api/security/events/:id/triage` request body (strict: exact keys). */
export type TriageSecurityEventRequest = {
  status: SecurityTriageStatus;
  note?: string;
};

/** `POST /api/security/events/:id/triage` response. */
export type TriageSecurityEventResponse = {
  ok: true;
  id: string;
  triage_status: SecurityTriageStatus;
  triaged_at: string | null;
  triaged_by: string | null;
  triage_note: string | null;
};

const SECURITY_EVENT_ITEM_KEYS = [
  "source",
  "category",
  "severity",
  "ruleName",
  "srcIp",
  "targetService",
  "eventCount",
  "windowSeconds",
  "summary",
  "details",
  "observedAt",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function trimmedString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

function isValidIPv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  // Canonical dotted quads only: no leading zeros (avoid octal ambiguity).
  return parts.every((part) => /^\d{1,3}$/.test(part) && (part === "0" || !part.startsWith("0")) && Number(part) <= 255);
}

function isValidIPv6(value: string): boolean {
  // Zone identifiers and CIDR suffixes are not plain addresses.
  if (value.includes("%") || value.includes("/")) return false;
  let address = value;
  // An embedded IPv4 tail (e.g. "::ffff:192.0.2.1") counts as the final two groups.
  const embedded = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (embedded) {
    if (!isValidIPv4(embedded[2])) return false;
    address = `${embedded[1]}0:0`;
  } else if (address.includes(".")) {
    return false;
  }
  const halves = address.split("::");
  if (halves.length > 2) return false;
  const countGroups = (part: string): number => {
    if (part === "") return 0;
    const groups = part.split(":");
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return -1;
    }
    return groups.length;
  };
  const left = countGroups(halves[0]);
  if (left < 0) return false;
  if (halves.length === 1) return left === 8;
  const right = countGroups(halves[1]);
  if (right < 0) return false;
  // "::" must compress at least one group.
  return left + right < 8;
}

/** True for a bounded plain IPv4 or IPv6 address string (no zones, brackets or CIDR). */
export function isValidSecuritySrcIp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SECURITY_SRC_IP_CHARS &&
    (isValidIPv4(value) || isValidIPv6(value))
  );
}

/**
 * Strict `details` validator: a flat object with at most 16 bounded keys whose values
 * are string (<= 256 chars), finite number, boolean or null. Nested objects, arrays
 * and every other type are rejected — never coerced or silently dropped.
 */
function parseSecurityDetails(value: unknown): Record<string, string | number | boolean | null> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_SECURITY_DETAILS_KEYS) return null;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of entries) {
    if (key.length === 0 || key.length > MAX_SECURITY_DETAIL_KEY_CHARS) return null;
    if (typeof item === "string") {
      if (item.length > MAX_SECURITY_DETAIL_VALUE_CHARS) return null;
      out[key] = item;
    } else if (typeof item === "number") {
      if (!Number.isFinite(item)) return null;
      out[key] = item;
    } else if (typeof item === "boolean" || item === null) {
      out[key] = item;
    } else {
      return null;
    }
  }
  return out;
}

function parseSecurityEventItem(value: unknown, now: number): AgentSecurityEventItem | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== SECURITY_EVENT_ITEM_KEYS.length ||
    !SECURITY_EVENT_ITEM_KEYS.every((key) => Object.hasOwn(value, key))
  ) {
    return null;
  }

  // Agents must never spoof the Hub-originated "hub_auth" source.
  const source = value.source;
  if (typeof source !== "string" || !(AGENT_SECURITY_EVENT_SOURCES as readonly string[]).includes(source)) return null;

  const category = value.category;
  if (typeof category !== "string" || !(SECURITY_EVENT_CATEGORIES as readonly string[]).includes(category)) return null;

  const severity = value.severity;
  if (typeof severity !== "string" || !(SECURITY_SEVERITIES as readonly string[]).includes(severity)) return null;

  const ruleName = trimmedString(value.ruleName, MAX_SECURITY_RULE_NAME_CHARS);
  if (ruleName === null) return null;

  let srcIp: string | null = null;
  if (value.srcIp !== null) {
    if (!isValidSecuritySrcIp(value.srcIp)) return null;
    srcIp = value.srcIp;
  }

  let targetService: string | null = null;
  if (value.targetService !== null) {
    targetService = trimmedString(value.targetService, MAX_SECURITY_TARGET_SERVICE_CHARS);
    if (targetService === null) return null;
  }

  const eventCount = value.eventCount;
  if (
    typeof eventCount !== "number" ||
    !Number.isSafeInteger(eventCount) ||
    eventCount < 1 ||
    eventCount > MAX_SECURITY_EVENT_COUNT
  ) {
    return null;
  }

  const windowSeconds = value.windowSeconds;
  if (
    typeof windowSeconds !== "number" ||
    !Number.isSafeInteger(windowSeconds) ||
    windowSeconds < 0 ||
    windowSeconds > MAX_SECURITY_WINDOW_SECONDS
  ) {
    return null;
  }

  const summary = trimmedString(value.summary, MAX_SECURITY_SUMMARY_CHARS);
  if (summary === null) return null;

  const details = parseSecurityDetails(value.details);
  if (details === null) return null;

  if (typeof value.observedAt !== "string") return null;
  const observedAtMs = parseAgentTimestamp(value.observedAt, now, MAX_SECURITY_EVENT_AGE_MS);
  if (observedAtMs === null) return null;

  return {
    source: source as AgentSecurityEventSource,
    category: category as SecurityEventCategory,
    severity: severity as SecuritySeverity,
    ruleName,
    srcIp,
    targetService,
    eventCount,
    windowSeconds,
    summary,
    details,
    observedAt: value.observedAt,
  };
}

/**
 * Strict validator for `security_events` frames: exact key sets at both levels, a
 * bounded batch size and whole-frame byte cap, agent-safe sources only (never
 * `hub_auth`), validated IPs, flat bounded `details`, and canonical timestamps within
 * the buffered-window age bound. Returns a normalized copy; null on any deviation —
 * unknown keys are rejected, never ignored.
 */
export function parseSecurityEventsFrame(value: unknown, now = Date.now()): AgentSecurityEventsFrame | null {
  if (!isRecord(value) || value.type !== "security_events") return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "type") || !Object.hasOwn(value, "events")) return null;
  if (byteLength(JSON.stringify(value)) > MAX_SECURITY_EVENTS_BYTES) return null;
  const events = value.events;
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_SECURITY_EVENTS_PER_BATCH) return null;
  const parsed: AgentSecurityEventItem[] = [];
  for (const item of events) {
    const event = parseSecurityEventItem(item, now);
    if (event === null) return null;
    parsed.push(event);
  }
  return { type: "security_events", events: parsed };
}

/**
 * Strict validator for the `POST /api/security/events/:id/triage` body: exact key
 * set (`status` required, `note` optional — unknown keys are rejected, never
 * ignored), `status` must be one of SECURITY_TRIAGE_STATUSES, and `note` when
 * present must be a string of 1..MAX_SECURITY_TRIAGE_NOTE_CHARS chars after
 * trimming. Returns a normalized copy; null on any deviation.
 */
export function parseTriageSecurityEventRequest(value: unknown): TriageSecurityEventRequest | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  const allowed = new Set(["status", "note"]);
  if (!keys.every((key) => allowed.has(key))) return null;
  if (!Object.hasOwn(value, "status")) return null;

  const status = value.status;
  if (typeof status !== "string" || !(SECURITY_TRIAGE_STATUSES as readonly string[]).includes(status)) return null;

  let note: string | undefined;
  if (Object.hasOwn(value, "note")) {
    if (typeof value.note !== "string") return null;
    const trimmed = value.note.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_SECURITY_TRIAGE_NOTE_CHARS) return null;
    note = trimmed;
  }

  return note === undefined ? { status: status as SecurityTriageStatus } : { status: status as SecurityTriageStatus, note };
}
