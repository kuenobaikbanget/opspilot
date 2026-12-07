import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { ENDPOINT_TARGET_URL_MAX } from "../../contracts/src/index";

// IANA special-purpose ranges. IPv4: this host, private, CGNAT, loopback,
// link-local (incl. cloud metadata 169.254.0.0/16), benchmarking, documentation,
// multicast and reserved. IPv6: only global unicast 2000::/3 is allowed, minus
// Teredo/benchmarking, documentation, 6to4, ORCHIDv2 and benchmarking subnets.
// Loopback, ULA, link-local, multicast and unspecified fail that allowlist.
// IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96) are unmapped first and
// classified as the embedded IPv4. Loopback is allowed only via the flag.
const blocked4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked4.addSubnet(address, prefix, "ipv4");

const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["2620:4f:8000::", 48], ["3fff::", 20],
] as const) blocked6.addSubnet(address, prefix, "ipv6");

/** Strips brackets and a zone id so literals classify the same way callers spell them. */
function normalizeLiteral(address: string): string {
  let host = address.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const zone = host.indexOf("%");
  if (zone !== -1) host = host.slice(0, zone);
  return host;
}

/** Unmaps IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96) IPv6 to dotted IPv4. */
function unmapEmbeddedIpv4(address: string): string {
  const lower = normalizeLiteral(address);
  const dotted = lower.match(/^(?:::ffff:|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const value = ((parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16)) >>> 0;
    return [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join(".");
  }
  return lower;
}

/** 127.0.0.0/8 after the address is known to be IPv4. Loopback is not a separate block table. */
function isIpv4Loopback(address: string): boolean {
  return address.split(".")[0] === "127";
}

/** Loopback classification after unmapping embedded IPv4. */
export function isLoopbackAddress(address: string): boolean {
  const normalized = unmapEmbeddedIpv4(address);
  const family = isIP(normalized);
  if (family === 4) return isIpv4Loopback(normalized);
  if (family === 6) return normalized === "::1";
  return false;
}

/**
 * Authoritative egress classification of one resolved address. Loopback is only
 * allowed for the explicit non-production mock policy; every other special-purpose
 * range is always blocked.
 */
export function isAllowedProbeAddress(address: string, options: { allowLoopback?: boolean } = {}): boolean {
  const normalized = unmapEmbeddedIpv4(address);
  const family = isIP(normalized);
  if (family === 4) {
    if (options.allowLoopback && isIpv4Loopback(normalized)) return true;
    return !blocked4.check(normalized, "ipv4");
  }
  if (family === 6) {
    if (options.allowLoopback && normalized === "::1") return true;
    return global6.check(normalized, "ipv6") && !blocked6.check(normalized, "ipv6");
  }
  return false;
}

export type PinnedAddress = { address: string; family: 4 | 6 };

/**
 * Resolves a hostname and returns one pinned address, or null when DNS fails or any
 * answer is non-public. Rejecting the whole target on any bad answer plus pinning the
 * single validated address in the socket lookup callback prevents DNS rebinding.
 */
export async function resolvePinnedAddress(
  hostname: string,
  resolve: typeof lookup = lookup,
  options: { allowLoopback?: boolean } = {},
): Promise<PinnedAddress | null> {
  let answers: LookupAddress[];
  try {
    answers = await resolve(hostname, { all: true, verbatim: true });
  } catch {
    return null;
  }
  if (!answers.length) return null;
  for (const { address } of answers) {
    if (!isAllowedProbeAddress(address, options)) return null;
  }
  const first = unmapEmbeddedIpv4(answers[0].address);
  const family = isIP(first);
  if (family !== 4 && family !== 6) return null;
  return { address: first, family };
}

const PRIVATE_OR_METADATA_HOSTS: Record<string, true> = {
  localhost: true,
  "localhost.localdomain": true,
  "metadata.google.internal": true,
  metadata: true,
};

function endpointHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isIpLiteral(host: string): boolean {
  return host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** Static SSRF/egress classification of a URL host: "blocked" | "loopback" | "public". */
export function classifyEndpointHost(hostname: string): "blocked" | "loopback" | "public" {
  const host = endpointHost(hostname);
  if (!host) return "blocked";
  if (PRIVATE_OR_METADATA_HOSTS[host] === true || host.endsWith(".localhost")) return "blocked";
  if (!isIpLiteral(host)) return "public";
  if (isAllowedProbeAddress(host, { allowLoopback: false })) return "public";
  if (isAllowedProbeAddress(host, { allowLoopback: true })) return "loopback";
  return "blocked";
}

/**
 * Validates an operator-supplied HTTP(S) endpoint check URL against SSRF/egress policy.
 * Only http/https schemes without credentials or fragments are allowed; private,
 * loopback, link-local, CGNAT, multicast, reserved and cloud-metadata destinations
 * (IPv4 and IPv6, including IPv4-mapped IPv6) are rejected. DNS names are re-validated
 * against every resolved address at execution time (see packages/ai endpoint-probe).
 */
export function validateEndpointTargetUrl(
  raw: string,
  options: { allowLoopbackMock?: boolean } = {},
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > ENDPOINT_TARGET_URL_MAX) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (parsed.port && !/^\d{1,5}$/.test(parsed.port)) return null;
  const host = endpointHost(parsed.hostname);
  if (!host || PRIVATE_OR_METADATA_HOSTS[host] === true || host.endsWith(".localhost")) return null;
  if (isIpLiteral(host) && !isAllowedProbeAddress(host, { allowLoopback: options.allowLoopbackMock === true })) return null;
  return parsed.toString();
}
