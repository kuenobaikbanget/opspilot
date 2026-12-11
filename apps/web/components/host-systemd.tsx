import { useEffect, useId, useState, type ReactNode } from "react";
import { SYSTEMD_STALE_AFTER_SECONDS, type HostSystemdStatus } from "@opspilot/contracts";
import { api, ApiError } from "../lib/api";
import { AsciiCardReveal, AsciiLoading, OVERVIEW_CARD_REVEAL } from "./ascii-card-reveal";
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

export function HostSystemd({ hostId, refreshKey, ascii = false, children }: {
  hostId: string;
  refreshKey: number;
  ascii?: boolean;
  children?: (view: { result: HostSystemdStatus | null; failed: boolean; loading: boolean; current: boolean }) => ReactNode;
}) {
  const titleId = useId();
  const [result, setResult] = useState<HostSystemdStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let active = true;
    let pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const next: HostSystemdStatus = await api(`/hosts/${hostId}/services`);
        if (!active) return;
        setResult(next);
        setFailed(false);
        setNow(Date.now());
      } catch (cause) {
        if (active && !(cause instanceof ApiError && cause.status === 401)) setFailed(true);
      } finally {
        pending = false;
      }
    }
    void load();
    const poll = setInterval(() => void load(), 10_000);
    return () => {
      active = false;
      clearInterval(poll);
    };
  }, [hostId, refreshKey]);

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
  return (
    <section className="host-systemd" aria-labelledby={titleId}>
      <h3 id={titleId}>systemd status</h3>
      {view.loading ? (
        <AsciiLoading label="Loading service status…" lines={1} widths={["76%"]} />
      ) : ascii ? (
        <AsciiCardReveal revealOnMount={true} {...OVERVIEW_CARD_REVEAL}>
          {observation}
        </AsciiCardReveal>
      ) : observation}
      <p className="tiny">Agent-reported unit state, not endpoint reachability.</p>
    </section>
  );
}
