import { useEffect, useId, useState } from "react";
import type { HostWorkloads as HostWorkloadsPayload, WorkloadUnavailableReason } from "@opspilot/contracts";
import { api, ApiError } from "../lib/api";
import { AsciiLoading } from "./ascii-card-reveal";
import { systemdStates } from "./host-systemd";
import { Badge } from "./ui";

const unavailableReasons: Record<WorkloadUnavailableReason, string> = {
  docker_cli_missing: "Docker CLI missing",
  docker_daemon_unreachable: "Docker daemon unreachable",
  systemd_manager_missing: "systemd manager missing",
  permission_denied: "Permission denied",
  command_failed: "Command failed",
  command_timeout: "Command timed out",
  output_overflow: "Output overflow",
};

function reasonSuffix(reason: string | null): string {
  if (!reason || !(reason in unavailableReasons)) return "";
  return ` · ${unavailableReasons[reason as WorkloadUnavailableReason]}`;
}

/** Explicit collection wording. A missing report is never presented as a measured empty list. */
function collectionMessage(collection: HostWorkloadsPayload["collection"]): string | null {
  if (!collection) return "Workload inventory is unavailable. This agent has not reported a collection.";
  switch (collection.status) {
    case "disabled":
      return "Workload collection is disabled. No collectors are opted in.";
    case "unsupported":
      return `Workload collection is unsupported${reasonSuffix(collection.reason)}.`;
    case "unavailable":
      return `Workload collection is unavailable${reasonSuffix(collection.reason)}.`;
    case "ok":
      return null;
    default:
      return "Workload inventory is unavailable.";
  }
}

export function HostWorkloads({ hostId, refreshKey }: { hostId: string; refreshKey: number }) {
  const titleId = useId();
  const [result, setResult] = useState<HostWorkloadsPayload | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const next: HostWorkloadsPayload = await api(`/hosts/${hostId}/workloads`);
        if (!active) return;
        setResult(next);
        setFailed(false);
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

  const collection = result?.collection ?? null;
  const message = failed
    ? "Workload inventory is unavailable."
    : result ? collectionMessage(collection) : null;
  const measured = !failed && collection?.status === "ok" ? result?.workloads ?? [] : [];

  return (
    <section className="host-systemd" aria-labelledby={titleId}>
      <h3 id={titleId}>Workload inventory</h3>
      {!result && !failed && <AsciiLoading label="Loading workload inventory…" lines={1} widths={["76%"]} />}
      {message && <p className="muted small" role="status">{message}</p>}
      {!failed && collection?.status === "ok" && measured.length === 0 && (
        <p className="muted small" role="status">The latest collection measured no workloads.</p>
      )}
      {measured.map(workload => (
        <div className="host-systemd-observation" data-selected={workload.selected ? "true" : "false"} key={workload.id}>
          <strong>{workload.name}</strong>
          <Badge tone={systemdStates[workload.state].tone} dot>{systemdStates[workload.state].label}</Badge>
          {workload.selected && <Badge tone="info">Selected unit</Badge>}
          <span className="tiny">{workload.runtime === "docker" ? "Docker" : "systemd"} · {workload.freshness === "fresh" ? "Fresh" : "Stale"}</span>
        </div>
      ))}
    </section>
  );
}
