import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { SYSTEMD_STALE_AFTER_SECONDS, type HostSystemdStatus } from "@opspilot/contracts";
import { api, ApiError } from "../lib/api";
import { AsciiCardReveal, AsciiLoading, OVERVIEW_FAST_REVEAL } from "./ascii-card-reveal";
import { Badge } from "./ui";

export const systemdStates = {
  running: { label: "Running", tone: "success" },
  stopped: { label: "Stopped", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
  unknown: { label: "Unknown", tone: "neutral" },
} as const;

export const systemdCollection = {
  observed: "Report received",
  disabled: "Collection disabled · No unit configured",
  unsupported: "Unsupported · No systemd system manager or systemctl",
  unavailable: "Collection unavailable · Check local configuration and access",
} as const;

/** True while `now` is still inside the stale window that starts at `observedAt`. */
export function systemdObservedCurrent(observedAt: string, now: number) {
  const observed = Date.parse(observedAt);
  return Number.isFinite(observed) && now - observed < SYSTEMD_STALE_AFTER_SECONDS * 1000;
}

/** A report stays current only while the payload says so and the observation has not aged out. */
export function systemdReportCurrent(status: HostSystemdStatus | null | undefined, now: number, failed = false) {
  const observedAt = status?.report?.observed_at;
  return Boolean(status?.report?.current && observedAt && systemdObservedCurrent(observedAt, now) && !failed);
}

type SystemdSnapshot = {
  result: HostSystemdStatus | null;
  failed: boolean;
  receivedAt: number;
};

type SystemdEntry = {
  snapshot: SystemdSnapshot;
  refreshKey: number;
  pending: boolean;
  requestSeq: number;
  abort: AbortController | null;
  refCount: number;
  timer: ReturnType<typeof setInterval> | null;
  listeners: Set<(snapshot: SystemdSnapshot) => void>;
};

const systemdStore = new Map<string, SystemdEntry>();

function notifyEntry(entry: SystemdEntry) {
  for (const listener of entry.listeners) listener(entry.snapshot);
}

function schedulePoll(hostId: string, entry: SystemdEntry) {
  if (entry.timer) clearInterval(entry.timer);
  entry.timer = setInterval(() => {
    if (systemdStore.get(hostId) === entry) void fetchEntry(hostId, entry);
  }, 10_000);
}

async function fetchEntry(hostId: string, entry: SystemdEntry, { force = false } = {}) {
  if (entry.pending && !force) return;
  if (force) entry.abort?.abort();
  const seq = ++entry.requestSeq;
  const controller = new AbortController();
  entry.abort = controller;
  entry.pending = true;
  try {
    const next: HostSystemdStatus = await api(`/hosts/${hostId}/services`, "GET", undefined, controller.signal);
    if (systemdStore.get(hostId) !== entry || seq !== entry.requestSeq) return;
    entry.snapshot = { result: next, failed: false, receivedAt: Date.now() };
    notifyEntry(entry);
  } catch (cause) {
    if (systemdStore.get(hostId) !== entry || seq !== entry.requestSeq) return;
    if (!(cause instanceof ApiError && cause.status === 401)) {
      entry.snapshot = { ...entry.snapshot, failed: true };
      notifyEntry(entry);
    }
  } finally {
    if (entry.requestSeq === seq) {
      entry.pending = false;
      if (entry.abort === controller) entry.abort = null;
    }
  }
}

function subscribeSystemd(
  hostId: string,
  refreshKey: number,
  listener: (snapshot: SystemdSnapshot) => void,
): () => void {
  let entry = systemdStore.get(hostId);
  const isNew = !entry;
  if (!entry) {
    entry = {
      snapshot: { result: null, failed: false, receivedAt: 0 },
      refreshKey,
      pending: false,
      requestSeq: 0,
      abort: null,
      refCount: 0,
      timer: null,
      listeners: new Set(),
    };
    systemdStore.set(hostId, entry);
  }
  entry.refCount += 1;
  entry.listeners.add(listener);
  listener(entry.snapshot);

  if (isNew) {
    schedulePoll(hostId, entry);
    void fetchEntry(hostId, entry);
  } else if (entry.refreshKey !== refreshKey) {
    entry.refreshKey = refreshKey;
    schedulePoll(hostId, entry);
    void fetchEntry(hostId, entry, { force: true });
  }

  return () => {
    const currentEntry = systemdStore.get(hostId);
    if (currentEntry !== entry) return;
    entry.listeners.delete(listener);
    entry.refCount -= 1;
    if (entry.refCount <= 0) {
      if (entry.timer) clearInterval(entry.timer);
      entry.abort?.abort();
      systemdStore.delete(hostId);
    }
  };
}

function refreshSystemd(hostId: string, refreshKey: number) {
  const entry = systemdStore.get(hostId);
  if (!entry || entry.refreshKey === refreshKey) return;
  entry.refreshKey = refreshKey;
  schedulePoll(hostId, entry);
  void fetchEntry(hostId, entry, { force: true });
}

export function HostSystemd({ hostId, refreshKey, ascii = false, children }: {
  hostId: string;
  refreshKey: number;
  ascii?: boolean;
  children?: (view: { result: HostSystemdStatus | null; failed: boolean; loading: boolean; current: boolean }) => ReactNode;
}) {
  const titleId = useId();
  const [snapshot, setSnapshot] = useState<SystemdSnapshot>(() => {
    const existing = systemdStore.get(hostId)?.snapshot;
    return existing ?? { result: null, failed: false, receivedAt: 0 };
  });
  const [now, setNow] = useState(() => Date.now());
  const refreshKeyRef = useRef(refreshKey);
  refreshKeyRef.current = refreshKey;
  const lastSyncRef = useRef({ hostId, refreshKey });

  useEffect(() => {
    return subscribeSystemd(hostId, refreshKeyRef.current, (next) => {
      setSnapshot(next);
      if (next.receivedAt) setNow(next.receivedAt);
    });
  }, [hostId]);

  useEffect(() => {
    const prev = lastSyncRef.current;
    lastSyncRef.current = { hostId, refreshKey };
    if (prev.hostId !== hostId || prev.refreshKey === refreshKey) return;
    refreshSystemd(hostId, refreshKey);
  }, [hostId, refreshKey]);

  const { result, failed } = snapshot;

  useEffect(() => {
    const observedAt = result?.report?.observed_at;
    if (!result?.report?.current || !observedAt) return;
    const observed = Date.parse(observedAt);
    if (!Number.isFinite(observed)) return;
    const delay = observed + SYSTEMD_STALE_AFTER_SECONDS * 1000 - Date.now() + 1;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, delay));
    return () => window.clearTimeout(timer);
  }, [result]);

  const current = systemdReportCurrent(result, now, failed);
  const view = { result, failed, loading: !result && !failed, current };
  if (children) return children(view);

  const { report, service, online } = result ?? {};
  const fresh = service?.freshness === "fresh" && current;
  const fade = ascii ? ("fade" as const) : undefined;
  const observation = (
    <>
      {failed ? (
        <p className="muted small" role="status">Service refresh failed. {service ? "Showing the last received observation." : "Service status is unavailable."}</p>
      ) : result && (
        !report ? <p className="muted small">Not reported{online ? "" : " · Agent offline"}. This agent may not support systemd reporting.</p>
          : report.status !== "observed" && <p className="muted small">{current ? "" : online ? "Last report · " : "Agent offline · Last report: "}{systemdCollection[report.status]}.</p>
      )}
      {service && (
        <div className="host-systemd-observation">
          <strong>{service.name}</strong>
          <Badge tone={fresh ? systemdStates[service.state].tone : "neutral"} dot data-ascii={fade}>{systemdStates[service.state].label}</Badge>
          <span className="tiny">{fresh ? "Fresh" : !failed && !online ? "Stale · Agent offline" : "Stale"} · Observed <time dateTime={service.observed_at}>{new Date(service.observed_at).toLocaleString()}</time></span>
        </div>
      )}
    </>
  );
  if (view.loading) {
    return (
      <section className="host-systemd" aria-labelledby={titleId}>
        <h3 id={titleId} className={ascii ? "sr-only" : undefined}>systemd status</h3>
        {ascii && <AsciiLoading label="Loading systemd status heading…" lines={1} widths={["36%"]} />}
        <AsciiLoading label="Loading service status…" lines={1} widths={["76%"]} />
        {!ascii && <p className="tiny">Agent-reported unit state, not endpoint reachability.</p>}
      </section>
    );
  }
  return (
    <section className="host-systemd" aria-labelledby={titleId}>
      {ascii ? (
        <AsciiCardReveal revealOnMount={true} {...OVERVIEW_FAST_REVEAL}>
          <h3 id={titleId}>systemd status</h3>
          {observation}
          <p className="tiny">Agent-reported unit state, not endpoint reachability.</p>
        </AsciiCardReveal>
      ) : (
        <>
          <h3 id={titleId}>systemd status</h3>
          {observation}
          <p className="tiny">Agent-reported unit state, not endpoint reachability.</p>
        </>
      )}
    </section>
  );
}
