"use client";

import { useId, useMemo, useState } from "react";
import type { HostMetric } from "@opspilot/contracts";
import { percent, resources, type Resource } from "../lib/host-pressure";
import { deriveNetworkRates } from "../lib/host-network";
import { computeIntervalStats, HistoryChartFrame } from "./history-chart-frame";

type HistoryMode = "resource" | "network";

type HistorySeries = {
  key: string;
  label: string;
  legend: string;
};

type HistoryPoint = {
  id: string;
  timestampMs: number;
  sampledAt: string;
  values: (number | null)[];
  intervalSeconds: number | null;
};

type HistoryFeed = {
  mode: HistoryMode;
  title: string;
  series: HistorySeries[];
  points: HistoryPoint[];
  emptyMessage: string | null;
  stacked: boolean;
  scaleMax: number;
  yTicks: number[];
  formatYTick: (value: number) => string;
  formatValue: (value: number | null) => string;
  yAxisWidth: number;
  marksKey: string;
  scaleNote: string | null;
};

const stamp = (value: string | null) => (value ? new Date(value).toLocaleString() : "Not observed");

const age = (value: string | null, now: number) => {
  if (!value) return "Not observed";
  const seconds = Math.max(0, Math.floor((now - Date.parse(value)) / 1000));
  return seconds < 60
    ? `${seconds}s ago`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m ago`
      : seconds < 86400
        ? `${Math.floor(seconds / 3600)}h ago`
        : `${Math.floor(seconds / 86400)}d ago`;
};

const hasReading = (value: number | null): value is number => value != null && Number.isFinite(value);

function formatRate(value: number | null) {
  if (value === null) return "Unavailable";
  return `${value > 0 && value < 0.001 ? "<0.001" : Number(value.toFixed(3))} Mb/s`;
}

function formatAxisRate(value: number) {
  if (value === 0) return "0";
  if (value < 0.0001) return value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return String(Number(value.toPrecision(3)));
}

function niceScaleTop(maxValue: number) {
  if (!Number.isFinite(maxValue) || maxValue <= 0) return 1;
  const exponent = Math.floor(Math.log10(maxValue));
  const base = 10 ** exponent;
  const fraction = maxValue / base;
  const step = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(candidate => candidate >= fraction - 1e-9) ?? 10;
  return step * base;
}

function HistorySeriesLabel({ label, index }: { label: string; index: number }) {
  return <span className="history-series-label"><span data-series={index} aria-hidden="true" />{label}</span>;
}

function resourceFeed(samples: HostMetric[], resource: Resource | "all"): HistoryFeed {
  const stacked = resource === "all";
  const series = (stacked ? resources : resources.filter(item => item.key === resource)).map(item => ({
    key: item.key,
    label: item.label,
    legend: item.label,
  }));
  const points = samples
    .map(sample => ({ sample, timestamp: Date.parse(sample.sampled_at) }))
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(({ sample, timestamp }) => ({
      id: sample.sampled_at,
      timestampMs: timestamp,
      sampledAt: sample.sampled_at,
      values: series.map(({ key }) => {
        const reading = sample[key as Resource];
        return hasReading(reading) ? reading : null;
      }),
      intervalSeconds: null,
    }));
  const title = stacked ? "Resource history" : `${series[0].label} utilization`;
  return {
    mode: "resource",
    title,
    series,
    points,
    emptyMessage: points.length ? null : `No ${stacked ? "resource" : series[0].label} samples received yet. History is unavailable.`,
    stacked,
    scaleMax: stacked ? 300 : 100,
    yTicks: stacked ? [0, 100, 200, 300] : [0, 50, 100],
    formatYTick: value => `${value}${stacked ? "" : "%"}`,
    formatValue: value => value === null ? "Unavailable" : percent(value),
    yAxisWidth: 44,
    marksKey: resource,
    scaleNote: stacked ? "Stack height (percentage points) · Not overall host utilization" : null,
  };
}

function networkFeed(samples: HostMetric[], maxInterval: number): HistoryFeed {
  const series = [
    { key: "0", label: "RX (download)", legend: "RX" },
    { key: "1", label: "TX (upload)", legend: "TX" },
  ];
  const points = deriveNetworkRates(samples, maxInterval).map(point => ({
    id: String(point.timestampMs),
    timestampMs: point.timestampMs,
    sampledAt: point.sampledAt,
    values: [point.rxMbps, point.txMbps],
    intervalSeconds: point.intervalSeconds,
  }));
  let best = 0;
  for (const point of points) {
    const [rx, tx] = point.values;
    if (rx !== null && tx !== null) best = Math.max(best, rx + tx);
  }
  const scaleMax = niceScaleTop(best);
  const yTicks = [0, scaleMax / 2, scaleMax];
  const yAxisWidth = Math.max(44, Math.max(...yTicks.map(value => formatAxisRate(value).length)) * 7 + 14);
  const measured = points.some(point => point.values[0] !== null);
  return {
    mode: "network",
    title: "Network traffic",
    series,
    points,
    emptyMessage: measured ? null : "Network rates unavailable — two usable samples are required.",
    stacked: true,
    scaleMax,
    yTicks,
    formatYTick: formatAxisRate,
    formatValue: formatRate,
    yAxisWidth,
    marksKey: "network",
    scaleNote: `Stack height (RX + TX, 0–${formatRate(scaleMax)}) · Same Mb/s scale · Excludes loopback`,
  };
}

export type SeriesHistoryProps = {
  mode: HistoryMode;
  samples: HostMetric[];
  resource: Resource | "all";
  now: number;
  staleAfterSeconds: number;
  current: boolean;
  cached: boolean;
};

/** One cursor, one reading, one stale classification. Resource and network are series data. */
export function SeriesHistory({ mode, samples, resource, now, staleAfterSeconds, current, cached }: SeriesHistoryProps) {
  const instructionsId = useId();
  const [cursor, setCursor] = useState<string | null>(null);
  const [announceSelection, setAnnounceSelection] = useState(false);
  const feed = useMemo(
    () => (mode === "resource" ? resourceFeed(samples, resource) : networkFeed(samples, staleAfterSeconds)),
    [mode, samples, resource, staleAfterSeconds],
  );
  const showSeconds = mode === "network" && feed.points.length > 1
    && feed.points[feed.points.length - 1].timestampMs - feed.points[0].timestampMs < 180_000;
  const networkTimeFormat = useMemo(() => new Intl.DateTimeFormat(undefined, {
    hour: "2-digit", minute: "2-digit", ...(showSeconds ? { second: "2-digit" } : {}),
  }), [showSeconds]);

  if (feed.emptyMessage) return <p className="empty">{feed.emptyMessage}</p>;

  const { series, points, stacked, scaleMax } = feed;
  const latest = points.length - 1;
  const cursorIndex = cursor === null ? -1 : points.findIndex(point => point.id === cursor);
  const index = cursorIndex < 0 ? latest : cursorIndex;
  const observation = points[index];
  const newest = points[latest];
  const timestamps = points.map(point => point.timestampMs);
  const stale = (timestampMs: number) => now - timestampMs > staleAfterSeconds * 1000;
  const readings = series.map((item, seriesIndex) => {
    const value = observation.values[seriesIndex] ?? null;
    return { ...item, seriesIndex, value, text: feed.formatValue(value) };
  });
  const measured = readings.filter(reading => reading.value !== null).length;
  const recorded = mode === "network" ? observation.values[0] !== null && observation.values[1] !== null : measured > 0;
  const partial = mode === "resource" && stacked && measured > 0 && measured < series.length;
  const gapCount = computeIntervalStats(timestamps).gapIndices.length;
  const span = Math.max(0, newest.timestampMs - points[0].timestampMs);
  const durationLabel = !span
    ? "Single sample"
    : mode === "network"
      ? (span < 60_000 ? `${Math.max(1, Math.round(span / 1000))} s` : `${Math.round(span / 60000)} min`)
      : `${Math.round(span / 60000)} min`;
  const captionStatus = mode === "network"
    ? (cached ? "Cached" : current && !stale(newest.timestampMs) ? "Live" : "Historical")
    : (stale(newest.timestampMs) ? `Latest sample ${age(newest.sampledAt, now)} (historical)` : "Live");
  const networkLatestLabel = newest.values[0] === null
    ? "Latest interval unavailable"
    : cached
      ? "Cached"
      : current && !stale(newest.timestampMs)
        ? "Latest interval"
        : "Historical";
  const observationLabel = mode === "network"
    ? (index === latest ? networkLatestLabel : recorded ? "Historical" : "Unavailable")
    : "Selected sample";
  const measuredCount = mode === "network"
    ? points.filter(point => point.values[0] !== null).length
    : points.filter(point => series.some((_, seriesIndex) => point.values[seriesIndex] !== null)).length;
  const tooltipLevel = mode === "network"
    ? (recorded ? (observation.values[0] ?? 0) + (observation.values[1] ?? 0) : 0)
    : readings.reduce((level, reading) => level + (reading.value ?? 0), 0);
  const formatTimeTick = mode === "network"
    ? (timestamp: number) => networkTimeFormat.format(timestamp)
    : (timestamp: number) => new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const noun = mode === "network" ? "column" : "bar";
  const unit = mode === "network" ? "Interval" : "Sample";

  function select(targetIndex: number, announce: boolean) {
    setAnnounceSelection(announce);
    if (mode === "network" && targetIndex === latest) setCursor(null);
    else setCursor(points[targetIndex].id);
  }

  const observationMeta = (
    <div className="history-observation-meta">
      <time dateTime={observation.sampledAt}>{stamp(observation.sampledAt)}</time>
      {mode === "network" && recorded && observation.intervalSeconds != null && <span>{observation.intervalSeconds} s receipt interval</span>}
      {partial && <span>Partial observation</span>}
    </div>
  );
  const observationReadings = (
    <dl className={mode === "network" ? "history-readings network-readings" : "history-readings"}>
      {readings.map(reading => (
        <div key={reading.key} data-series={mode === "network" ? reading.seriesIndex : reading.key}>
          <dt>{mode === "network" ? `${reading.label}:` : reading.label}</dt>
          {mode === "network" ? " " : null}
          <dd className={reading.value === null ? "measurement--unknown" : undefined}>{reading.text}</dd>
        </div>
      ))}
    </dl>
  );
  const valueText = mode === "network"
    ? (recorded
      ? `${observation.intervalSeconds} seconds, RX (download) ${formatRate(observation.values[0])}, TX (upload) ${formatRate(observation.values[1])}`
      : "Unavailable")
    : readings.map(reading => `${reading.label} ${reading.text}`).join(", ");
  const announcement = mode === "network"
    ? `${stamp(observation.sampledAt)}: ${valueText}. ${unit} ${index + 1} of ${points.length}.`
    : `${stamp(observation.sampledAt)}${partial ? ", partial observation" : ""}: ${valueText}. ${unit} ${index + 1} of ${points.length}.`;
  const svgAriaLabel = mode === "network"
    ? `Estimated network traffic from ${stamp(points[0].sampledAt)} to ${stamp(newest.sampledAt)}, 0 to ${formatRate(scaleMax)} stacked. RX and TX use the same Mb/s scale; missing intervals leave gaps.`
    : `${feed.title}, 0 to ${scaleMax} ${stacked ? "percentage points" : "percent"}. ${measuredCount} samples with measurements from ${stamp(points[0].sampledAt)} to ${stamp(newest.sampledAt)}. Each column is one observation; missing intervals remain empty.${gapCount ? ` ${gapCount} collection gap${gapCount === 1 ? "" : "s"} beyond the usual interval are marked with dividers.` : ""}${stale(newest.timestampMs) ? " The latest sample is older than the freshness window and historical." : " The latest sample is within the freshness window."}`;
  const chart = (
    <HistoryChartFrame
      ariaLabel={mode === "network" ? "Network traffic chart" : `${feed.title} chart`}
      svgAriaLabel={svgAriaLabel}
      instructionsId={instructionsId}
      timestamps={timestamps}
      selectedIndex={index}
      onSelectIndex={select}
      yTicks={feed.yTicks}
      formatYTick={feed.formatYTick}
      yAxisWidth={feed.yAxisWidth}
      scaleMax={scaleMax}
      marksKey={feed.marksKey}
      formatTimeTick={formatTimeTick}
      tooltipContent={<>{observationMeta}{observationReadings}</>}
      tooltipLevel={tooltipLevel}
      showCursor={mode === "network" ? !recorded : measured === 0}
      renderMarks={({ x, y, baseline, height, top, barWidth }) => (
        mode === "network" ? points.map((point, rowIndex) => {
          const [rx, tx] = point.values;
          if (rx === null || tx === null) return null;
          const center = x(point.timestampMs);
          const total = rx + tx;
          const barClass = stale(point.timestampMs) ? "chart-bar chart-bar--stale" : "chart-bar";
          if (total === 0) {
            return (
              <g key={point.sampledAt}>
                <line x1={center - barWidth / 2} x2={center + barWidth / 2} y1={baseline} y2={baseline} className="chart-zero" />
                {rowIndex === index && (
                  <rect x={center - barWidth / 2 - 1.5} y={baseline - 3} width={barWidth + 3} height={6} rx="2" className="chart-selection" />
                )}
              </g>
            );
          }
          const rxHeight = rx > 0 ? Math.max(1, (height * rx) / scaleMax) : 0;
          const txHeight = tx > 0 ? Math.max(1, (height * tx) / scaleMax) : 0;
          const rxY = Math.max(top, baseline - rxHeight);
          const txY = Math.max(top, rxY - txHeight);
          const actualRxHeight = baseline - rxY;
          const actualTxHeight = rxY - txY;
          const topY = actualTxHeight > 0 ? txY : rxY;
          return (
            <g key={point.sampledAt}>
              {actualRxHeight > 0 && <rect x={center - barWidth / 2} y={rxY} width={barWidth} height={actualRxHeight} className={barClass} data-series={0} />}
              {actualTxHeight > 0 && <rect x={center - barWidth / 2} y={txY} width={barWidth} height={actualTxHeight} className={barClass} data-series={1} />}
              {rowIndex === index && (
                <rect x={center - barWidth / 2 - 1.5} y={topY - 2} width={barWidth + 3} height={baseline - topY + 4} rx="2" className="chart-selection" />
              )}
            </g>
          );
        }) : points.map((point, rowIndex) => {
          const center = x(point.timestampMs);
          let level = 0;
          let hasZero = false;
          const segments = series.map((item, seriesIndex) => {
            const value = point.values[seriesIndex];
            if (!hasReading(value)) return null;
            if (value === 0) {
              hasZero = true;
              return null;
            }
            level += value;
            return (
              <rect
                key={item.key}
                x={center - barWidth / 2}
                y={y(level)}
                width={barWidth}
                height={height * value / scaleMax}
                rx={stacked ? undefined : 1.5}
                className={stale(point.timestampMs) ? "chart-bar chart-bar--stale" : "chart-bar"}
                data-series={item.key}
              />
            );
          });
          return (
            <g key={point.id}>
              {segments}
              {level === 0 && hasZero && <line x1={center - barWidth / 2} x2={center + barWidth / 2} y1={baseline} y2={baseline} className="chart-zero" />}
              {rowIndex === index && measured > 0 && (
                <rect x={center - barWidth / 2 - 1.5} y={y(level) - 2} width={barWidth + 3} height={baseline - y(level) + 4} rx="2" className="chart-selection" />
              )}
            </g>
          );
        })
      )}
    />
  );

  return (
    <figure className={mode === "network" ? "resource-history network-history" : "resource-history"}>
      <figcaption>
        <h3>{feed.title}</h3>
        <span>
          {durationLabel}
          {" · "}{captionStatus}
          {gapCount ? ` · ${gapCount} gap${gapCount === 1 ? "" : "s"} marked` : ""}
        </span>
      </figcaption>
      <p className="history-instructions tiny" id={instructionsId}>
        {points.length > 1 ? `Hover or tap a ${noun}, or use arrow keys on the chart.` : `Hover or tap the ${noun} to inspect its ${mode === "network" ? "interval" : "sample"}.`}
      </p>
      {feed.scaleNote && <p className="history-scale tiny">{feed.scaleNote}</p>}
      {mode === "network" ? (
        <div className="history-card">
          <div className="history-legend" role="group" aria-label="Newest interval">
            {series.map((item, seriesIndex) => (
              <span key={item.key}>
                <HistorySeriesLabel label={item.legend} index={seriesIndex} />
                <strong>{formatRate(newest.values[seriesIndex])}</strong>
              </span>
            ))}
          </div>
          {chart}
        </div>
      ) : chart}
      <div className="history-observation">
        <div className="history-observation-head">
          <span className="history-observation-label">{observationLabel}</span>
          {observationMeta}
        </div>
        {observationReadings}
      </div>
      <p className="sr-only" role="status">{announceSelection && announcement}</p>
      <p className="tiny history-provenance">
        {mode === "network"
          ? `${measuredCount} measured intervals · Estimated aggregate traffic · ${Intl.DateTimeFormat().resolvedOptions().timeZone}`
          : `${measuredCount} samples with measurements · No aggregation · ${Intl.DateTimeFormat().resolvedOptions().timeZone}`}
        <br />
        <time dateTime={points[0].sampledAt}>{stamp(points[0].sampledAt)}</time> –{" "}
        <time dateTime={newest.sampledAt}>{stamp(newest.sampledAt)}</time>
      </p>
      {mode === "resource" && !measuredCount && <p>{stacked ? "Resource" : series[0].label} measurements unavailable for this range.</p>}
    </figure>
  );
}
