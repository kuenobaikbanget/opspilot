/**
 * Host/agent lifecycle, admin session management and list-pagination contracts.
 *
 * Shared by the Hub (route handlers), the Web client (typed API calls) and tests.
 * Everything here is a pure, side-effect-free contract: no I/O, no environment reads.
 * Secrets (rotated agent credentials) are transport-only and never persisted.
 */

import type {
  AlertCondition,
  DiagnosticTool,
  Host,
  HostList,
  HostThresholds,
} from "./index";

/** Default page size for `GET /api/hosts` and `GET /api/incidents`. */
export const LIST_DEFAULT_LIMIT = 100;
/** Maximum page size for `GET /api/hosts` and `GET /api/incidents`. */
export const LIST_MAX_LIMIT = 200;
/** Maximum length of the optional hostname filter `?q=` on `GET /api/hosts`. */
export const HOST_QUERY_MAX_LENGTH = 100;
/** Maximum number of `service_status` probes planned for one investigation. */
export const MAX_SERVICE_STATUS_PROBES = 3;
/** Maximum number of bounded `docker_logs` probes planned for one investigation. */
export const MAX_DOCKER_LOGS_PROBES = 2;
/** Bound on observed service rows considered when planning diagnostics. */
export const MAX_OBSERVED_SERVICES = 50;

/** Host row as returned by `GET /api/hosts`: the base host plus lifecycle timestamps. */
export type HostWithLifecycle = Host & {
  revoked_at: string | null;
  last_rotated_at: string | null;
};

/** `GET /api/hosts` payload: the backwards-compatible `HostList` plus pagination metadata. */
export type HostListPage = Omit<HostList, "hosts"> & {
  hosts: HostWithLifecycle[];
  /** Echo of the applied page size (always present; defaults to LIST_DEFAULT_LIMIT). */
  limit: number;
  /** Applied row offset. */
  offset: number;
  /** True when more rows exist beyond this page. */
  has_more: boolean;
};

/** `DELETE /api/hosts/:id` response. */
export type DeleteHostResponse = { ok: true; id: string };

/** `GET /api/hosts/:id/thresholds` response (effective thresholds + persisted alert state). */
export type HostThresholdsResponse = {
  thresholds: HostThresholds;
  conditions: AlertCondition[];
  /** Workspace defaults the overrides are compared against. */
  defaults: HostThresholds;
  /** True when a per-host override row exists. */
  overridden: boolean;
};

/** `PUT /api/hosts/:id/thresholds` and `DELETE` responses. */
export type HostThresholdsUpdateResponse = { thresholds: HostThresholds };

/** `POST /api/agents/:id/rotate` response; `agentSecret` is returned exactly once. */
export type RotateAgentCredentialResponse = { ok: true; agentId: string; agentSecret: string };

/** `POST /api/agents/:id/revoke` response. */
export type RevokeAgentResponse = { ok: true; agentId: string; revoked: true };

/** One admin session row as returned by `GET /api/auth/sessions`. */
export type AuthSession = {
  id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  user_agent: string | null;
  ip: string | null;
  current: boolean;
};

/** `GET /api/auth/sessions` response. */
export type AuthSessionsResponse = { sessions: AuthSession[] };

/** `POST /api/auth/logout-all` response. */
export type LogoutAllResponse = { ok: true; revoked: number };

/** `POST /api/incidents/:id/resolve` request: a human-confirmed resolution plus opt-in embedding consent. */
export type ResolveIncidentRequest = {
  resolution: string;
  embeddingConsent?: boolean;
};

/** `POST /api/incidents/:id/resolve` response. */
export type ResolveIncidentResponse = {
  ok: true;
  memoryId: string | null;
  deduplicated: boolean;
  occurrenceCount: number;
};

/** Minimum/maximum length of a human-confirmed resolution. */
export const RESOLUTION_MIN_LENGTH = 8;
export const RESOLUTION_MAX_LENGTH = 3000;

export type ListQuery = { limit: number; offset: number };
export type HostListQuery = ListQuery & { q: string | null };

/** Anything with a `get(name)` accessor (URLSearchParams, plain records of raw values). */
export type QueryParams = { get(name: string): string | null };

function parseBoundedInt(raw: string | null | undefined, fallback: number, min: number, max: number): number | null {
  if (raw === null || raw === undefined) return fallback;
  // Strict decimal digits only: no whitespace, hex, exponents or fractions.
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/**
 * Parses `?limit=`/`?offset=` for list endpoints: limit defaults to `LIST_DEFAULT_LIMIT`
 * and is bounded to 1..`LIST_MAX_LIMIT`; offset defaults to 0 and must be a non-negative
 * integer. Returns null when either parameter is present but invalid.
 */
export function parseListQuery(params: QueryParams): ListQuery | null {
  const limit = parseBoundedInt(params.get("limit"), LIST_DEFAULT_LIMIT, 1, LIST_MAX_LIMIT);
  const offset = parseBoundedInt(params.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER);
  if (limit === null || offset === null) return null;
  return { limit, offset };
}

/**
 * Parses the `GET /api/hosts` query string: pagination plus an optional bounded,
 * trimmed hostname filter `q` (null when absent or blank). Returns null on invalid input.
 */
export function parseHostListQuery(params: QueryParams): HostListQuery | null {
  const page = parseListQuery(params);
  if (!page) return null;
  const raw = params.get("q");
  if (raw === null || raw.trim() === "") return { ...page, q: null };
  const q = raw.trim();
  if (q.length > HOST_QUERY_MAX_LENGTH) return null;
  return { ...page, q };
}

/** Escapes LIKE/ILIKE metacharacters so a hostname filter matches literally. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Strict resolve-request parser: `resolution` must be a trimmed 8-3000 character string;
 * `embeddingConsent` is strictly opt-in (only boolean `true` is honoured) and unknown
 * keys are rejected so consent can never arrive by accident.
 */
export function parseResolveIncidentRequest(value: unknown): ResolveIncidentRequest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.length || !keys.includes("resolution")) return null;
  if (keys.some((key) => key !== "resolution" && key !== "embeddingConsent")) return null;
  if (typeof record.resolution !== "string") return null;
  const resolution = record.resolution.trim();
  if (resolution.length < RESOLUTION_MIN_LENGTH || resolution.length > RESOLUTION_MAX_LENGTH) return null;
  if (Object.hasOwn(record, "embeddingConsent") && typeof record.embeddingConsent !== "boolean") return null;
  return { resolution, embeddingConsent: record.embeddingConsent === true };
}

/** One observed host service used for diagnostic planning (name + runtime only). */
export type ObservedService = { name: string; runtime: string };

/** A planned diagnostic dispatch: tool name plus an optional bounded argument (service unit). */
export type DiagnosticPlan = Array<readonly [DiagnosticTool, string?]>;

const SYSTEMD_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,71}\.service$/;
/**
 * Strict Docker container name: 1-128 chars, must start with an alphanumeric
 * character, then only letters, digits, `_`, `.` and `-`. A leading `-` (option
 * injection into `docker logs`) and any other unsafe character are rejected.
 */
const DOCKER_CONTAINER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Plans the allowlisted read-only diagnostics for an investigation from the incident
 * category and the host's observed services (`host_services` rows):
 * - disk incidents probe disk usage only;
 * - `security_*` incidents (opened by security-event escalation) probe listening ports
 *   and top processes first — network exposure and process evidence — skipping the
 *   generic disk/OOM probes;
 * - other incidents probe disk usage, listening ports, top processes and kernel
 *   OOM signals, plus `service_status` and `recent_logs` for up to
 *   MAX_SERVICE_STATUS_PROBES distinct observed systemd units;
 * - `docker_status` is included only when a docker workload was observed on the
 *   host, together with bounded `docker_logs` probes for up to MAX_DOCKER_LOGS_PROBES
 *   strictly validated observed container names.
 * Callers should order observed services with failed/stopped units first; this
 * function keeps the given order. When no allowlisted service is known, the plan
 * falls back to the generic probes only — it never guesses a hardcoded service
 * or container name, and it never plans anything outside the read-only
 * diagnostic allowlist (no shell).
 */
export function planInvestigationTools(category: string, services: readonly ObservedService[]): DiagnosticPlan {
  if (category === "disk") return [["disk_usage"]];
  const plan: DiagnosticPlan = category.startsWith("security_")
    ? [["listening_ports"], ["top_processes"]]
    : [["disk_usage"], ["listening_ports"], ["top_processes"], ["oom_events"]];
  const seen = new Set<string>();
  for (const service of services) {
    if (service.runtime !== "systemd") continue;
    if (!SYSTEMD_UNIT_PATTERN.test(service.name) || seen.has(service.name)) continue;
    if (seen.size >= MAX_SERVICE_STATUS_PROBES) break;
    seen.add(service.name);
    plan.push(["service_status", service.name], ["recent_logs", service.name]);
  }
  if (services.some((service) => service.runtime === "docker")) {
    plan.push(["docker_status"]);
    const dockerSeen = new Set<string>();
    for (const service of services) {
      if (service.runtime !== "docker") continue;
      if (!DOCKER_CONTAINER_NAME_PATTERN.test(service.name) || dockerSeen.has(service.name)) continue;
      if (dockerSeen.size >= MAX_DOCKER_LOGS_PROBES) break;
      dockerSeen.add(service.name);
      plan.push(["docker_logs", service.name]);
    }
  }
  return plan;
}
