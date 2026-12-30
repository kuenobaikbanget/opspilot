/**
 * Deep-link URLs for assistant chat citations.
 *
 * Every citation chip rendered by `assistant-chat.tsx` points at the specific
 * fleet item it references, using a query parameter on the item's list page
 * (`?host=`, `?incident=`, `?evidence=`, `?memory=`, `?skill=`, `?drift=`, `?event=`
 * and `?alert=` alongside `?host=`). The target pages read the same parameter with
 * `useCitationParam` / `safeCitationParam` to pre-select or highlight the item.
 *
 * Safety: ids are validated against a strict token pattern and are always
 * embedded with `encodeURIComponent` into a query value of a fixed `/path`
 * href, so a malicious id can never change the scheme or path of the link
 * (no `javascript:`, no path traversal). Malformed or empty ids fall back to
 * the kind's plain list route; kinds without a target page (`tool`) return
 * `null` and render as a non-link chip.
 */

import type { ChatCitation } from "@opspilot/contracts";

/** Maximum accepted length of a citation id before it is treated as malformed. */
export const CITATION_ID_MAX_LENGTH = 128;

/**
 * Safe id token: starts with an alphanumeric, then alphanumerics, `-`, `_`,
 * `.` or `:` (the alert composite `<hostId>:<metric>`). No `/`, `\`,
 * whitespace, quotes, `%` or control characters.
 */
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\-_.:]{0,127}$/;

/** URI-scheme-looking prefix such as `javascript:` — never valid inside an id. */
const SCHEME_PREFIX_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Alert citation ids are composite: `<host UUID>:<metric>` (see hub `list_alerts` tool). */
const ALERT_METRIC_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Query parameter each citation kind uses on its target page. */
export const CITATION_PARAM_BY_KIND: Partial<Record<ChatCitation["kind"], string>> = {
  host: "host",
  incident: "incident",
  alert: "host",
  memory: "memory",
  skill: "skill",
  drift: "drift",
  evidence: "evidence",
  security_event: "event",
};

/** Fallback list route per citation kind, used when the id is missing or unsafe. */
const LIST_ROUTE_BY_KIND: Partial<Record<ChatCitation["kind"], string>> = {
  host: "/hosts",
  incident: "/incidents",
  alert: "/incidents",
  memory: "/memory",
  skill: "/skills",
  drift: "/drift",
  evidence: "/incidents",
  security_event: "/security",
};

/**
 * True when `id` is a non-empty, bounded token that cannot alter the scheme or
 * path of an href it is embedded into. `javascript:`-style prefixes and `..`
 * segments are rejected; only `<UUID>:<metric>` alert composites may contain
 * a leading-scheme-shaped prefix.
 */
export function isSafeCitationId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (!trimmed.length || trimmed.length > CITATION_ID_MAX_LENGTH) return false;
  if (!SAFE_ID_PATTERN.test(trimmed)) return false;
  if (trimmed.includes("..")) return false;
  const colon = trimmed.indexOf(":");
  if (colon > 0 && SCHEME_PREFIX_PATTERN.test(trimmed) && !UUID_PATTERN.test(trimmed.slice(0, colon))) return false;
  return true;
}

function encodeId(id: string): string {
  return encodeURIComponent(id.trim());
}

/**
 * Deep-link href for one citation, or `null` when the kind has no target page
 * (`tool`). The id is validated and `encodeURIComponent`-encoded; empty or
 * malformed ids fall back to the kind's list route so the chip still navigates
 * somewhere safe.
 */
export function citationHref(citation: ChatCitation): string | null {
  const listRoute = LIST_ROUTE_BY_KIND[citation.kind];
  if (!listRoute) return null;
  if (!isSafeCitationId(citation.id)) return listRoute;
  const id = citation.id.trim();
  switch (citation.kind) {
    case "host":
      return `/hosts?host=${encodeId(id)}`;
    case "incident":
      return `/incidents?incident=${encodeId(id)}`;
    case "memory":
      return `/memory?memory=${encodeId(id)}`;
    case "skill":
      return `/skills?skill=${encodeId(id)}`;
    case "drift":
      return `/drift?drift=${encodeId(id)}`;
    case "evidence":
      return `/incidents?evidence=${encodeId(id)}`;
    case "security_event":
      // Only well-formed event UUIDs deep-link into the security page; anything else
      // falls back to the plain /security list route.
      return UUID_PATTERN.test(id) ? `/security?event=${encodeId(id)}` : listRoute;
    case "alert": {
      const separator = id.indexOf(":");
      if (separator <= 0) return listRoute;
      const hostId = id.slice(0, separator);
      const metric = id.slice(separator + 1);
      if (!UUID_PATTERN.test(hostId) || !ALERT_METRIC_PATTERN.test(metric)) return listRoute;
      return `/hosts?host=${encodeId(hostId)}&alert=${encodeId(metric)}`;
    }
    default:
      return listRoute;
  }
}

/**
 * Reads and validates one citation deep-link parameter from a raw query string
 * (e.g. `window.location.search`). URL-decoded values go through the same
 * `isSafeCitationId` check, so `?host=javascript%3A…` or `..%2F` resolve to
 * `null` and are never trusted.
 */
export function safeCitationParam(search: string, name: string): string | null {
  if (!search || search.length > 2048) return null;
  const value = new URLSearchParams(search).get(name);
  if (!value) return null;
  return isSafeCitationId(value) ? value.trim() : null;
}
