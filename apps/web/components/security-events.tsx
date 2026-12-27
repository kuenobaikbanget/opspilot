"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Host } from "@opspilot/contracts";
import type {
  SecurityEventRecord,
  SecurityEventSource,
  SecuritySeverity,
  SecuritySummaryResponse,
} from "@opspilot/contracts";
import { AsciiLoading } from "./ascii-card-reveal";
import { Badge, Button, Notice, Panel, Select } from "./ui";
import { WorkspaceIcon } from "./workspace-shell";
import { ApiError, escalateSecurityEvent, getSecurityEvents, getSecuritySummary } from "../lib/api";

const SEVERITY_TONE: Record<SecuritySeverity, "danger" | "warning" | "neutral"> = {
  critical: "danger",
  high: "danger",
  medium: "warning",
  low: "neutral",
};

const SUMMARY_SOURCES: SecurityEventSource[] = [
  "hub_auth",
  "agent_port_drift",
  "agent_fim",
  "ids_fail2ban",
  "ids_crowdsec",
];

const WINDOW_OPTIONS = [
  { hours: 24, label: "24h" },
  { hours: 72, label: "72h" },
  { hours: 168, label: "7d" },
] as const;

type SecurityEventsProps = {
  hosts: Host[];
  onOpenIncident: (id: string) => void;
};

function formatWindow(windowSeconds: number): string {
  if (windowSeconds <= 0) return "instant";
  if (windowSeconds < 60) return `${windowSeconds}s`;
  if (windowSeconds < 3600) return `${Math.round(windowSeconds / 60)}m`;
  return `${Math.round(windowSeconds / 3600)}h`;
}

function hostLabel(event: SecurityEventRecord, hosts: Host[]): string {
  if (event.agent_id === null) return "Hub";
  return hosts.find((host) => host.id === event.agent_id)?.hostname ?? "Unknown host";
}

/**
 * Measured security signals (security_events) with summary, filters and incident
 * escalation. Signals are recorded evidence — never AI conclusions; escalated
 * incidents stay distinct from the signals that produced them.
 */
export function SecurityEvents({ hosts, onOpenIncident }: SecurityEventsProps) {
  const [summary, setSummary] = useState<SecuritySummaryResponse | null>(null);
  const [summaryError, setSummaryError] = useState("");
  const [hours, setHours] = useState<number>(24);
  const [events, setEvents] = useState<SecurityEventRecord[] | null>(null);
  const [total, setTotal] = useState(0);
  const [eventsError, setEventsError] = useState("");
  const [hostFilter, setHostFilter] = useState("");
  const [severityFilter, setSeverityFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [escalatedFilter, setEscalatedFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [escalatingId, setEscalatingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const reads = useRef<AbortController | null>(null);

  const load = useCallback(
    async (signal: AbortSignal) => {
      const isAbort = (cause: unknown) =>
        signal.aborted || (cause instanceof ApiError && cause.status === 401);
      try {
        const data = await getSecuritySummary(hours, signal);
        if (signal.aborted) return;
        setSummary(data);
        setSummaryError("");
      } catch (cause) {
        if (!isAbort(cause)) {
          setSummaryError(cause instanceof Error ? cause.message : "Summary could not be loaded.");
        }
      }
      try {
        const data = await getSecurityEvents(
          {
            agentId: hostFilter && hostFilter !== "hub" ? hostFilter : undefined,
            severity: (severityFilter || undefined) as SecuritySeverity | undefined,
            source: (sourceFilter || undefined) as SecurityEventSource | undefined,
            escalated: escalatedFilter === "" ? undefined : escalatedFilter === "true",
            limit: 200,
          },
          signal,
        );
        if (signal.aborted) return;
        setEvents(data.events);
        setTotal(data.total);
        setEventsError("");
      } catch (cause) {
        if (!isAbort(cause)) {
          setEventsError(cause instanceof Error ? cause.message : "Security signals could not be loaded.");
        }
      }
    },
    [hours, hostFilter, severityFilter, sourceFilter, escalatedFilter],
  );

  useEffect(() => {
    const controller = new AbortController();
    reads.current = controller;
    void load(controller.signal);
    const timer = setInterval(() => void load(controller.signal), 10_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  async function escalate(event: SecurityEventRecord) {
    setEscalatingId(event.id);
    setActionError("");
    try {
      const result = await escalateSecurityEvent(event.id);
      setEvents((current) =>
        current?.map((item) => (item.id === event.id ? { ...item, incident_id: result.incident_id } : item)) ?? null,
      );
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setActionError(cause instanceof Error ? cause.message : "Escalation failed.");
      }
    } finally {
      setEscalatingId(null);
    }
  }

  // "Hub-only" has no server-side filter (agentId must be a UUID), so it filters
  // the fetched page client-side; every other host filter is pushed to the API.
  const visibleEvents = (events ?? []).filter((event) => hostFilter !== "hub" || event.agent_id === null);
  const selected = visibleEvents.find((event) => event.id === selectedId) ?? null;
  const highCritical = summary ? summary.by_severity.high + summary.by_severity.critical : 0;

  function actionFor(event: SecurityEventRecord) {
    if (event.incident_id !== null) {
      return (
        <Button size="sm" variant="secondary" onClick={() => onOpenIncident(event.incident_id!)}>
          Open incident
        </Button>
      );
    }
    if (event.agent_id === null) {
      return <Badge tone="neutral">Hub signal (no host incident)</Badge>;
    }
    return (
      <Button
        size="sm"
        variant="secondary"
        loading={escalatingId === event.id}
        disabled={escalatingId !== null && escalatingId !== event.id}
        aria-label={`Escalate to incident: ${event.rule_name}`}
        onClick={() => void escalate(event)}
      >
        Escalate to incident
      </Button>
    );
  }

  return <>
    <div className="security-controls" role="group" aria-label="Security signal controls">
      <label className="security-filter">
        <span>Summary window</span>
        <Select
          value={String(hours)}
          onChange={(e) => setHours(Number(e.target.value))}
          aria-label="Summary window"
        >
          {WINDOW_OPTIONS.map((option) => (
            <option key={option.hours} value={option.hours}>{option.label}</option>
          ))}
        </Select>
      </label>
      <label className="security-filter">
        <span>Host</span>
        <Select value={hostFilter} onChange={(e) => setHostFilter(e.target.value)} aria-label="Filter by host">
          <option value="">All hosts</option>
          <option value="hub">Hub-only</option>
          {hosts.map((host) => <option key={host.id} value={host.id}>{host.hostname}</option>)}
        </Select>
      </label>
      <label className="security-filter">
        <span>Severity</span>
        <Select value={severityFilter} onChange={(e) => setSeverityFilter(e.target.value)} aria-label="Filter by severity">
          <option value="">All</option>
          <option value="critical">critical</option>
          <option value="high">high</option>
          <option value="medium">medium</option>
          <option value="low">low</option>
        </Select>
      </label>
      <label className="security-filter">
        <span>Source</span>
        <Select value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value)} aria-label="Filter by source">
          <option value="">All</option>
          {SUMMARY_SOURCES.map((source) => <option key={source} value={source}>{source}</option>)}
        </Select>
      </label>
      <label className="security-filter">
        <span>Status</span>
        <Select value={escalatedFilter} onChange={(e) => setEscalatedFilter(e.target.value)} aria-label="Filter by escalation status">
          <option value="">All</option>
          <option value="true">Escalated</option>
          <option value="false">Signals only</option>
        </Select>
      </label>
      <Button size="sm" onClick={() => { const c = reads.current; if (c) void load(c.signal); }}>
        <WorkspaceIcon name="refresh" />Refresh
      </Button>
    </div>

    {summaryError && (
      <Notice tone="warning" role="alert" className="security-notice">
        {summary
          ? `Summary refresh failed: ${summaryError}. Showing cached counts from the last successful load.`
          : `Summary unavailable: ${summaryError}. Counts are not shown — an unavailable summary is not zero signals.`}
      </Notice>
    )}
    {summary && (
      <section aria-labelledby="security-summary-title" className="security-summary">
        <h2 id="security-summary-title" className="security-summary-title">
          Measured signals · last {WINDOW_OPTIONS.find((option) => option.hours === hours)?.label}{summaryError ? " · cached" : ""}
        </h2>
        <dl className="security-summary-grid">
          <div className="security-stat">
            <dt>Total signals</dt>
            <dd>{summary.total}</dd>
          </div>
          <div className="security-stat">
            <dt>High / critical</dt>
            <dd>{highCritical}</dd>
          </div>
          <div className="security-stat">
            <dt>Escalated to incidents</dt>
            <dd>{summary.escalated}</dd>
          </div>
        </dl>
        <ul className="security-source-breakdown" aria-label="Signals by source">
          {SUMMARY_SOURCES.map((source) => (
            <li key={source}>
              <code>{source}</code>
              <span>{summary.by_source[source] ?? 0}</span>
            </li>
          ))}
        </ul>
      </section>
    )}

    <Notice tone="info" className="security-notice">
      These are <strong>measured signals</strong> recorded by the Hub and opt-in agent
      collectors — evidence, not AI conclusions. Escalating opens a distinct incident for
      human triage; low/medium signals never open incidents automatically.
    </Notice>
    {actionError && <Notice tone="danger" role="alert" className="security-notice">{actionError}</Notice>}
    {eventsError && (
      <Notice tone="danger" role="alert" className="security-notice">
        Security signals unavailable: {eventsError}.{events ? " Showing the last successfully loaded signals." : " No signals are displayed — unavailable is not zero."}
      </Notice>
    )}

    <div className="security-layout">
      <section aria-labelledby="security-events-title" className="security-events-panel">
        <h2 id="security-events-title">Security events</h2>
        {!events && !eventsError ? (
          <AsciiLoading label="Loading security signals…" lines={3} />
        ) : (
          <>
            {visibleEvents.length === 0 && (
              <p className="empty">
                {eventsError
                  ? "No signals to display while the API is unavailable."
                  : total === 0 && hostFilter === ""
                    ? "No security signals recorded yet. Enable opt-in agent collectors (OPSPILOT_SECURITY_*) or watch Hub auth signals."
                    : "No security signals match the current filters."}
              </p>
            )}
            <ol className="security-list">
              {visibleEvents.map((event) => (
                <li key={event.id} className="security-row">
                  <button
                    type="button"
                    className={`security-row-main${selectedId === event.id ? " security-row-main--selected" : ""}`}
                    aria-pressed={selectedId === event.id}
                    aria-label={`Inspect signal: ${event.rule_name} (${event.severity}, ${event.source})`}
                    onClick={() => setSelectedId(event.id)}
                  >
                    <span className="security-row-top">
                      <Badge tone={SEVERITY_TONE[event.severity]}>{event.severity}</Badge>
                      <Badge tone="neutral">{event.source}</Badge>
                      <Badge tone="info">{event.category}</Badge>
                      <time dateTime={event.observed_at}>{new Date(event.observed_at).toLocaleString()}</time>
                    </span>
                    <span className="security-row-rule">{event.rule_name}</span>
                    <span className="security-row-summary">{event.summary}</span>
                    <span className="security-row-meta">
                      <code className="security-row-ip">{event.src_ip ?? "—"}</code>
                      <span>{event.event_count}x / {formatWindow(event.window_seconds)}</span>
                      <span>{hostLabel(event, hosts)}</span>
                    </span>
                  </button>
                  <div className="security-row-actions">{actionFor(event)}</div>
                </li>
              ))}
            </ol>
            {total > visibleEvents.length && (
              <p className="muted small">
                Showing {visibleEvents.length} of {total} matching signals
                {hostFilter === "hub" ? " (Hub-only filters the loaded page client-side)" : ""}.
              </p>
            )}
          </>
        )}
      </section>

      <section aria-labelledby="security-detail-title" className="security-detail-panel">
        {!selected ? (
          <Panel className="security-placeholder">
            <p className="muted">Select a signal to inspect its recorded evidence.</p>
          </Panel>
        ) : (
          <>
            <div className="panel-head">
              <div>
                <h2 id="security-detail-title">Signal detail</h2>
                <p>
                  <code>{selected.rule_name}</code> · {hostLabel(selected, hosts)}
                </p>
              </div>
              <Badge tone={SEVERITY_TONE[selected.severity]}>{selected.severity}</Badge>
            </div>
            <dl className="security-meta">
              <div><dt>Observed</dt><dd><time dateTime={selected.observed_at}>{new Date(selected.observed_at).toLocaleString()}</time></dd></div>
              <div><dt>Recorded</dt><dd><time dateTime={selected.created_at}>{new Date(selected.created_at).toLocaleString()}</time></dd></div>
              <div><dt>Source</dt><dd><code>{selected.source}</code></dd></div>
              <div><dt>Category</dt><dd><code>{selected.category}</code></dd></div>
              <div><dt>Source IP</dt><dd><code>{selected.src_ip ?? "—"}</code></dd></div>
              <div><dt>Target service</dt><dd><code>{selected.target_service ?? "—"}</code></dd></div>
              <div><dt>Event count</dt><dd>{selected.event_count}x over {formatWindow(selected.window_seconds)}</dd></div>
              <div><dt>Status</dt><dd>{selected.incident_id ? "Escalated to an incident" : selected.agent_id === null ? "Hub signal (no host incident)" : "Signal only"}</dd></div>
            </dl>
            <p className="security-detail-summary">{selected.summary}</p>
            <h3>Recorded details (redacted)</h3>
            {Object.keys(selected.details).length === 0 ? (
              <p className="muted">No additional details were recorded for this signal.</p>
            ) : (
              <table className="security-details">
                <thead><tr><th scope="col">Key</th><th scope="col">Value</th></tr></thead>
                <tbody>
                  {Object.entries(selected.details).map(([key, value]) => (
                    <tr key={key}>
                      <td><code>{key}</code></td>
                      <td><code>{value === null ? "null" : String(value)}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="security-detail-actions">{actionFor(selected)}</div>
            <Notice tone="info" className="security-notice">
              This signal is measured evidence recorded at observation time — not an AI
              hypothesis and not a human-confirmed resolution.
            </Notice>
          </>
        )}
      </section>
    </div>
  </>;
}
