"use client";

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Host, HostMetric } from "@opspilot/contracts";
import type { HostListPage } from "@opspilot/contracts/host-lifecycle";
import { api, ApiError } from "../lib/api";
import { hasFreshSample, percent, pressure, resourcePressure, resources, type Resource } from "../lib/host-pressure";
import { AsciiLoading } from "./ascii-card-reveal";
import { HostControls } from "./host-controls";
import { HostSignals } from "./host-signals";
import { HostSystemd } from "./host-systemd";
import { SecuritySignalsStrip } from "./security-strip";
import { SeriesHistory } from "./series-history";
import { Badge, Button, ButtonLink, Input, Notice, Panel } from "./ui";
import { WorkspaceIcon } from "./workspace-shell";

type FleetIncident = {
  id: string;
  agent_id: string;
  hostname: string;
  title: string;
  category: string;
  status: string;
  created_at: string;
};

type Props = {
  refreshKey: number;
  fleet: HostListPage | null;
  failure: string;
  openIncidents: number | null;
  incidentsStale: boolean;
  incidents: FleetIncident[];
  onOpenIncident: (id: string) => void;
  inspectHost: { id: string; resource?: Resource } | null;
  onInspectionHandled: (inspection: NonNullable<Props["inspectHost"]>) => void;
  onFleetRefresh: () => void;
};
const stamp = (s: string | null) => (s ? new Date(s).toLocaleString() : "Not observed");

const age = (s: string | null, now: number) => {
  if (!s) return "Not observed";
  const seconds = Math.max(0, Math.floor((now - Date.parse(s)) / 1000));
  return seconds < 60
    ? `${seconds}s ago`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m ago`
      : seconds < 86400
        ? `${Math.floor(seconds / 3600)}h ago`
        : `${Math.floor(seconds / 86400)}d ago`;
};

const pressureLabel = { within: "Within limit", near: "Near limit", exceeded: "Limit reached" };
const pressureClass = (state?: keyof typeof pressureLabel) =>
  state === "exceeded" ? "measurement--danger" : state === "near" ? "measurement--warning" : "";

function selectWithTransition(update: () => void) {
  if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce), (max-width: 700px)").matches) {
    update();
    return;
  }
  void document.startViewTransition(() => flushSync(update)).finished.catch(() => {});
}
export function HostWorkspace({
  refreshKey,
  fleet: fleetProp,
  failure,
  openIncidents,
  incidentsStale,
  incidents,
  onOpenIncident,
  inspectHost,
  onInspectionHandled,
  onFleetRefresh,
}: Props) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [selected, setSelected] = useState<string | null | undefined>(undefined);
  const [selectionNotice, setSelectionNotice] = useState("");
  const [appliedInspection, setAppliedInspection] = useState<Props["inspectHost"]>(null);
  const [history, setHistory] = useState<{ id: string; samples: HostMetric[] } | null>(null);
  const [historyRequest, setHistoryRequest] = useState<{ id: string; pending: boolean; error: string | null } | null>(null);
  const [historyMode, setHistoryMode] = useState<"resource" | "network">("resource");
  const [resource, setResource] = useState<Resource | "all">("all");
  const [now, setNow] = useState(Date.now());
  const inspectorHeading = useRef<HTMLHeadingElement>(null);
  const fleet = fleetProp;

  const hosts = fleet?.hosts ?? [];
  const rows = hosts.map(host => ({ host, risk: fleet && !failure ? pressure(host, fleet, now) : null }));
  rows.sort((a, b) => (a.risk?.headroom ?? Infinity) - (b.risk?.headroom ?? Infinity));

  if (inspectHost && inspectHost !== appliedInspection) {
    setAppliedInspection(inspectHost);
    setSelected(inspectHost.id);
    setSelectionNotice("");
    setResource(inspectHost.resource ?? "all");
    setHistoryMode("resource");
  } else if (rows.length && selected === undefined) {
    setSelected(rows[0].host.id);
  } else if (fleet && selected && !fleet.hosts.some(host => host.id === selected)) {
    setSelected(null);
    setSelectionNotice("The selected host is no longer in the loaded host list. Select another host.");
  }

  useEffect(() => {
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, []);

  useEffect(() => {
    // Keep cached history for same-host retries, but never carry it across host changes.
    setHistory(previous => previous?.id === selected ? previous : null);
    setHistoryRequest(previous => previous?.id === selected ? previous : null);
    if (!selected) return;
    const hostId = selected;
    let active = true;
    let pending = false;
    const controller = new AbortController();

    async function load() {
      if (pending) return;
      pending = true;
      setHistoryRequest(previous => ({ id: hostId, pending: true, error: previous?.id === hostId ? previous.error : null }));
      try {
        const samples: HostMetric[] = await api(`/hosts/${hostId}/metrics`, "GET", undefined, controller.signal);
        if (active) {
          setHistory({ id: hostId, samples });
          setHistoryRequest({ id: hostId, pending: false, error: null });
        }
      } catch (e) {
        if (active && !(e instanceof ApiError && e.status === 401)) {
          setHistoryRequest({ id: hostId, pending: false, error: e instanceof Error ? e.message : String(e) });
        }
      } finally {
        pending = false;
      }
    }

    void load();
    const poll = setInterval(() => void load(), 10000);
    return () => {
      active = false;
      controller.abort();
      clearInterval(poll);
    };
  }, [selected, refreshKey]);

  useEffect(() => {
    if (!inspectHost) return;
    const frame = window.requestAnimationFrame(() => {
      inspectorHeading.current?.closest(".host-inspector")?.scrollIntoView({ block: "start" });
      inspectorHeading.current?.focus({ preventScroll: true });
      onInspectionHandled(inspectHost);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [inspectHost, onInspectionHandled]);

  const fleetLoading = !fleet && !failure;
  const term = query.trim().toLowerCase();
  const visible = rows.filter(({ host, risk }) =>
    `${host.hostname} ${host.id}`.toLowerCase().includes(term) &&
    (status === "all" || host.status === status || (status === "attention" && !!risk && risk.state !== "within")),
  );
  const counts = {
    exceeded: rows.filter(({ risk }) => risk?.state === "exceeded").length,
    near: rows.filter(({ risk }) => risk?.state === "near").length,
    within: rows.filter(({ risk }) => risk?.state === "within").length,
  };
  const assessed = rows.filter(({ risk }) => risk !== null).length;
  const host = hosts.find(h => h.id === selected);
  const stale = (h: Host) => !fleet || !hasFreshSample(h, fleet, now);
  const selectedRisk = host && fleet && !failure ? pressure(host, fleet, now) : null;
  const activeHistoryRequest = historyRequest?.id === selected ? historyRequest : null;
  const activeHistoryError = activeHistoryRequest?.error ?? "";
  const historyPending = activeHistoryRequest?.pending ?? false;
  const relatedIncident = host ? incidents.find(i => i.agent_id === host.id && i.status === "open") : undefined;

  function scrollInspectorOnNarrow() {
    if (typeof window === "undefined" || !window.matchMedia("(max-width: 1023px)").matches) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.requestAnimationFrame(() => {
      inspectorHeading.current?.closest(".host-inspector")?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    });
  }

  function selectHost(id: string) {
    if (id === selected) {
      scrollInspectorOnNarrow();
      return;
    }
    selectWithTransition(() => {
      setSelected(id);
      setSelectionNotice("");
    });
    scrollInspectorOnNarrow();
  }

  function handleHostDeleted() {
    setSelected(null);
    setSelectionNotice("Host deleted and removed from the fleet.");
    onFleetRefresh();
  }

  return (
    <section aria-labelledby="fleet-title" className="fleet-section">
      <div className="host-inventory-summary">
        <div>
          <h2 id="fleet-title">{fleet ? `${fleet.online} of ${fleet.total} hosts online${failure ? " · cached" : ""}` : failure ? "Host inventory unavailable" : "Host inventory"}</h2>
          <p>Agent connectivity and resource limits are measured independently of endpoint health.</p>
        </div>
        {fleet && !failure && (
          <div className="host-summary-counts">
            {assessed ? (
              <>
                <div><strong>{counts.exceeded}</strong> Limit reached</div>
                <div><strong>{counts.near}</strong> Near limit</div>
                <div><strong>{counts.within}</strong> Within limit</div>
                <p>{assessed} of {hosts.length} loaded hosts assessed</p>
              </>
            ) : <span>No hosts assessed</span>}
          </div>
        )}
      </div>

      {failure && (
        <Notice tone="warning" role="alert">
          Host refresh failed: {failure}.{" "}
          {fleet
            ? `Showing stale cached values from ${stamp(fleet.observed_at)}; connectivity may have changed.`
            : "Fleet data is unavailable, not an empty fleet."}
        </Notice>
      )}

      <div className="fleet-workspace">
        <div className="fleet-list" id="host-inventory-list">
          <h2>Host inventory</h2>
          <div className="host-inventory-toolbar">
            <div className="host-search">
              <label className="sr-only" htmlFor="host-search">Search hosts</label>
              <Input id="host-search" type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search hosts or ID…" />
            </div>
            <label className="sr-only" htmlFor="host-status-filter">Filter by host status</label>
            <select className="ui-input" id="host-status-filter" value={status} onChange={e => setStatus(e.target.value)}>
              <option value="all">All statuses</option>
              <option value="online">Online</option>
              <option value="offline">Offline</option>
              <option value="attention">Needs attention</option>
            </select>
            <span className="tiny">Highest risk first</span>
          </div>
          <div className="host-table-group">
            <div
              className="host-table-scroll"
              role="region"
              aria-label="Host inventory table, horizontally scrollable"
              tabIndex={0}
            >
              <table className="host-table">
                <caption className="sr-only">
                  Host connectivity, measured resources and last agent contact. Offline or stale samples are historical; missing measurements are unavailable, not zero.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Host</th>
                    <th scope="col">Agent</th>
                    <th scope="col">CPU / limit</th>
                    <th scope="col">Memory / limit</th>
                    <th scope="col">Disk / limit</th>
                    <th scope="col">Resource status</th>
                  </tr>
                </thead>
                <tbody>
                  {fleetLoading && <tr className="host-loading-row"><td colSpan={6}><AsciiLoading label="Loading host inventory…" lines={3} widths={["85%", "77%", "82%"]} /></td></tr>}
                  {visible.map(({ host: h, risk }) => (
                    <tr key={h.id} className={selected === h.id ? "host-selected" : ""}>
                      <th scope="row">
                        <Button
                          variant="ghost"
                          aria-pressed={selected === h.id}
                          aria-controls="host-inspector"
                          onClick={() => selectHost(h.id)}
                        >
                          <WorkspaceIcon name="hosts" />{h.hostname}
                          <svg className="host-selection-arrow" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M4 10h12m-5-5 5 5-5 5" /></svg>
                          <span className="sr-only">
                            {selected === h.id ? ", selected" : ", inspect host"}
                          </span>
                        </Button>
                        <small>{h.version ? `Agent ${h.version}` : "Agent version unavailable"}</small>
                        {(failure || h.status === "offline" || stale(h)) && (
                          <small>
                            {failure ? "Cached" : h.sampled_at ? "Historical sample" : "No measurement"}
                            {h.sampled_at && (
                              <>
                                {" "}·{" "}
                                <time dateTime={h.sampled_at} title={stamp(h.sampled_at)}>
                                  {age(h.sampled_at, now)}
                                </time>
                              </>
                            )}
                          </small>
                        )}
                      </th>
                      <td data-cell="agent">
                        {h.revoked_at && <span className="measurement--danger">Revoked</span>}
                        <span
                          className={
                            failure
                              ? "measurement--unknown"
                              : h.status === "online"
                                ? "measurement--success"
                                : "measurement--warning"
                          }
                        >
                          {h.status === "online" ? "Online" : "Offline"}
                          {failure ? " (cached)" : ""}
                        </span>
                        <small><time dateTime={h.last_seen_at ?? undefined} title={stamp(h.last_seen_at)}>{age(h.last_seen_at, now)}</time></small>
                      </td>
                      {resources.map(({ key, label }) => {
                        const reading = fleet && !failure ? resourcePressure(h, fleet, now, key) : null;
                        const limit = fleet?.thresholds?.[key] ?? null;
                        return <td key={key} data-label={`${label} / limit`}>
                          <span className={pressureClass(reading?.state)} aria-label={h[key] == null ? "No measurement" : undefined}>{percent(h[key])}{` / ${percent(limit)}`}</span>
                        </td>;
                      })}
                      <td data-cell="status" data-label="Resource status"><span className={pressureClass(risk?.state)}>{risk ? pressureLabel[risk.state] : failure ? "Cached" : h.status === "offline" ? "Historical" : stale(h) ? "No fresh sample" : "Unavailable"}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {fleet && !failure && !hosts.length && (
              <p className="empty">
                No hosts enrolled. Connect a server to see agent connectivity and measured resource usage.
              </p>
            )}
            {hosts.length > 0 && !visible.length && (
              <p className="empty" role="status">
                No hosts match these filters.{" "}
                <Button variant="ghost" onClick={() => { setQuery(""); setStatus("all"); }}>Clear filters</Button>
              </p>
            )}

            <p className="tiny fleet-coverage" role="status">
              {fleet && `${visible.length} of ${hosts.length} loaded · ${fleet.total} enrolled · Sorted by resource risk`}
            </p>

          </div>
          <p className="tiny fleet-freshness">
            {fleet && (
              <>
                Fleet observed <time dateTime={fleet.observed_at}>{stamp(fleet.observed_at)}</time>.{" "}
              </>
            )}
            Offline or stale samples stay in the inventory as historical readings. Resource status requires fresh telemetry.
          </p>
          {host && (
            <a className="inspector-jump" href="#host-inspector">
              View {host.hostname} details
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M10 3v14m-5-5 5 5 5-5" /></svg>
            </a>
          )}
          <section className="host-guidance">
            <div>
              <h2>Connect another server</h2>
              <p className="muted">Install the Linux agent to add this server’s resource signals to the fleet.</p>
            </div>
            <ButtonLink href="/connect"><WorkspaceIcon name="terminal" />Agent installation</ButtonLink>
          </section>
        </div>

        <Panel className="host-inspector" id="host-inspector" role="region" aria-labelledby="host-inspector-title" tabIndex={-1}>
          <div className="panel-head">
            <h2 id="host-inspector-title" ref={inspectorHeading} tabIndex={-1}>{host ? host.hostname : "Host inspector"}</h2>
            <div className="host-inspector-head-actions">
              {host && (
                host.revoked_at
                  ? <Badge tone="danger">Revoked</Badge>
                  : <Badge tone={host.status === "online" && !failure ? "success" : "warning"}>
                      {host.status === "online" ? "Online" : "Offline"}
                      {failure ? " (cached)" : ""}
                    </Badge>
              )}
              <a className="mobile-pane-jump" href="#host-inventory-list">↑ Hosts</a>
            </div>
          </div>

          {fleetLoading ? <AsciiLoading label="Loading host details…" />
            : !host ? (
            <p className="muted" role="status">
              {selectionNotice || "Select a host to inspect its observations and resource history."}
            </p>
          ) : (
            <div className="host-inspector-body">
              <div className="inspector-history">
                <div className="inspector-headline">
                  {selectedRisk ? (
                    <>
                      <span>{selectedRisk.label}</span>
                      <p><strong>{percent(selectedRisk.value)}</strong> / {percent(selectedRisk.limit)} limit</p>
                      <Badge tone={selectedRisk.state === "exceeded" ? "danger" : selectedRisk.state === "near" ? "warning" : "neutral"}>{pressureLabel[selectedRisk.state]}</Badge>
                    </>
                  ) : (
                    <>
                      <strong>Resource assessment unavailable</strong>
                      <p className="tiny">{failure ? "Cached fleet data" : host.status === "offline" ? "Offline; sample is historical" : stale(host) ? "No fresh sample" : "No configured comparable limit"}</p>
                    </>
                  )}
                </div>
                <p className="tiny inspector-sample">
                  Latest sample <time dateTime={host.sampled_at ?? undefined}>{stamp(host.sampled_at)}</time> ·{" "}
                  {failure
                    ? "Cached, not live"
                    : host.status === "offline"
                      ? "Historical, not live"
                      : stale(host)
                        ? "Stale / unavailable"
                        : `Within ${fleet?.stale_after_seconds ?? 60}s freshness window`}
                </p>
                <div className="history-stage">
                  <div className="history-modes" role="group" aria-label="History view">
                    <Button aria-pressed={historyMode === "resource"} aria-controls="host-history-chart" onClick={() => setHistoryMode("resource")}>Resource (%)</Button>
                    <Button aria-pressed={historyMode === "network"} aria-controls="host-history-chart" onClick={() => setHistoryMode("network")}>Network (Mb/s)</Button>
                  </div>
                  {historyMode === "resource" && (
                    <div className="inspector-resources" role="group" aria-label="Resource history">
                      <Button variant="ghost" aria-pressed={resource === "all"} aria-controls="host-history-chart" onClick={() => setResource("all")}>
                        <span className="resource-label">All</span>
                      </Button>
                      {resources.map(({ key, label }) => (
                        <Button key={key} variant="ghost" aria-pressed={resource === key} aria-controls="host-history-chart" onClick={() => setResource(key)}>
                          <span className="resource-label">{label}</span>
                          <span
                            className={`resource-value ${pressureClass(fleet && !failure ? resourcePressure(host, fleet, now, key)?.state : undefined)}`}
                            aria-label={host[key] == null ? "No measurement" : undefined}
                          >
                            {percent(host[key])}
                          </span>
                        </Button>
                      ))}
                    </div>
                  )}
                  {historyPending && activeHistoryError && history?.id === host.id ? (
                    <Notice tone="warning">Refreshing history. Cached history below is stale.</Notice>
                  ) : !historyPending && activeHistoryError ? (
                    <Notice tone="warning">
                      Resource history refresh failed: {activeHistoryError}.{" "}
                      {history?.id === host.id ? "Cached history below is stale." : "History unavailable."}
                    </Notice>
                  ) : null}
                  <div id="host-history-chart">
                    {history?.id === host.id ? (
                      <SeriesHistory
                        key={`${host.id}:${historyMode}`}
                        mode={historyMode}
                        samples={history.samples}
                        resource={resource}
                        now={now}
                        staleAfterSeconds={fleet?.stale_after_seconds ?? 60}
                        current={!failure && !stale(host) && !activeHistoryError}
                        cached={!!failure || !!activeHistoryError}
                      />
                    ) : !activeHistoryError || historyPending ? (
                      <AsciiLoading label="Loading resource history…" variant="dither" lines={4} widths={["100%", "90%", "100%", "84%"]} />
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="inspector-context">
                <HostSystemd key={host.id} hostId={host.id} refreshKey={refreshKey} />
                <HostSignals key={`signals-${host.id}`} hostId={host.id} refreshKey={refreshKey} />
                <SecuritySignalsStrip
                  key={`security-${host.id}`}
                  agentId={host.id}
                  capabilityActive={host.capabilities.includes("security_events")}
                  refreshKey={refreshKey}
                />
                <section className="inspector-incident" aria-labelledby="related-incident-title">
                  <h3 id="related-incident-title">Related incident</h3>
                  {relatedIncident ? (
                    <>
                      <p>{relatedIncident.title}</p>
                      <Button variant="primary" onClick={() => onOpenIncident(relatedIncident.id)}>
                        Open investigation{" "}
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M5 12h14 M13 6l6 6-6 6" />
                        </svg>
                      </Button>
                    </>
                  ) : openIncidents === null && !incidentsStale ? (
                    <AsciiLoading label="Loading related incidents…" />
                  ) : (
                    <p className="muted small">{openIncidents === null ? "Related incident data is unavailable." : "No open incident for this host in the latest 100 records."}</p>
                  )}
                  {incidentsStale && openIncidents !== null && <p className="tiny">Cached incident records; the latest refresh failed.</p>}
                  <p className="tiny">Measured signals only. No root cause inferred.</p>
                </section>
                <HostControls
                  key={`controls-${host.id}`}
                  host={host}
                  defaults={fleet?.thresholds ?? { cpu_percent: null, memory_percent: null, disk_percent: null }}
                  onFleetRefresh={onFleetRefresh}
                  onHostDeleted={handleHostDeleted}
                />
                <details className="host-metadata">
                  <summary>Host identity &amp; last contact</summary>
                  <p className="tiny">OS and capacity unavailable · Uptime: Not collected</p>
                  <dl className="host-facts">
                    <dt>Host ID</dt>
                    <dd>{host.id}</dd>
                    <dt>Agent version</dt>
                    <dd>{host.version || "Unavailable"}{host.protocol_version ? ` · protocol v${host.protocol_version}` : " · legacy (no hello)"}</dd>
                    <dt>Negotiated capabilities</dt>
                    <dd>{host.capabilities.length ? host.capabilities.join(", ") : "None reported"}</dd>
                    <dt>Credential status</dt>
                    <dd>
                      {host.revoked_at
                        ? <>Revoked <time dateTime={host.revoked_at}>{stamp(host.revoked_at)}</time></>
                        : "Active"}
                      {host.last_rotated_at ? <> · last rotated <time dateTime={host.last_rotated_at}>{stamp(host.last_rotated_at)}</time></> : ""}
                    </dd>
                    <dt>Last agent contact</dt>
                    <dd>
                      {stamp(host.last_seen_at)} · {age(host.last_seen_at, now)}
                    </dd>
                  </dl>
                </details>
              </div>
            </div>
          )}
        </Panel>
      </div>

    </section>
  );
}
