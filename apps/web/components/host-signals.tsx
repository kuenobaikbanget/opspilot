import { useEffect, useId, useState } from "react";
import {
  HOST_SIGNALS_STALE_AFTER_SECONDS,
  type HostInterfaceRate,
  type HostMount,
  type HostSignalsSnapshot,
} from "@opspilot/contracts";
import { api, ApiError } from "../lib/api";
import { AsciiLoading } from "./ascii-card-reveal";

const reasons = {
  probe_failed: "Every local probe failed",
  output_overflow: "The report was too large",
} as const;

function formatRate(value: number) {
  if (value < 1024) return `${value.toFixed(0)} B/s`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB/s`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB/s`;
}

function rateText(iface: HostInterfaceRate) {
  if (iface.rateStatus !== "ok" || iface.rxBytesPerSec == null || iface.txBytesPerSec == null) return "unavailable";
  return `rx ${formatRate(iface.rxBytesPerSec)} · tx ${formatRate(iface.txBytesPerSec)}`;
}

function usedText(mount: HostMount) {
  if (mount.totalBytes === 0 || mount.usedPercent == null) return "unavailable";
  return `${mount.usedPercent}%`;
}

/** True while `now` is still inside the stale window that starts at `observedAt`. */
export function hostSignalsObservedCurrent(observedAt: string, now: number) {
  const observed = Date.parse(observedAt);
  return Number.isFinite(observed) && now - observed < HOST_SIGNALS_STALE_AFTER_SECONDS * 1000;
}

/** A report stays live only while the payload says so, the observation has not aged out, and the latest read succeeded. */
export function hostSignalsCurrent(snapshot: HostSignalsSnapshot | null | undefined, now: number, failed = false) {
  const observedAt = snapshot?.report?.observed_at;
  return Boolean(snapshot?.current && observedAt && hostSignalsObservedCurrent(observedAt, now) && !failed);
}

/** Measured load, distro, mounts, and interface rates for one host. */
export function HostSignals({ hostId, refreshKey }: { hostId: string; refreshKey: number }) {
  const titleId = useId();
  const [result, setResult] = useState<HostSignalsSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let active = true;
    let pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const next: HostSignalsSnapshot = await api(`/hosts/${hostId}/signals`);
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
    if (!result?.current || !observedAt) return;
    const observed = Date.parse(observedAt);
    if (!Number.isFinite(observed)) return;
    const delay = observed + HOST_SIGNALS_STALE_AFTER_SECONDS * 1000 - Date.now() + 1;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, delay));
    return () => window.clearTimeout(timer);
  }, [result]);

  const report = result?.report ?? null;
  const live = hostSignalsCurrent(result, now, failed);
  const mounts = report?.mounts ?? null;
  const interfaces = report?.interfaces ?? null;
  const shownMounts = mounts?.slice(0, 4) ?? [];

  return (
    <section className="host-systemd host-signals" aria-labelledby={titleId}>
      <h3 id={titleId}>Host signals</h3>
      {!result && !failed && <AsciiLoading label="Loading host signals…" lines={1} widths={["72%"]} />}
      {failed && <p className="muted small" role="status">Host signals are unavailable.</p>}
      {!failed && result && !report && <p className="muted small">Not reported{result.online ? "" : " · Agent offline"}.</p>}
      {report && (
        <>
          <p className="tiny">
            {live ? "Live measured signal." : "Stale measured signal. Not live."} Not an AI hypothesis.
            {report.observed_at ? <> Observed <time dateTime={report.observed_at}>{new Date(report.observed_at).toLocaleString()}</time>.</> : null}
            {` Window ${HOST_SIGNALS_STALE_AFTER_SECONDS}s.`}
          </p>
          {report.status === "unavailable" ? (
            <p className="muted small" role="status">Host signals unavailable. {reasons[report.reason ?? "probe_failed"]}.</p>
          ) : (
            <>
              <p>Load {report.load ? `${report.load.load1.toFixed(2)} / ${report.load.load5.toFixed(2)} / ${report.load.load15.toFixed(2)}` : "unavailable"}</p>
              <p>Distro {report.os?.distro ?? "unavailable"}</p>
              {mounts == null ? <p>Mounts unavailable</p> : mounts.length === 0 ? <p>No mounts reported</p> : (
                <ul>
                  {shownMounts.map((mount) => (
                    <li key={`${mount.mountpoint}:${mount.fstype}`}>{mount.mountpoint} · {mount.fstype} · {usedText(mount)}</li>
                  ))}
                </ul>
              )}
              {mounts != null && mounts.length > shownMounts.length && <p className="tiny">{mounts.length - shownMounts.length} more mounts</p>}
              {interfaces == null ? <p>Interface rates unavailable</p> : interfaces.length === 0 ? <p>No interfaces reported</p> : (
                <ul>
                  {interfaces.map((iface) => (
                    <li key={iface.name}>{iface.name} · {rateText(iface)}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
