"use client";

import { useEffect, useState } from "react";
import type { SecuritySummaryResponse } from "@opspilot/contracts";
import { ApiError, getSecuritySummary } from "../lib/api";

type SecurityStripState =
  | { state: "loading" }
  | { state: "unavailable"; message: string }
  | { state: "loaded"; summary: SecuritySummaryResponse };

/**
 * Compact monochrome security signals strip. Shows 24h open / high-critical
 * measured-signal counts with a link to /security. Loading and unavailable states
 * are explicit — an unavailable summary is never rendered as zero signals.
 *
 * When `agentId` is provided the summary is scoped to that host; `capabilityActive`
 * indicates whether the host negotiated the opt-in `security_events` capability.
 */
export function SecuritySignalsStrip({
  agentId,
  capabilityActive,
  refreshKey = 0,
}: {
  agentId?: string;
  capabilityActive?: boolean;
  refreshKey?: number;
}) {
  const [result, setResult] = useState<SecurityStripState>({ state: "loading" });

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    async function load() {
      try {
        const summary = await getSecuritySummary(24, controller.signal, agentId);
        if (!active || controller.signal.aborted) return;
        setResult({ state: "loaded", summary });
      } catch (cause) {
        if (!active || controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) return;
        setResult({
          state: "unavailable",
          message: cause instanceof Error ? cause.message : "Security summary could not be loaded.",
        });
      }
    }
    setResult({ state: "loading" });
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      active = false;
      controller.abort();
      clearInterval(timer);
    };
  }, [agentId, refreshKey]);

  const scopeLabel = agentId ? "This host" : "Fleet";
  const dashboardHref = agentId ? `/security?host=${encodeURIComponent(agentId)}` : "/security";

  if (result.state === "loading") {
    return (
      <div className="security-strip" role="status" aria-label="Security signals loading">
        <span>{scopeLabel} security signals: loading…</span>
      </div>
    );
  }

  if (result.state === "unavailable") {
    return (
      <div className="security-strip" role="status" aria-label="Security signals unavailable">
        <span className="security-strip-unavailable">
          {scopeLabel} security signals unavailable ({result.message}) — unavailable is not zero.
        </span>
        <a href={dashboardHref}>Open security dashboard</a>
      </div>
    );
  }

  const { summary } = result;
  const highCritical = summary.by_severity.high + summary.by_severity.critical;
  return (
    <div className="security-strip" aria-label={`${scopeLabel} security signals, last 24 hours`}>
      <span>{scopeLabel} security signals (24h):</span>
      <span className="security-strip-counts">
        <span><strong>{summary.by_triage.open}</strong> open</span>
        <span><strong>{highCritical}</strong> high/critical</span>
        <span><strong>{summary.total}</strong> total</span>
      </span>
      {capabilityActive === false && agentId && (
        <span className="security-strip-unavailable">
          security_events collector not active on this host
        </span>
      )}
      <a href={dashboardHref}>Open security dashboard</a>
    </div>
  );
}
