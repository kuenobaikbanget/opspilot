/** Maximum UTF-8 bytes of one host_signals frame (well below the 64 KiB WS limit). */
export const MAX_HOST_SIGNALS_BYTES = 16 * 1024;
/** Display freshness window for a stored host_signals snapshot. */
export const HOST_SIGNALS_STALE_AFTER_SECONDS = 120;

const MAX_PAST_MS = 120_000;
const MAX_FUTURE_MS = 5_000;
const MAX_MOUNTS = 16;
const MAX_INTERFACES = 16;
const MAX_IDENTITY = 128;
const MAX_MOUNTPOINT = 256;
const MAX_FSTYPE = 64;
const MAX_IFACE = 15;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

const OBSERVED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UNAVAILABLE_REASONS = ["probe_failed", "output_overflow"] as const;
const OK_KEYS = ["type", "version", "observedAt", "status", "load", "os", "mounts", "interfaces"] as const;
const UNAVAILABLE_KEYS = ["type", "version", "observedAt", "status", "reason"] as const;
const LOAD_KEYS = ["load1", "load5", "load15"] as const;
const OS_KEYS = ["sysname", "release", "machine", "distro"] as const;
const MOUNT_KEYS = ["mountpoint", "fstype", "totalBytes", "usedBytes", "usedPercent"] as const;
const IFACE_KEYS = ["name", "rxBytes", "txBytes", "rxBytesPerSec", "txBytesPerSec", "rateStatus"] as const;

export type HostSignalUnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

export type HostLoad = { load1: number; load5: number; load15: number };

export type HostOsIdentity = {
  sysname: string | null;
  release: string | null;
  machine: string | null;
  distro: string | null;
};

export type HostMount = {
  mountpoint: string;
  fstype: string;
  totalBytes: number;
  usedBytes: number;
  usedPercent: number | null;
};

export type HostInterfaceRate = {
  name: string;
  rxBytes: number;
  txBytes: number;
  rxBytesPerSec: number | null;
  txBytesPerSec: number | null;
  rateStatus: "ok" | "unavailable";
};

type HostSignalsOk = {
  type: "host_signals";
  version: 1;
  observedAt: string;
  status: "ok";
  load: HostLoad | null;
  os: HostOsIdentity | null;
  mounts: HostMount[] | null;
  interfaces: HostInterfaceRate[] | null;
};

type HostSignalsUnavailable = {
  type: "host_signals";
  version: 1;
  observedAt: string;
  status: "unavailable";
  reason: HostSignalUnavailableReason;
};

/** Agent-initiated snapshot of local load, OS identity, mounts, and interface rates. */
export type HostSignalsReport = HostSignalsOk | HostSignalsUnavailable;

/** Admin read model for the latest stored snapshot. `current` is false when the numbers are not live. */
export type HostSignalsSnapshot = {
  agent_id: string;
  online: boolean;
  checked_at: string;
  current: boolean;
  stale_after_seconds: number;
  report: {
    status: "ok" | "unavailable";
    reason: HostSignalUnavailableReason | null;
    observed_at: string;
    load: HostLoad | null;
    os: HostOsIdentity | null;
    mounts: HostMount[] | null;
    interfaces: HostInterfaceRate[] | null;
  } | null;
};

function requestObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(value);
  return present.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function codePoints(value: string): number {
  return [...value].length;
}

function hasControl(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Trimmed identity text, or null when the field was not read. False rejects the frame. */
function identityField(value: unknown, max: number): string | null | false {
  if (value === null) return null;
  if (typeof value !== "string" || value.trim() !== value || value.length === 0 || codePoints(value) > max || hasControl(value)) {
    return false;
  }
  return value;
}

function finiteLoad(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function safeCounter(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_SAFE_INT) return null;
  return value;
}

function parseObservedAt(value: unknown, now: number): string | null {
  if (typeof value !== "string" || !OBSERVED_AT.test(value)) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) return null;
  if (time < now - MAX_PAST_MS || time > now + MAX_FUTURE_MS) return null;
  return value;
}

function parseLoad(value: unknown): HostLoad | null | false {
  if (value === null) return null;
  if (!requestObject(value) || !exactKeys(value, LOAD_KEYS)) return false;
  const load1 = finiteLoad(value.load1);
  const load5 = finiteLoad(value.load5);
  const load15 = finiteLoad(value.load15);
  if (load1 === null || load5 === null || load15 === null) return false;
  return { load1, load5, load15 };
}

function parseOs(value: unknown): HostOsIdentity | null | false {
  if (value === null) return null;
  if (!requestObject(value) || !exactKeys(value, OS_KEYS)) return false;
  const sysname = identityField(value.sysname, MAX_IDENTITY);
  const release = identityField(value.release, MAX_IDENTITY);
  const machine = identityField(value.machine, MAX_IDENTITY);
  const distro = identityField(value.distro, MAX_IDENTITY);
  if (sysname === false || release === false || machine === false || distro === false) return false;
  if (sysname === null && release === null && machine === null && distro === null) return false;
  return { sysname, release, machine, distro };
}

function parseMount(value: unknown): HostMount | null {
  if (!requestObject(value) || !exactKeys(value, MOUNT_KEYS)) return null;
  const mountpoint = identityField(value.mountpoint, MAX_MOUNTPOINT);
  const fstype = identityField(value.fstype, MAX_FSTYPE);
  const totalBytes = safeCounter(value.totalBytes);
  const usedBytes = safeCounter(value.usedBytes);
  if (typeof mountpoint !== "string" || !mountpoint.startsWith("/") || typeof fstype !== "string") return null;
  if (totalBytes === null || usedBytes === null || usedBytes > totalBytes) return null;
  if (totalBytes === 0) {
    if (value.usedPercent !== null) return null;
    return { mountpoint, fstype, totalBytes, usedBytes, usedPercent: null };
  }
  if (typeof value.usedPercent !== "number" || !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) {
    return null;
  }
  return { mountpoint, fstype, totalBytes, usedBytes, usedPercent: value.usedPercent };
}

function parseMounts(value: unknown): HostMount[] | null | false {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_MOUNTS) return false;
  const mounts: HostMount[] = [];
  for (const item of value) {
    const mount = parseMount(item);
    if (!mount) return false;
    mounts.push(mount);
  }
  return mounts;
}

function parseRate(value: unknown): number | null | false {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return false;
  return value;
}

function parseInterface(value: unknown): HostInterfaceRate | null {
  if (!requestObject(value) || !exactKeys(value, IFACE_KEYS)) return null;
  const name = identityField(value.name, MAX_IFACE);
  const rxBytes = safeCounter(value.rxBytes);
  const txBytes = safeCounter(value.txBytes);
  const rx = parseRate(value.rxBytesPerSec);
  const tx = parseRate(value.txBytesPerSec);
  if (typeof name !== "string" || name === "lo" || /\s/.test(name) || rxBytes === null || txBytes === null) return null;
  if (rx === false || tx === false) return null;
  if (value.rateStatus === "unavailable") {
    if (rx !== null || tx !== null) return null;
    return { name, rxBytes, txBytes, rxBytesPerSec: null, txBytesPerSec: null, rateStatus: "unavailable" };
  }
  if (value.rateStatus !== "ok" || rx === null || tx === null) return null;
  return { name, rxBytes, txBytes, rxBytesPerSec: rx, txBytesPerSec: tx, rateStatus: "ok" };
}

function parseInterfaces(value: unknown): HostInterfaceRate[] | null | false {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_INTERFACES) return false;
  const interfaces: HostInterfaceRate[] = [];
  for (const item of value) {
    const iface = parseInterface(item);
    if (!iface) return false;
    interfaces.push(iface);
  }
  return interfaces;
}

/**
 * Accept only the exact v1 host_signals shape. An extra key, a fake zero percent,
 * or a zero rate stored for an unavailable sample drops the whole frame.
 */
export function parseHostSignals(value: unknown, now = Date.now()): HostSignalsReport | null {
  if (!requestObject(value)) return null;
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  if (encoded.byteLength > MAX_HOST_SIGNALS_BYTES) return null;
  if (value.type !== "host_signals" || typeof value.version !== "number" || !Number.isInteger(value.version) || value.version !== 1) {
    return null;
  }
  const observedAt = parseObservedAt(value.observedAt, now);
  if (!observedAt) return null;

  if (value.status === "unavailable") {
    if (!exactKeys(value, UNAVAILABLE_KEYS)) return null;
    if (value.reason !== "probe_failed" && value.reason !== "output_overflow") return null;
    return { type: "host_signals", version: 1, observedAt, status: "unavailable", reason: value.reason };
  }
  if (value.status !== "ok" || !exactKeys(value, OK_KEYS)) return null;

  const load = parseLoad(value.load);
  const os = parseOs(value.os);
  const mounts = parseMounts(value.mounts);
  const interfaces = parseInterfaces(value.interfaces);
  if (load === false || os === false || mounts === false || interfaces === false) return null;
  if (load === null && os === null && mounts === null && interfaces === null) return null;
  return { type: "host_signals", version: 1, observedAt, status: "ok", load, os, mounts, interfaces };
}
