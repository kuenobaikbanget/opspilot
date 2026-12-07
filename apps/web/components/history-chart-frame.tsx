"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

const CHART_PAD_X = 14;
const CHART_TOP = 12;
const CHART_PLOT_HEIGHT = 172;
const CHART_SVG_HEIGHT = 212;
const CHART_MIN_SLOT_PX = 11;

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

export function computeIntervalStats(timestamps: readonly number[]) {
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

export function computeTimelineLayout(timestamps: readonly number[], plotViewportWidth: number): TimelineLayout {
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

export type HistoryChartFrameProps = {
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

export function HistoryChartFrame({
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
