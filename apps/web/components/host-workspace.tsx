"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { Host, HostList, HostMetric } from "@opspilot/contracts";
import { AsciiLoading } from "./ascii-card-reveal";
import { Badge, Button, ButtonLink, Field, Input, Notice, Panel } from "./ui";
import { hasFreshSample, percent, pressure, resourcePressure, resources, type Resource } from "../lib/host-pressure";
import { WorkspaceIcon } from "./workspace-shell";
import { HostSystemd } from "./host-systemd";
import { deriveNetworkRates, type NetworkRatePoint } from "../lib/host-network";
import { api, ApiError, deleteHost, getHostThresholds, resetHostThresholds, revokeAgent, rotateAgentCredential, updateHostThresholds, type HostThresholdsPayload } from "../lib/api";

/** Host row as returned by the Hub: base host fields plus lifecycle timestamps. */
export type HostRow = Host & { revoked_at?: string | null; last_rotated_at?: string | null };

/**
 * Parses one threshold input: empty disables the limit (null); otherwise a finite
 * number in 0-100 is required. Returns the parsed value or a validation error.
 */
export function parseThresholdField(raw: string): { value: number | null } | { error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { value: null };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    return { error: "Enter a whole or decimal number between 0 and 100, or leave empty to disable the limit." };
  }
  return { value: parsed };
}

const conditionTone = { ok: "success", breaching: "warning", breached: "danger", cooldown: "info" } as const;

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
  fleet: HostList | null;
  failure: string;
  openIncidents: number | null;
  incidentsStale: boolean;
  incidents: FleetIncident[];
  onOpenIncident: (id: string) => void;
  inspectHost: { id: string; resource?: Resource } | null;
  onInspectionHandled: (inspection: NonNullable<Props["inspectHost"]>) => void;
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

type HistoryMode = Resource | "all";

const CHART_PAD_X = 14;
const CHART_TOP = 12;
const CHART_PLOT_HEIGHT = 172;
const CHART_SVG_HEIGHT = 212;
const CHART_MIN_SLOT_PX = 11;

const networkSeries = [{ label: "RX (download)", legend: "RX" }, { label: "TX (upload)", legend: "TX" }] as const;
const formatRate = (value: number | null) => {
  if (value === null) return "Unavailable";
  return `${value > 0 && value < 0.001 ? "<0.001" : Number(value.toFixed(3))} Mb/s`;
};
const formatAxisRate = (value: number) => {
  if (value === 0) return "0";
  if (value < 0.0001) return value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return String(Number(value.toPrecision(3)));
};

function niceScaleTop(maxValue: number) {
  if (!Number.isFinite(maxValue) || maxValue <= 0) return 1;
  const exponent = Math.floor(Math.log10(maxValue));
  const base = 10 ** exponent;
  const fraction = maxValue / base;
  const step = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(candidate => candidate >= fraction - 1e-9) ?? 10;
  return step * base;
}

type TimeTick = { t: number; anchor: "start" | "middle" | "end"; xPos: number };

type TimelineLayout = {
  first: number;
  last: number;
  duration: number;
  medianInterval: number;
  svgWidth: number;
  plotWidth: number;
  slotWidth: number;
  barWidth: number;
  x: (t: number) => number;
  gapIndices: number[];
  timeTicks: TimeTick[];
};

function computeIntervalStats(timestamps: readonly number[]) {
  // Median sampling interval drives both bar sizing and gap detection so isolated
  // short intervals don't collapse the rest of the chart into hairlines.
  const positiveGaps = timestamps
    .slice(1)
    .map((timestamp, i) => timestamp - timestamps[i])
    .filter(gap => gap > 0)
    .sort((a, b) => a - b);
  const medianInterval = positiveGaps.length ? positiveGaps[Math.floor(positiveGaps.length / 2)] : 15_000;
  const gapThreshold = Math.max(medianInterval * 3, 60_000);
  const gapIndices: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    if (timestamps[i] - timestamps[i - 1] > gapThreshold) gapIndices.push(i);
  }
  return { medianInterval, gapIndices };
}

function computeTimelineLayout(timestamps: readonly number[], plotViewportWidth: number): TimelineLayout {
  const first = timestamps[0] ?? 0;
  const last = timestamps[timestamps.length - 1] ?? first;
  const duration = Math.max(0, last - first);
  const { medianInterval, gapIndices } = computeIntervalStats(timestamps);
  const idealPlotWidth = duration > 0 ? (duration / medianInterval) * CHART_MIN_SLOT_PX : 0;
  const svgWidth = Math.max(plotViewportWidth, Math.min(2800, Math.round(idealPlotWidth + CHART_PAD_X * 2)));
  const plotWidth = Math.max(1, svgWidth - CHART_PAD_X * 2);
  const x = (t: number) => (duration ? CHART_PAD_X + ((t - first) / duration) * plotWidth : CHART_PAD_X + plotWidth / 2);
  const slotWidth = duration ? (plotWidth * medianInterval) / duration : 24;
  const barWidth = Math.min(24, Math.max(Math.min(5, slotWidth * 0.84), slotWidth * 0.76));
  const tickCount = duration > 0 ? Math.max(2, Math.floor(plotWidth / 150) + 1) : 1;
  const timeTicks = Array.from({ length: tickCount }, (_, i) => {
    if (tickCount === 1) return { t: first, anchor: "middle" as const, xPos: CHART_PAD_X + plotWidth / 2 };
    const ratio = i / (tickCount - 1);
    const t = first + duration * ratio;
    const anchor = i === 0 ? "start" as const : i === tickCount - 1 ? "end" as const : "middle" as const;
    return { t, anchor, xPos: x(t) };
  });
  return { first, last, duration, medianInterval, svgWidth, plotWidth, slotWidth, barWidth, x, gapIndices, timeTicks };
}

function HistorySeriesLabel({ label, index }: { label: string; index: number }) {
  return <span className="history-series-label"><span data-series={index} aria-hidden="true" />{label}</span>;
}

type HistoryChartFrameProps = {
  ariaLabel: string;
  svgAriaLabel: string;
  instructionsId: string;
  timestamps: readonly number[];
  selectedIndex: number;
  onSelectIndex: (index: number, announce: boolean) => void;
  yTicks: readonly number[];
  formatYTick: (value: number) => string;
  yAxisWidth: number;
  scaleMax: number;
  marksKey: string;
  formatTimeTick: (timestamp: number) => string;
  tooltipContent: ReactNode;
  tooltipLevel: number;
  showCursor: boolean;
  renderMarks: (ctx: {
    x: (t: number) => number;
    y: (v: number) => number;
    baseline: number;
    height: number;
    top: number;
    barWidth: number;
  }) => ReactNode;
};

function HistoryChartFrame({
  ariaLabel,
  svgAriaLabel,
  instructionsId,
  timestamps,
  selectedIndex,
  onSelectIndex,
  yTicks,
  formatYTick,
  yAxisWidth,
  scaleMax,
  marksKey,
  formatTimeTick,
  tooltipContent,
  tooltipLevel,
  showCursor,
  renderMarks,
}: HistoryChartFrameProps) {
  const marks = useRef<SVGGElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToLatestRef = useRef(true);
  const [plotViewportWidth, setPlotViewportWidth] = useState(400);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [showTooltip, setShowTooltip] = useState(false);

  const hasRows = timestamps.length > 0;
  useEffect(() => {
    if (!showTooltip) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowTooltip(false);
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [showTooltip]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !hasRows) return;
    const measure = () => {
      if (el.clientWidth > 0) setPlotViewportWidth(el.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasRows]);

  const layout = useMemo(() => computeTimelineLayout(timestamps, plotViewportWidth), [timestamps, plotViewportWidth]);
  const { first, duration, svgWidth, plotWidth, slotWidth, barWidth, x, gapIndices, timeTicks } = layout;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !hasRows || !stickToLatestRef.current) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    el.scrollLeft = maxScroll;
    setScrollLeft(el.scrollLeft);
  }, [hasRows, timestamps.length, svgWidth, plotViewportWidth]);

  function scrollColumnIntoView(index: number) {
    const el = scrollRef.current;
    if (!el || !hasRows) return;
    const targetX = x(timestamps[index]);
    if (targetX < el.scrollLeft + CHART_PAD_X + barWidth) {
      el.scrollLeft = Math.max(0, targetX - CHART_PAD_X - barWidth * 2);
    } else if (targetX > el.scrollLeft + el.clientWidth - CHART_PAD_X - barWidth) {
      el.scrollLeft = Math.min(el.scrollWidth - el.clientWidth, targetX - el.clientWidth + CHART_PAD_X + barWidth * 2);
    }
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    stickToLatestRef.current = maxScroll <= 0 || el.scrollLeft >= maxScroll - 8;
    setScrollLeft(el.scrollLeft);
  }

  const y = (n: number) => CHART_TOP + CHART_PLOT_HEIGHT * (1 - n / scaleMax);
  const baseline = y(0);
  const columnX = x(timestamps[selectedIndex]);
  const tooltipBarTopY = y(tooltipLevel);
  const visibleColumnX = Math.max(yAxisWidth, Math.min(yAxisWidth + plotViewportWidth, yAxisWidth + columnX - scrollLeft));
  const leftSpace = visibleColumnX - yAxisWidth - 12;
  const rightSpace = yAxisWidth + plotViewportWidth - visibleColumnX - 12;
  const tooltipSide = leftSpace > rightSpace
    ? (leftSpace >= 200 ? "left" : "pin-left")
    : (rightSpace >= 200 ? "right" : "pin-right");

  function inspectPoint(svg: SVGSVGElement, clientX: number, clientY: number, hover: boolean) {
    const bounds = svg.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const position = (clientX - bounds.left) / bounds.width * svgWidth;
    const vertical = (clientY - bounds.top) / bounds.height * CHART_SVG_HEIGHT;
    if (vertical < CHART_TOP || vertical > baseline) {
      setShowTooltip(false);
      return;
    }
    const timestamp = first + Math.max(0, Math.min(1, (position - CHART_PAD_X) / plotWidth)) * duration;
    let nearest = 0;
    for (let i = 1; i < timestamps.length; i++) {
      if (Math.abs(timestamps[i] - timestamp) < Math.abs(timestamps[nearest] - timestamp)) nearest = i;
    }
    const distance = Math.abs(position - x(timestamps[nearest]));
    const hitRadius = Math.max(barWidth / 2 + 2, Math.min(slotWidth / 2, 14));
    const hit = hover ? distance <= hitRadius : position >= CHART_PAD_X - barWidth && position <= CHART_PAD_X + plotWidth + barWidth;
    setShowTooltip(hover && hit);
    if (hit) {
      if (!hover || !showTooltip) marks.current?.getAnimations()[0]?.finish();
      onSelectIndex(nearest, false);
    }
  }

  return (
    <div
      className="history-plot"
      style={{ "--y-axis-width": `${yAxisWidth}px` } as CSSProperties}
      role="group"
      aria-label={ariaLabel}
      aria-describedby={instructionsId}
      tabIndex={timestamps.length > 1 ? 0 : undefined}
      onKeyDown={event => {
        const next = event.key === "ArrowLeft" ? Math.max(selectedIndex - 1, 0)
          : event.key === "ArrowRight" ? Math.min(selectedIndex + 1, timestamps.length - 1)
          : event.key === "Home" ? 0
          : event.key === "End" ? timestamps.length - 1
          : null;
        if (next === null) return;
        event.preventDefault();
        marks.current?.getAnimations()[0]?.finish();
        setShowTooltip(false);
        onSelectIndex(next, true);
        scrollColumnIntoView(next);
      }}
    >
      <div className="history-plot-frame">
        <svg
          className="history-y-axis"
          width={yAxisWidth}
          height={CHART_SVG_HEIGHT}
          viewBox={`0 0 ${yAxisWidth} ${CHART_SVG_HEIGHT}`}
          aria-hidden="true"
        >
          {yTicks.map(value => (
            <g key={value}>
              <text x={yAxisWidth - 8} y={y(value) + 4} textAnchor="end">{formatYTick(value)}</text>
              <line x1={yAxisWidth - 4} x2={yAxisWidth} y1={y(value)} y2={y(value)} className="chart-grid" />
            </g>
          ))}
        </svg>
        <div
          ref={scrollRef}
          className="history-plot-scroll"
          onScroll={event => {
            const el = event.currentTarget;
            const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
            stickToLatestRef.current = maxScroll <= 0 || el.scrollLeft >= maxScroll - 8;
            setScrollLeft(el.scrollLeft);
          }}
        >
          <svg
            width={svgWidth}
            height={CHART_SVG_HEIGHT}
            viewBox={`0 0 ${svgWidth} ${CHART_SVG_HEIGHT}`}
            role="img"
            aria-label={svgAriaLabel}
            onPointerMove={event => {
              if (event.pointerType === "mouse") inspectPoint(event.currentTarget, event.clientX, event.clientY, true);
            }}
            onClick={event => {
              const mouse = "pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "mouse";
              inspectPoint(event.currentTarget, event.clientX, event.clientY, mouse);
            }}
            onPointerLeave={() => setShowTooltip(false)}
          >
            {yTicks.map(value => (
              <line key={value} x1={0} x2={svgWidth} y1={y(value)} y2={y(value)} className="chart-grid" />
            ))}
            <g
              key={marksKey}
              ref={marks}
              className="history-marks"
              style={{ transformOrigin: `0 ${baseline}px` }}
            >
              {renderMarks({ x, y, baseline, height: CHART_PLOT_HEIGHT, top: CHART_TOP, barWidth })}
              {gapIndices.map(gapIndex => {
                const gapX = (x(timestamps[gapIndex - 1]) + x(timestamps[gapIndex])) / 2;
                return <line key={`gap-${gapIndex}`} x1={gapX} x2={gapX} y1={CHART_TOP} y2={baseline} className="chart-gap" aria-hidden="true" />;
              })}
            </g>
            {showCursor && <line x1={columnX} x2={columnX} y1={CHART_TOP} y2={baseline} className="chart-cursor" />}
            {timeTicks.map(({ t, anchor, xPos }, i) => (
              <text key={`${i}-${t}`} x={xPos} y={CHART_SVG_HEIGHT - 8} textAnchor={anchor}>{formatTimeTick(t)}</text>
            ))}
          </svg>
        </div>
      </div>
      {showTooltip && (
        <div
          className="history-tooltip"
          data-side={tooltipSide}
          aria-hidden="true"
          style={{
            "--column-x": `${visibleColumnX}px`,
            "--column-y": `${tooltipBarTopY}px`,
            "--column-y-ratio": `${(tooltipBarTopY / CHART_SVG_HEIGHT) * 100}%`,
          } as CSSProperties}
        >
          {tooltipContent}
        </div>
      )}
    </div>
  );
}

function NetworkColumns({ rows, current, cached, staleAfterSeconds, now, latestLabel }: {
  rows: readonly NetworkRatePoint[];
  current: boolean;
  cached: boolean;
  staleAfterSeconds: number;
  now: number;
  latestLabel: string;
}) {
  const instructionsId = useId();
  const [cursorTime, setCursorTime] = useState<number | null>(null);
  const [announceSelection, setAnnounceSelection] = useState(false);
  const latest = rows.length - 1;
  const cursorIndex = rows.findIndex(row => row.timestampMs === cursorTime);
  const index = cursorIndex < 0 ? latest : cursorIndex;
  const observation = rows[index];
  const newest = rows[latest];
  const timestamps = useMemo(() => rows.map(row => row.timestampMs), [rows]);
  const start = timestamps[0];
  const end = timestamps[latest];
  const span = Math.max(0, end - start);
  const recorded = observation.rxMbps !== null && observation.txMbps !== null;
  const status = index === latest ? latestLabel : recorded ? "Historical" : "Unavailable";
  const interval = observation.intervalSeconds;
  const valueText = recorded
    ? `${interval} seconds, RX (download) ${formatRate(observation.rxMbps)}, TX (upload) ${formatRate(observation.txMbps)}`
    : "Unavailable";
  const showSeconds = span < 180_000;
  const timeFormat = useMemo(() => new Intl.DateTimeFormat(undefined, {
    hour: "2-digit", minute: "2-digit", ...(showSeconds ? { second: "2-digit" } : {}),
  }), [showSeconds]);

  const maxStack = useMemo(() => {
    let best = 0;
    for (const { rxMbps, txMbps } of rows) {
      if (rxMbps !== null && txMbps !== null) best = Math.max(best, rxMbps + txMbps);
    }
    return best;
  }, [rows]);
  const scaleTop = niceScaleTop(maxStack);
  const yTicks = useMemo(() => [0, scaleTop / 2, scaleTop], [scaleTop]);
  const yAxisWidth = useMemo(() => {
    const maxChars = Math.max(...yTicks.map(v => formatAxisRate(v).length));
    return Math.max(44, maxChars * 7 + 14);
  }, [yTicks]);

  const gapCount = useMemo(() => computeIntervalStats(timestamps).gapIndices.length, [timestamps]);
  const staleBefore = now - staleAfterSeconds * 1000;
  const measuredIntervals = rows.filter(row => row.rxMbps !== null).length;
  const freshStatus = cached ? "Cached" : current && now - newest.timestampMs <= staleAfterSeconds * 1000 ? "Live" : "Historical";
  const durationLabel = !span ? "Single sample" : span < 60_000 ? `${Math.max(1, Math.round(span / 1000))} s` : `${Math.round(span / 60000)} min`;
  const tooltipLevel = recorded ? (observation.rxMbps ?? 0) + (observation.txMbps ?? 0) : 0;

  function select(targetIndex: number, announce: boolean) {
    setAnnounceSelection(announce);
    setCursorTime(targetIndex === latest ? null : rows[targetIndex].timestampMs);
  }

  const observationMeta = (
    <div className="history-observation-meta">
      <time dateTime={observation.sampledAt}>{stamp(observation.sampledAt)}</time>
      {recorded && interval != null && <span>{interval} s receipt interval</span>}
    </div>
  );

  const observationReadings = (
    <dl className="history-readings network-readings">
      {networkSeries.map(({ label }, i) => (
        <div key={label} data-series={i}>
          <dt>{label}:</dt>{" "}
          <dd className={!recorded ? "measurement--unknown" : undefined}>
            {formatRate(i === 0 ? observation.rxMbps : observation.txMbps)}
          </dd>
        </div>
      ))}
    </dl>
  );

  return (
    <figure className="resource-history network-history">
      <figcaption>
        <h3>Network traffic</h3>
        <span>
          {durationLabel}
          {" · "}{freshStatus}
          {gapCount ? ` · ${gapCount} gap${gapCount === 1 ? "" : "s"} marked` : ""}
        </span>
      </figcaption>
      <p className="history-instructions tiny" id={instructionsId}>
        {rows.length > 1
          ? "Hover or tap a column, or use arrow keys on the chart."
          : "Hover or tap the column to inspect its interval."}
      </p>
      <p className="history-scale tiny">
        Stack height (RX + TX, 0–{formatRate(scaleTop)}) · Same Mb/s scale · Excludes loopback
      </p>
      <div className="history-card">
        <div className="history-legend" role="group" aria-label="Newest interval">
          {networkSeries.map(({ label, legend }, i) => (
            <span key={label}><HistorySeriesLabel label={legend} index={i} /><strong>{formatRate(i === 0 ? newest.rxMbps : newest.txMbps)}</strong></span>
          ))}
        </div>
        <HistoryChartFrame
          ariaLabel="Network traffic chart"
          svgAriaLabel={`Estimated network traffic from ${stamp(rows[0].sampledAt)} to ${stamp(newest.sampledAt)}, 0 to ${formatRate(scaleTop)} stacked. RX and TX use the same Mb/s scale; missing intervals leave gaps.`}
          instructionsId={instructionsId}
          timestamps={timestamps}
          selectedIndex={index}
          onSelectIndex={select}
          yTicks={yTicks}
          formatYTick={formatAxisRate}
          yAxisWidth={yAxisWidth}
          scaleMax={scaleTop}
          marksKey="network"
          formatTimeTick={t => timeFormat.format(t)}
          tooltipContent={
            <>
              {observationMeta}
              {observationReadings}
            </>
          }
          tooltipLevel={tooltipLevel}
          showCursor={!recorded}
          renderMarks={({ x, baseline, height, top, barWidth }) => (
            <>
              {rows.map(({ sampledAt, timestampMs, rxMbps, txMbps }, rowIndex) => {
                if (rxMbps === null || txMbps === null) return null;
                const center = x(timestampMs);
                const total = rxMbps + txMbps;
                const barClass = timestampMs < staleBefore ? "chart-bar chart-bar--stale" : "chart-bar";
                if (total === 0) {
                  return (
                    <g key={sampledAt}>
                      <line x1={center - barWidth / 2} x2={center + barWidth / 2} y1={baseline} y2={baseline} className="chart-zero" />
                      {rowIndex === index && (
                        <rect
                          x={center - barWidth / 2 - 1.5}
                          y={baseline - 3}
                          width={barWidth + 3}
                          height={6}
                          rx="2"
                          className="chart-selection"
                        />
                      )}
                    </g>
                  );
                }
                const rxHeight = rxMbps > 0 ? Math.max(1, (height * rxMbps) / scaleTop) : 0;
                const txHeight = txMbps > 0 ? Math.max(1, (height * txMbps) / scaleTop) : 0;
                const rxY = Math.max(top, baseline - rxHeight);
                const txY = Math.max(top, rxY - txHeight);
                const actualRxHeight = baseline - rxY;
                const actualTxHeight = rxY - txY;
                const topY = actualTxHeight > 0 ? txY : rxY;
                return (
                  <g key={sampledAt}>
                    {actualRxHeight > 0 && (
                      <rect
                        x={center - barWidth / 2}
                        y={rxY}
                        width={barWidth}
                        height={actualRxHeight}
                        className={barClass}
                        data-series={0}
                      />
                    )}
                    {actualTxHeight > 0 && (
                      <rect
                        x={center - barWidth / 2}
                        y={txY}
                        width={barWidth}
                        height={actualTxHeight}
                        className={barClass}
                        data-series={1}
                      />
                    )}
                    {rowIndex === index && (
                      <rect
                        x={center - barWidth / 2 - 1.5}
                        y={topY - 2}
                        width={barWidth + 3}
                        height={baseline - topY + 4}
                        rx="2"
                        className="chart-selection"
                      />
                    )}
                  </g>
                );
              })}
            </>
          )}
        />
      </div>
      <div className="history-observation">
        <div className="history-observation-head">
          <span className="history-observation-label">{status}</span>
          {observationMeta}
        </div>
        {observationReadings}
      </div>
      <p className="sr-only" role="status">
        {announceSelection && `${stamp(observation.sampledAt)}: ${valueText}. Interval ${index + 1} of ${rows.length}.`}
      </p>
      <p className="tiny history-provenance">
        {measuredIntervals} measured intervals · Estimated aggregate traffic · {Intl.DateTimeFormat().resolvedOptions().timeZone}
        <br />
        <time dateTime={rows[0].sampledAt}>{stamp(rows[0].sampledAt)}</time> –{" "}
        <time dateTime={newest.sampledAt}>{stamp(newest.sampledAt)}</time>
      </p>
    </figure>
  );
}

const hasReading = (value: number | null): value is number => value != null && Number.isFinite(value);

function ResourceHistory({ samples, resource, now, staleAfterSeconds }: { samples: HostMetric[]; resource: HistoryMode; now: number; staleAfterSeconds: number }) {
  const instructionsId = useId();
  const [cursorTime, setCursorTime] = useState<string | null>(null);
  const [announceSelection, setAnnounceSelection] = useState(false);

  const rows = useMemo(() => samples
    .map(sample => ({ sample, timestamp: Date.parse(sample.sampled_at) }))
    .sort((a, b) => a.timestamp - b.timestamp), [samples]);
  const timestamps = useMemo(() => rows.map(row => row.timestamp), [rows]);
  const stacked = resource === "all";
  const series = stacked ? resources : resources.filter(r => r.key === resource);
  const title = stacked ? "Resource history" : `${series[0].label} utilization`;

  if (!rows.length) {
    return <p className="empty">No {stacked ? "resource" : series[0].label} samples received yet. History is unavailable.</p>;
  }

  const first = rows[0];
  const last = rows[rows.length - 1];
  const duration = last.timestamp - first.timestamp;
  const gapCount = computeIntervalStats(timestamps).gapIndices.length;
  const max = stacked ? 300 : 100;
  const yTicks = stacked ? [0, 100, 200, 300] : [0, 50, 100];
  const cursorIndex = rows.findIndex(({ sample }) => sample.sampled_at === cursorTime);
  const index = cursorIndex < 0 ? rows.length - 1 : cursorIndex;
  const observation = rows[index].sample;
  const observationTime = stamp(observation.sampled_at);
  const readings = series.map(({ key, label }) => {
    const reading = observation[key];
    const value = hasReading(reading) ? reading : null;
    return { key, label, value, text: value === null ? "Unavailable" : percent(value) };
  });
  const measured = readings.filter(({ value }) => value !== null).length;
  const partial = stacked && measured > 0 && measured < series.length;
  const staleBefore = now - staleAfterSeconds * 1000;
  const lastStale = last.timestamp < staleBefore;
  const measuredSamples = rows.filter(({ sample }) => series.some(({ key }) => hasReading(sample[key]))).length;
  const time = (s: number) => new Date(s).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const tooltipLevel = readings.reduce((level, { value }) => level + (value ?? 0), 0);

  const observationMeta = (
    <div className="history-observation-meta">
      <time dateTime={observation.sampled_at}>{observationTime}</time>
      {partial && <span>Partial observation</span>}
    </div>
  );

  const observationReadings = (
    <dl className="history-readings">
      {readings.map(({ key, label, value, text }) => (
        <div key={key} data-series={key}>
          <dt>{label}</dt>
          <dd className={value === null ? "measurement--unknown" : undefined}>{text}</dd>
        </div>
      ))}
    </dl>
  );

  return (
    <figure className="resource-history">
      <figcaption>
        <h3>{title}</h3>
        <span>
          {duration ? `${Math.round(duration / 60000)} min` : "Single sample"}
          {" · "}{lastStale ? `Latest sample ${age(last.sample.sampled_at, now)} (historical)` : "Live"}
          {gapCount ? ` · ${gapCount} gap${gapCount === 1 ? "" : "s"} marked` : ""}
        </span>
      </figcaption>
      <p className="history-instructions tiny" id={instructionsId}>
        {rows.length > 1 ? "Hover or tap a bar, or use arrow keys on the chart." : "Hover or tap the bar to inspect its sample."}
      </p>
      {stacked && <p className="history-scale tiny">Stack height (percentage points) · Not overall host utilization</p>}
      <HistoryChartFrame
        ariaLabel={`${title} chart`}
        svgAriaLabel={`${title}, 0 to ${max} ${stacked ? "percentage points" : "percent"}. ${measuredSamples} samples with measurements from ${stamp(first.sample.sampled_at)} to ${stamp(last.sample.sampled_at)}. Each column is one observation; missing intervals remain empty.${gapCount ? ` ${gapCount} collection gap${gapCount === 1 ? "" : "s"} beyond the usual interval are marked with dividers.` : ""}${lastStale ? " The latest sample is older than the freshness window and historical." : " The latest sample is within the freshness window."}`}
        instructionsId={instructionsId}
        timestamps={timestamps}
        selectedIndex={index}
        onSelectIndex={(targetIndex, announce) => {
          setAnnounceSelection(announce);
          setCursorTime(rows[targetIndex].sample.sampled_at);
        }}
        yTicks={yTicks}
        formatYTick={value => `${value}${stacked ? "" : "%"}`}
        yAxisWidth={44}
        scaleMax={max}
        marksKey={resource}
        formatTimeTick={time}
        tooltipContent={
          <>
            {observationMeta}
            {observationReadings}
          </>
        }
        tooltipLevel={tooltipLevel}
        showCursor={measured === 0}
        renderMarks={({ x, y, baseline, height, barWidth }) => (
          <>
            {rows.map(({ sample, timestamp }, rowIndex) => {
              const center = x(timestamp);
              let level = 0;
              let hasZero = false;
              const segments = series.map(({ key }) => {
                const value = sample[key];
                if (!hasReading(value)) return null;
                if (value === 0) {
                  hasZero = true;
                  return null;
                }
                level += value;
                return (
                  <rect
                    key={key}
                    x={center - barWidth / 2}
                    y={y(level)}
                    width={barWidth}
                    height={height * value / max}
                    rx={stacked ? undefined : 1.5}
                    className={timestamp < staleBefore ? "chart-bar chart-bar--stale" : "chart-bar"}
                    data-series={key}
                  />
                );
              });
              return (
                <g key={sample.sampled_at}>
                  {segments}
                  {level === 0 && hasZero && (
                    <line x1={center - barWidth / 2} x2={center + barWidth / 2} y1={baseline} y2={baseline} className="chart-zero" />
                  )}
                  {rowIndex === index && measured > 0 && (
                    <rect
                      x={center - barWidth / 2 - 1.5}
                      y={y(level) - 2}
                      width={barWidth + 3}
                      height={baseline - y(level) + 4}
                      rx="2"
                      className="chart-selection"
                    />
                  )}
                </g>
              );
            })}
          </>
        )}
      />
      <div className="history-observation">
        <div className="history-observation-head">
          <span className="history-observation-label">Selected sample</span>
          {observationMeta}
        </div>
        {observationReadings}
      </div>
      <p className="sr-only" role="status">
        {announceSelection && `${observationTime}${partial ? ", partial observation" : ""}: ${readings.map(({ label, text }) => `${label} ${text}`).join(", ")}. Sample ${index + 1} of ${rows.length}.`}
      </p>
      <p className="tiny history-provenance">
        {measuredSamples} samples with measurements · No aggregation · {Intl.DateTimeFormat().resolvedOptions().timeZone}
        <br />
        <time dateTime={first.sample.sampled_at}>{stamp(first.sample.sampled_at)}</time> –{" "}
        <time dateTime={last.sample.sampled_at}>{stamp(last.sample.sampled_at)}</time>
      </p>
      {!measuredSamples && <p>{stacked ? "Resource" : series[0].label} measurements unavailable for this range.</p>}
    </figure>
  );
}

function NetworkHistory({ samples, maxInterval, current, cached, now }: {
  samples: HostMetric[];
  maxInterval: number;
  current: boolean;
  cached: boolean;
  now: number;
}) {
  const rows = useMemo(() => deriveNetworkRates(samples, maxInterval), [samples, maxInterval]);
  if (!rows.some(row => row.rxMbps !== null)) {
    return <p className="empty">Network rates unavailable — two usable samples are required.</p>;
  }
  const latest = rows[rows.length - 1];
  const latestLabel = latest.rxMbps === null ? "Latest interval unavailable"
    : cached ? "Cached"
      : current && now - latest.timestampMs <= maxInterval * 1000 ? "Latest interval" : "Historical";
  return (
    <NetworkColumns
      rows={rows}
      current={current}
      cached={cached}
      staleAfterSeconds={maxInterval}
      now={now}
      latestLabel={latestLabel}
    />
  );
}

type HostControlsProps = {
  host: HostRow;
  defaults: HostThresholdsPayload["thresholds"];
  onFleetRefresh: () => Promise<void>;
  onHostDeleted: () => void;
};

/**
 * Per-host threshold overrides and agent/host lifecycle controls. Destructive actions
 * always require an inline confirmation first; the rotated agent secret is held in
 * memory only and cleared on dismiss, host switch (remount via key), unmount, or an
 * `opspilot-unauthorized` event.
 */
export function HostControls({ host, defaults, onFleetRefresh, onHostDeleted }: HostControlsProps) {
  const [thresholds, setThresholds] = useState<HostThresholdsPayload | null>(null);
  const [thresholdsError, setThresholdsError] = useState("");
  const [draft, setDraft] = useState({ cpu_percent: "", memory_percent: "", disk_percent: "" });
  const [fieldError, setFieldError] = useState("");
  const [thresholdBusy, setThresholdBusy] = useState(false);
  const [thresholdNotice, setThresholdNotice] = useState("");
  const [confirm, setConfirm] = useState<"rotate" | "revoke" | "delete" | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [lifecycleError, setLifecycleError] = useState("");
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadThresholds = useCallback(async (hostId: string, signal?: AbortSignal) => {
    try {
      const payload = await getHostThresholds(hostId, signal);
      if (signal?.aborted) return;
      setThresholds(payload);
      setThresholdsError("");
      setDraft({
        cpu_percent: payload.thresholds.cpu_percent === null ? "" : String(payload.thresholds.cpu_percent),
        memory_percent: payload.thresholds.memory_percent === null ? "" : String(payload.thresholds.memory_percent),
        disk_percent: payload.thresholds.disk_percent === null ? "" : String(payload.thresholds.disk_percent),
      });
    } catch (cause) {
      if (!signal?.aborted && !(cause instanceof ApiError && cause.status === 401)) {
        setThresholdsError(cause instanceof Error ? cause.message : "Thresholds could not be loaded.");
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setThresholds(null);
    setThresholdsError("");
    setThresholdNotice("");
    setFieldError("");
    setConfirm(null);
    setRotatedSecret(null);
    void loadThresholds(host.id, controller.signal);
    return () => controller.abort();
  }, [host.id, loadThresholds]);

  // The one-time rotated secret must never survive an auth failure.
  useEffect(() => {
    const clear = () => setRotatedSecret(null);
    window.addEventListener("opspilot-unauthorized", clear);
    return () => window.removeEventListener("opspilot-unauthorized", clear);
  }, []);

  async function saveThresholds() {
    const parsed = (Object.keys(draft) as (keyof typeof draft)[]).map(key => ({ key, result: parseThresholdField(draft[key]) }));
    const invalid = parsed.find(entry => "error" in entry.result);
    if (invalid) {
      setFieldError(`${invalid.key === "cpu_percent" ? "CPU" : invalid.key === "memory_percent" ? "Memory" : "Disk"}: ${"error" in invalid.result ? invalid.result.error : ""}`);
      return;
    }
    setFieldError("");
    setThresholdBusy(true);
    setThresholdNotice("");
    try {
      await updateHostThresholds(host.id, {
        cpu_percent: (parsed.find(p => p.key === "cpu_percent")!.result as { value: number | null }).value,
        memory_percent: (parsed.find(p => p.key === "memory_percent")!.result as { value: number | null }).value,
        disk_percent: (parsed.find(p => p.key === "disk_percent")!.result as { value: number | null }).value,
      });
      setThresholdNotice("Per-host threshold overrides saved.");
      await loadThresholds(host.id);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setThresholdsError(cause instanceof Error ? cause.message : "Thresholds could not be saved.");
      }
    } finally {
      setThresholdBusy(false);
    }
  }

  async function resetThresholds() {
    setThresholdBusy(true);
    setThresholdNotice("");
    setThresholdsError("");
    try {
      await resetHostThresholds(host.id);
      setThresholdNotice("Overrides removed; workspace defaults apply again.");
      await loadThresholds(host.id);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setThresholdsError(cause instanceof Error ? cause.message : "Thresholds could not be reset.");
      }
    } finally {
      setThresholdBusy(false);
    }
  }

  async function runLifecycle(action: "rotate" | "revoke" | "delete") {
    setLifecycleBusy(true);
    setLifecycleError("");
    try {
      if (action === "rotate") {
        const result = await rotateAgentCredential(host.id);
        // One-time secret: memory only, never storage/URL; cleared on dismiss/host change/unmount/unauthorized.
        setRotatedSecret(result.agentSecret);
        setCopied(false);
      } else if (action === "revoke") {
        await revokeAgent(host.id);
        await onFleetRefresh();
      } else {
        await deleteHost(host.id);
        onHostDeleted();
        return;
      }
      setConfirm(null);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setLifecycleError(cause instanceof Error ? cause.message : "The lifecycle action failed.");
      }
    } finally {
      setLifecycleBusy(false);
    }
  }

  async function copySecret() {
    if (!rotatedSecret) return;
    try {
      await navigator.clipboard?.writeText(rotatedSecret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const overridden = thresholds?.overridden ?? false;
  const conditions = thresholds?.conditions ?? [];

  return (
    <section className="inspector-lifecycle" aria-labelledby="host-controls-title">
      <h3 id="host-controls-title">Host controls &amp; thresholds</h3>

      <div className="threshold-editor">
        <div className="threshold-editor-head">
          <h4>Alert thresholds</h4>
          <Badge tone={overridden ? "warning" : "neutral"}>{overridden ? "Per-host override active" : "Workspace defaults"}</Badge>
        </div>
        <p className="tiny muted">
          Effective limits in percent (empty = disabled). Workspace defaults: CPU {percent(defaults.cpu_percent ?? null)} · Memory {percent(defaults.memory_percent ?? null)} · Disk {percent(defaults.disk_percent ?? null)}.
        </p>
        {conditions.length > 0 && (
          <p className="threshold-conditions" aria-label="Persisted alert condition states">
            {conditions.map(condition => (
              <Badge key={condition.metric} tone={conditionTone[condition.state] ?? "neutral"}>
                {condition.metric}: {condition.state}{condition.consecutive > 0 ? ` ×${condition.consecutive}` : ""}
              </Badge>
            ))}
          </p>
        )}
        {thresholdsError && <Notice tone="warning" role="alert">{thresholdsError}</Notice>}
        {thresholdNotice && <Notice tone="success" role="status">{thresholdNotice}</Notice>}
        {fieldError && <Notice tone="danger" role="alert">{fieldError}</Notice>}
        {!thresholds && !thresholdsError ? <AsciiLoading label="Loading thresholds…" lines={2} widths={["90%", "70%"]} />
          : (
            <div className="threshold-fields">
              {(["cpu_percent", "memory_percent", "disk_percent"] as const).map(key => (
                <Field key={key} id={`threshold-${key}`} label={`${key === "cpu_percent" ? "CPU" : key === "memory_percent" ? "Memory" : "Disk"} limit (%)`} hint={key === "cpu_percent" ? `Default ${percent(defaults.cpu_percent ?? null)}` : key === "memory_percent" ? `Default ${percent(defaults.memory_percent ?? null)}` : `Default ${percent(defaults.disk_percent ?? null)}`}>
                  <Input id={`threshold-${key}`} type="text" inputMode="decimal" value={draft[key]} disabled={thresholdBusy} placeholder="Disabled"
                    aria-label={`${key === "cpu_percent" ? "CPU" : key === "memory_percent" ? "Memory" : "Disk"} threshold percent, empty to disable`}
                    onChange={e => setDraft(current => ({ ...current, [key]: e.target.value }))} />
                </Field>
              ))}
              <div className="threshold-actions">
                <Button size="sm" variant="primary" loading={thresholdBusy} disabled={!thresholds} onClick={() => void saveThresholds()}>Save overrides</Button>
                <Button size="sm" variant="secondary" loading={thresholdBusy} disabled={!thresholds || !overridden} onClick={() => void resetThresholds()}>Reset to defaults</Button>
              </div>
            </div>
          )}
      </div>

      <div className="host-lifecycle-controls">
        <h4>Agent &amp; host lifecycle</h4>
        {lifecycleError && <Notice tone="danger" role="alert">{lifecycleError}</Notice>}
        <p className="tiny muted">These actions are audited server-side and take effect immediately.</p>
        <div className="lifecycle-actions">
          {confirm === "rotate" ? (
            <div className="lifecycle-confirm">
              <span id="rotate-confirm">Rotate the agent credential? The old secret stops working immediately.</span>
              <Button size="sm" variant="danger" loading={lifecycleBusy} aria-describedby="rotate-confirm" onClick={() => void runLifecycle("rotate")}>Confirm rotate</Button>
              <Button size="sm" variant="secondary" disabled={lifecycleBusy} onClick={() => setConfirm(null)}>Cancel</Button>
            </div>
          ) : (
            <Button size="sm" variant="secondary" disabled={lifecycleBusy || !!host.revoked_at} onClick={() => { setConfirm("rotate"); setLifecycleError(""); }}>Rotate credential</Button>
          )}
          {confirm === "revoke" ? (
            <div className="lifecycle-confirm">
              <span id="revoke-confirm">Revoke this agent? It can no longer connect until re-enrolled.</span>
              <Button size="sm" variant="danger" loading={lifecycleBusy} aria-describedby="revoke-confirm" onClick={() => void runLifecycle("revoke")}>Confirm revoke</Button>
              <Button size="sm" variant="secondary" disabled={lifecycleBusy} onClick={() => setConfirm(null)}>Cancel</Button>
            </div>
          ) : (
            <Button size="sm" variant="danger" disabled={lifecycleBusy || !!host.revoked_at} onClick={() => { setConfirm("revoke"); setLifecycleError(""); }}>Revoke agent</Button>
          )}
          {confirm === "delete" ? (
            <div className="lifecycle-confirm">
              <span id="delete-confirm">Delete this host permanently? Its agent, metrics, incidents and evidence are removed.</span>
              <Button size="sm" variant="danger" loading={lifecycleBusy} aria-describedby="delete-confirm" onClick={() => void runLifecycle("delete")}>Confirm delete</Button>
              <Button size="sm" variant="secondary" disabled={lifecycleBusy} onClick={() => setConfirm(null)}>Cancel</Button>
            </div>
          ) : (
            <Button size="sm" variant="danger" disabled={lifecycleBusy} onClick={() => { setConfirm("delete"); setLifecycleError(""); }}>Delete host</Button>
          )}
        </div>
        {rotatedSecret && (
          <div className="rotated-secret" role="alert">
            <p><strong>New agent credential — shown once.</strong> Copy it now; it cannot be retrieved again and is never stored by this page.</p>
            <code className="rotated-secret-value" aria-label="One-time agent secret">{rotatedSecret}</code>
            <div className="lifecycle-actions">
              <Button size="sm" variant="secondary" onClick={() => void copySecret()}>{copied ? "Copied" : "Copy"}</Button>
              <Button size="sm" variant="ghost" onClick={() => setRotatedSecret(null)}>Dismiss</Button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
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
}: Props) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [selected, setSelected] = useState<string | null | undefined>(undefined);
  const [selectionNotice, setSelectionNotice] = useState("");
  const [appliedInspection, setAppliedInspection] = useState<Props["inspectHost"]>(null);
  const [history, setHistory] = useState<{ id: string; samples: HostMetric[] } | null>(null);
  const [historyRequest, setHistoryRequest] = useState<{ id: string; pending: boolean; error: string | null } | null>(null);
  const [historyMode, setHistoryMode] = useState<"resource" | "network">("resource");
  const [resource, setResource] = useState<HistoryMode>("all");
  const [now, setNow] = useState(Date.now());
  const inspectorHeading = useRef<HTMLHeadingElement>(null);
  // Local fleet override so lifecycle actions (delete/revoke) refresh immediately;
  // cleared whenever the parent's polled fleet prop changes.
  const [fleetOverride, setFleetOverride] = useState<HostList | null>(null);
  useEffect(() => { setFleetOverride(null); }, [fleetProp]);
  const fleet = fleetOverride ?? fleetProp;

  const hosts = (fleet?.hosts ?? []) as HostRow[];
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

  async function refreshFleetLocal() {
    const next = await api("/hosts", "GET") as HostList;
    setFleetOverride(next);
  }

  function handleHostDeleted() {
    setSelected(null);
    setSelectionNotice("Host deleted and removed from the fleet.");
    void refreshFleetLocal().catch(() => { /* the next fleet poll refreshes anyway */ });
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
                      historyMode === "resource" ? (
                        <ResourceHistory key={host.id} samples={history.samples} resource={resource} now={now} staleAfterSeconds={fleet?.stale_after_seconds ?? 60} />
                      ) : (
                        <NetworkHistory
                          key={host.id}
                          samples={history.samples}
                          maxInterval={fleet?.stale_after_seconds ?? 60}
                          current={!failure && !stale(host) && !activeHistoryError}
                          cached={!!failure || !!activeHistoryError}
                          now={now}
                        />
                      )
                    ) : !activeHistoryError || historyPending ? (
                      <AsciiLoading label="Loading resource history…" variant="dither" lines={4} widths={["100%", "90%", "100%", "84%"]} />
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="inspector-context">
                <HostSystemd key={host.id} hostId={host.id} refreshKey={refreshKey} />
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
                  onFleetRefresh={refreshFleetLocal}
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
