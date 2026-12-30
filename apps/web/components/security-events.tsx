"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Host } from "@opspilot/contracts";
import {
  isValidSecuritySrcIp,
  SECURITY_EVENT_CATEGORIES,
  SECURITY_TRIAGE_STATUSES,
  type SecurityEventCategory,
  type SecurityEventRecord,
  type SecurityEventSource,
  type SecuritySeverity,
  type SecuritySummaryResponse,
  type SecurityTriageStatus,
} from "@opspilot/contracts";
import { AsciiLoading } from "./ascii-card-reveal";
import { Badge, Button, Notice, Panel, Select } from "./ui";
import { WorkspaceIcon } from "./workspace-shell";
import { useCitationParam } from "../lib/use-citation-param";
import {
  ApiError,
  escalateSecurityEvent,
  getSecurityEvent,
  getSecurityEvents,
  getSecuritySummary,
  triageSecurityEvent,
} from "../lib/api";

const SEVERITY_TONE: Record<SecuritySeverity, "danger" | "warning" | "neutral"> = {
  critical: "danger",
  high: "danger",
  medium: "warning",
  low: "neutral",
};

const TRIAGE_TONE: Record<SecurityTriageStatus, "neutral" | "info" | "warning"> = {
  open: "neutral",
  acknowledged: "info",
  dismissed: "warning",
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

const PAGE_SIZE = 25;
const EVENT_UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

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
 * Measured security signals (security_events) with summary, server-side filters,
 * pagination, human triage and incident escalation. Signals are recorded evidence —
 * never AI conclusions; triage states (open/acknowledged/dismissed) are human review
 * annotations distinct from both the measured severity and escalated incidents.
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
  const [categoryFilter, setCategoryFilter] = useState("");
  const [triageFilter, setTriageFilter] = useState("");
  const [srcIpFilter, setSrcIpFilter] = useState("");
  const [appliedSrcIp, setAppliedSrcIp] = useState("");
  const [queryText, setQueryText] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [escalatedFilter, setEscalatedFilter] = useState("");
  const [page, setPage] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deepLinkedEvent, setDeepLinkedEvent] = useState<SecurityEventRecord | null>(null);
  const [escalatingId, setEscalatingId] = useState<string | null>(null);
  const [triagingId, setTriagingId] = useState<string | null>(null);
  const [triageNote, setTriageNote] = useState("");
  const [actionError, setActionError] = useState("");
  const summaryReads = useRef<AbortController | null>(null);
  const eventsReads = useRef<AbortController | null>(null);
  const eventsRef = useRef<SecurityEventRecord[] | null>(null);
  eventsRef.current = events;

  // Citation deep link (`/security?event=<uuid>`): pre-select the event once loaded.
  const eventParam = useCitationParam("event");
  const appliedEventParam = useRef<string | null>(null);
  const eventsLoaded = events !== null;

  // Optional host deep link (`/security?host=<uuid>` from host workspace strip).
  const hostParam = useCitationParam("host");
  const appliedHostParam = useRef<string | null>(null);

  useEffect(() => {
    if (!hostParam || !EVENT_UUID_PATTERN.test(hostParam)) return;
    if (appliedHostParam.current === hostParam) return;
    appliedHostParam.current = hostParam;
    setHostFilter(hostParam);
    setPage(0);
  }, [hostParam]);

  // Clear any draft triage note when switching the inspected signal so a note
  // typed for one event cannot accidentally be submitted against another.
  useEffect(() => {
    setTriageNote("");
  }, [selectedId]);

  const trimmedSrcIp = srcIpFilter.trim();
  const srcIpInvalid = trimmedSrcIp.length > 0 && !isValidSecuritySrcIp(trimmedSrcIp);

  // Debounce free-text filters so typing does not spam the API, and only commit
  // valid IPv4/IPv6 addresses for srcIp so partial typing never triggers a 400.
  // Reset page directly on commit instead of a separate effect to avoid double-fetches.
  useEffect(() => {
    const nextValid = isValidSecuritySrcIp(trimmedSrcIp) ? trimmedSrcIp : "";
    if (nextValid === appliedSrcIp) return;
    const timer = setTimeout(() => {
      setAppliedSrcIp(nextValid);
      setPage(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [trimmedSrcIp, appliedSrcIp]);

  useEffect(() => {
    const nextQuery = queryText.trim();
    if (nextQuery === appliedQuery) return;
    const timer = setTimeout(() => {
      setAppliedQuery(nextQuery);
      setPage(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [queryText, appliedQuery]);

  // Apply the deep-link selection once the event list has loaded; if the referenced
  // signal is not on the active page (e.g. page 2+ or filtered out), fetch it by id.
  useEffect(() => {
    if (!eventParam) {
      appliedEventParam.current = null;
      setDeepLinkedEvent(null);
      return;
    }
    if (appliedEventParam.current === eventParam) return;
    // Match PR #72's citationHref UUID guard so malformed ?event= tokens never
    // trigger a spurious 400 GET /api/security/events/<invalid> request.
    if (!EVENT_UUID_PATTERN.test(eventParam)) {
      appliedEventParam.current = eventParam;
      setDeepLinkedEvent(null);
      setActionError("Referenced security signal link is invalid (expected a UUID).");
      return;
    }
    if (!eventsLoaded) return;

    const inActivePage = eventsRef.current?.find((event) => event.id === eventParam);
    if (inActivePage) {
      appliedEventParam.current = eventParam;
      setDeepLinkedEvent(null);
      setSelectedId(eventParam);
      return;
    }

    const controller = new AbortController();
    void (async () => {
      try {
        const record = await getSecurityEvent(eventParam, controller.signal);
        if (controller.signal.aborted) return;
        appliedEventParam.current = eventParam;
        setDeepLinkedEvent(record);
        setSelectedId(record.id);
      } catch (cause) {
        if (controller.signal.aborted || (cause instanceof ApiError && cause.status === 401)) return;
        appliedEventParam.current = eventParam;
        setActionError(cause instanceof Error ? cause.message : "Referenced security signal could not be loaded.");
      }
    })();
    return () => controller.abort();
  }, [eventParam, eventsLoaded]);

  const loadSummary = useCallback(
    async (signal: AbortSignal) => {
      try {
        const data = await getSecuritySummary(hours, signal);
        if (signal.aborted) return;
        setSummary(data);
        setSummaryError("");
      } catch (cause) {
        if (!signal.aborted && !(cause instanceof ApiError && cause.status === 401)) {
          setSummaryError(cause instanceof Error ? cause.message : "Summary could not be loaded.");
        }
      }
    },
    [hours],
  );

  const loadEvents = useCallback(
    async (signal: AbortSignal) => {
      try {
        const data = await getSecurityEvents(
          {
            agentId: hostFilter && hostFilter !== "hub" ? hostFilter : undefined,
            scope: hostFilter === "hub" ? "hub" : undefined,
            severity: (severityFilter || undefined) as SecuritySeverity | undefined,
            source: (sourceFilter || undefined) as SecurityEventSource | undefined,
            category: (categoryFilter || undefined) as SecurityEventCategory | undefined,
            triageStatus: (triageFilter || undefined) as SecurityTriageStatus | undefined,
            srcIp: appliedSrcIp && isValidSecuritySrcIp(appliedSrcIp) ? appliedSrcIp : undefined,
            q: appliedQuery || undefined,
            escalated: escalatedFilter === "" ? undefined : escalatedFilter === "true",
            limit: PAGE_SIZE,
            offset: page * PAGE_SIZE,
          },
          signal,
        );
        if (signal.aborted) return;
        setEvents(data.events);
        setTotal(data.total);
        setEventsError("");
        const maxPage = Math.max(0, Math.ceil(data.total / PAGE_SIZE) - 1);
        setPage((current) => (current > maxPage ? maxPage : current));
      } catch (cause) {
        if (!signal.aborted && !(cause instanceof ApiError && cause.status === 401)) {
          setEventsError(cause instanceof Error ? cause.message : "Security signals could not be loaded.");
        }
      }
    },
    [hostFilter, severityFilter, sourceFilter, categoryFilter, triageFilter, appliedSrcIp, appliedQuery, escalatedFilter, page],
  );

  useEffect(() => {
    const controller = new AbortController();
    summaryReads.current = controller;
    void loadSummary(controller.signal);
    const timer = setInterval(() => void loadSummary(controller.signal), 10_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [loadSummary]);

  useEffect(() => {
    const controller = new AbortController();
    eventsReads.current = controller;
    void loadEvents(controller.signal);
    const timer = setInterval(() => void loadEvents(controller.signal), 10_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [loadEvents]);

  async function escalate(event: SecurityEventRecord) {
    setEscalatingId(event.id);
    setActionError("");
    try {
      const result = await escalateSecurityEvent(event.id);
      setEvents((current) =>
        current?.map((item) => (item.id === event.id ? { ...item, incident_id: result.incident_id } : item)) ?? null,
      );
      setDeepLinkedEvent((current) =>
        current?.id === event.id ? { ...current, incident_id: result.incident_id } : current,
      );
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setActionError(cause instanceof Error ? cause.message : "Escalation failed.");
      }
    } finally {
      setEscalatingId(null);
    }
  }

  async function triage(event: SecurityEventRecord, status: SecurityTriageStatus) {
    setTriagingId(event.id);
    setActionError("");
    try {
      const note = triageNote.trim();
      const result = await triageSecurityEvent(event.id, {
        status,
        ...(note ? { note } : {}),
      });
      const applyTriage = (item: SecurityEventRecord): SecurityEventRecord => ({
        ...item,
        triage_status: result.triage_status,
        triaged_at: result.triaged_at,
        triaged_by: result.triaged_by,
        triage_note: result.triage_note,
      });
      setEvents((current) =>
        current?.map((item) => (item.id === event.id ? applyTriage(item) : item)) ?? null,
      );
      setDeepLinkedEvent((current) => (current?.id === event.id ? applyTriage(current) : current));
      setTriageNote("");
      // Refresh summary counts immediately so by_triage reflects the human update
      // without waiting for the next background polling interval.
      if (summaryReads.current) void loadSummary(summaryReads.current.signal);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setActionError(cause instanceof Error ? cause.message : "Triage update failed.");
      }
    } finally {
      setTriagingId(null);
    }
  }

  // All filtering is server-side; the loaded page is exactly what the API returned.
  const visibleEvents = events ?? [];
  const selected =
    visibleEvents.find((event) => event.id === selectedId) ??
    (deepLinkedEvent?.id === selectedId ? deepLinkedEvent : null);
  const highCritical = summary ? summary.by_severity.high + summary.by_severity.critical : 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const effectivePage = Math.min(page, totalPages - 1);
  const pageStart = total === 0 ? 0 : effectivePage * PAGE_SIZE + 1;
  const pageEnd = Math.min(total, (effectivePage + 1) * PAGE_SIZE);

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
        <Select value={hostFilter} onChange={(e) => { setHostFilter(e.target.value); setPage(0); }} aria-label="Filter by host">
          <option value="">All hosts</option>
          <option value="hub">Hub-only</option>
          {hosts.map((host) => <option key={host.id} value={host.id}>{host.hostname}</option>)}
        </Select>
      </label>
      <label className="security-filter">
        <span>Severity</span>
        <Select value={severityFilter} onChange={(e) => { setSeverityFilter(e.target.value); setPage(0); }} aria-label="Filter by severity">
          <option value="">All</option>
          <option value="critical">critical</option>
          <option value="high">high</option>
          <option value="medium">medium</option>
          <option value="low">low</option>
        </Select>
      </label>
      <label className="security-filter">
        <span>Source</span>
        <Select value={sourceFilter} onChange={(e) => { setSourceFilter(e.target.value); setPage(0); }} aria-label="Filter by source">
          <option value="">All</option>
          {SUMMARY_SOURCES.map((source) => <option key={source} value={source}>{source}</option>)}
        </Select>
      </label>
      <label className="security-filter">
        <span>Category</span>
        <Select value={categoryFilter} onChange={(e) => { setCategoryFilter(e.target.value); setPage(0); }} aria-label="Filter by category">
          <option value="">All</option>
          {SECURITY_EVENT_CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}
        </Select>
      </label>
      <label className="security-filter">
        <span>Triage</span>
        <Select value={triageFilter} onChange={(e) => { setTriageFilter(e.target.value); setPage(0); }} aria-label="Filter by triage status">
          <option value="">All</option>
          {SECURITY_TRIAGE_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
        </Select>
      </label>
      <label className="security-filter">
        <span>Status</span>
        <Select value={escalatedFilter} onChange={(e) => { setEscalatedFilter(e.target.value); setPage(0); }} aria-label="Filter by escalation status">
          <option value="">All</option>
          <option value="true">Escalated</option>
          <option value="false">Signals only</option>
        </Select>
      </label>
      <label className="security-filter">
        <span>Source IP</span>
        <input
          className="ui-input security-filter-input"
          type="text"
          value={srcIpFilter}
          onChange={(e) => setSrcIpFilter(e.target.value)}
          placeholder="e.g. 192.0.2.10"
          aria-label="Filter by source IP"
          aria-invalid={srcIpInvalid || undefined}
          aria-describedby={srcIpInvalid ? "security-src-ip-hint" : undefined}
          maxLength={64}
        />
        {srcIpInvalid && (
          <span id="security-src-ip-hint" className="security-filter-hint">
            Enter a full IPv4 or IPv6 address
          </span>
        )}
      </label>
      <label className="security-filter">
        <span>Rule search</span>
        <input
          className="ui-input security-filter-input"
          type="search"
          value={queryText}
          onChange={(e) => setQueryText(e.target.value)}
          placeholder="rule name contains…"
          aria-label="Search rule name"
          maxLength={120}
        />
      </label>
      <Button
        size="sm"
        className="security-controls-refresh"
        onClick={() => {
          if (summaryReads.current) void loadSummary(summaryReads.current.signal);
          if (eventsReads.current) void loadEvents(eventsReads.current.signal);
        }}
      >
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
          <div className="security-stat">
            <dt>Triage: open</dt>
            <dd>{summary.by_triage.open}</dd>
          </div>
          <div className="security-stat">
            <dt>Triage: acknowledged</dt>
            <dd>{summary.by_triage.acknowledged}</dd>
          </div>
          <div className="security-stat">
            <dt>Triage: dismissed</dt>
            <dd>{summary.by_triage.dismissed}</dd>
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
      collectors — evidence, not AI conclusions. Triage states (open / acknowledged /
      dismissed) are human review annotations; escalating opens a distinct incident for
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
                  : total === 0 && hostFilter === "" && severityFilter === "" && sourceFilter === "" && categoryFilter === "" && triageFilter === "" && escalatedFilter === "" && !appliedSrcIp && !appliedQuery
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
                      <Badge tone={TRIAGE_TONE[event.triage_status]}>{event.triage_status}</Badge>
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
            <div className="security-pagination" role="group" aria-label="Pagination">
              <Button
                size="sm"
                variant="secondary"
                disabled={effectivePage === 0 || events === null}
                aria-label="Previous page"
                onClick={() => setPage((current) => Math.max(0, Math.min(current, totalPages - 1) - 1))}
              >
                Previous
              </Button>
              <span className="security-pagination-status" role="status">
                {total === 0
                  ? "No matching signals"
                  : `Showing ${pageStart}–${pageEnd} of ${total} · page ${effectivePage + 1} of ${totalPages}`}
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={events === null || pageEnd >= total}
                aria-label="Next page"
                onClick={() => setPage((current) => Math.min(totalPages - 1, current + 1))}
              >
                Next
              </Button>
            </div>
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
              <div>
                <dt>Triage</dt>
                <dd>
                  <Badge tone={TRIAGE_TONE[selected.triage_status]}>{selected.triage_status}</Badge>
                  {selected.triaged_at && (
                    <span className="security-triage-meta">
                      {" "}· <time dateTime={selected.triaged_at}>{new Date(selected.triaged_at).toLocaleString()}</time>
                      {selected.triaged_by ? ` by ${selected.triaged_by}` : ""}
                    </span>
                  )}
                </dd>
              </div>
            </dl>
            {selected.triage_note && (
              <p className="security-triage-note">
                <strong>Triage note:</strong> {selected.triage_note}
              </p>
            )}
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

            <h3 id="security-triage-heading">Human triage</h3>
            <p className="muted small">
              Triage is a human review annotation on this measured signal — it does not
              change the recorded severity and is distinct from incident escalation and
              human-confirmed resolutions.
            </p>
            <div className="security-triage-controls" role="group" aria-labelledby="security-triage-heading">
              <label className="security-filter security-triage-note-input">
                <span>Note (optional, max 500 chars)</span>
                <input
                  className="ui-input"
                  type="text"
                  value={triageNote}
                  onChange={(e) => setTriageNote(e.target.value)}
                  placeholder="Short human note…"
                  aria-label="Triage note"
                  maxLength={500}
                  disabled={triagingId !== null}
                />
              </label>
              <div className="security-triage-buttons">
                {selected.triage_status !== "acknowledged" && (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={triagingId === selected.id}
                    disabled={triagingId !== null && triagingId !== selected.id}
                    aria-label={`Acknowledge signal: ${selected.rule_name}`}
                    onClick={() => void triage(selected, "acknowledged")}
                  >
                    Acknowledge
                  </Button>
                )}
                {selected.triage_status !== "dismissed" && (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={triagingId === selected.id}
                    disabled={triagingId !== null && triagingId !== selected.id}
                    aria-label={`Dismiss signal: ${selected.rule_name}`}
                    onClick={() => void triage(selected, "dismissed")}
                  >
                    Dismiss
                  </Button>
                )}
                {selected.triage_status !== "open" && (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={triagingId === selected.id}
                    disabled={triagingId !== null && triagingId !== selected.id}
                    aria-label={`Reopen signal: ${selected.rule_name}`}
                    onClick={() => void triage(selected, "open")}
                  >
                    Reopen
                  </Button>
                )}
              </div>
            </div>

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
