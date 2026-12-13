"use client";

import {
  createElement,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AsciiReveal,
  AsciiSkeleton,
  type AsciiRevealHandle,
  type AsciiRevealProps,
  type AsciiSkeletonProps,
} from "ascii-reveal";

// The library uses one frame clock. Keep every skeleton variant on the same period.
const skeletonTiming = { "--ars-speed": "1.8s" } as React.CSSProperties;

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const canvasSupportCache = new WeakMap<Document, boolean>();

function emptySubscribe() {
  return () => {};
}

function useIsClient(): boolean {
  return useSyncExternalStore(emptySubscribe, () => true, () => false);
}

function subscribeReducedMotion(onStoreChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mql = window.matchMedia(REDUCED_MOTION_QUERY);
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", onStoreChange);
    return () => mql.removeEventListener("change", onStoreChange);
  }
  if (typeof mql.addListener === "function") {
    mql.addListener(onStoreChange);
    return () => mql.removeListener(onStoreChange);
  }
  return () => {};
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia(REDUCED_MOTION_QUERY).matches;
  } catch {
    return false;
  }
}

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, getReducedMotionSnapshot, () => false);
}

export function supportsAsciiCanvas(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  const cached = canvasSupportCache.get(document);
  if (cached !== undefined) return cached;

  let supported = false;
  try {
    if (typeof window.requestAnimationFrame === "function") {
      const canvas = document.createElement("canvas");
      const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
      supported = Boolean(
        ctx &&
          typeof ctx.measureText === "function" &&
          typeof ctx.fillText === "function" &&
          typeof ctx.clearRect === "function",
      );
    }
  } catch {
    supported = false;
  }

  canvasSupportCache.set(document, supported);
  return supported;
}

export function useCanAnimateAscii(): boolean {
  const isClient = useIsClient();
  const reducedMotion = usePrefersReducedMotion();
  return isClient && !reducedMotion && supportsAsciiCanvas();
}

export type AsciiCardRevealProps = AsciiRevealProps;

export const AsciiCardReveal = forwardRef<AsciiRevealHandle, AsciiCardRevealProps>(
  function AsciiCardReveal(
    {
      as = "div",
      preset = "decode",
      speed = 0.5,
      duration = "fast",
      origin,
      selector,
      revealOnMount = true,
      revealOnHydrate = false,
      loading,
      shimmer = false,
      mascot,
      lazy = false,
      fallback = true,
      onRevealComplete,
      className,
      children,
      ...domProps
    },
    forwardedRef,
  ) {
    const isClient = useIsClient();
    const hydratedFromPlainRef = useRef(!isClient);
    const canAnimate = useCanAnimateAscii();
    const effectiveRevealOnMount = revealOnMount && (!hydratedFromPlainRef.current || revealOnHydrate);
    const revealRef = useRef<AsciiRevealHandle | null>(null);
    const fallbackRef = useRef<HTMLElement | null>(null);
    const onRevealCompleteRef = useRef(onRevealComplete);
    onRevealCompleteRef.current = onRevealComplete;
    // Manage lazy + loading in one layout effect so AsciiReveal never runs an unguarded
    // loading-transition reveal or paints offscreen content before hide({ instant: true }).
    const manageLazyLifecycle = canAnimate && lazy && effectiveRevealOnMount;
    const [lazyPending, setLazyPending] = useState(manageLazyLifecycle);

    useIsomorphicLayoutEffect(() => {
      if (!manageLazyLifecycle) {
        setLazyPending(false);
        return;
      }
      const handle = revealRef.current;
      const el = handle?.element;
      if (!handle || !el) return;

      // Clear visibility:hidden synchronously before ascii-reveal collect() inspects getComputedStyle().
      el.removeAttribute("data-lazy-pending");
      setLazyPending(false);

      if (loading) {
        void handle.hide({ instant: true });
        return;
      }

      const rect = el.getBoundingClientRect();
      const inViewport = rect.top < window.innerHeight * 1.02 && rect.bottom > 0;
      if (typeof IntersectionObserver !== "function" || inViewport) {
        void handle.reveal().then(() => onRevealCompleteRef.current?.());
        return;
      }

      void handle.hide({ instant: true });
      const observer = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          observer.disconnect();
          void handle.reveal().then(() => onRevealCompleteRef.current?.());
        },
        { rootMargin: "0px 0px 4% 0px", threshold: 0.01 },
      );
      observer.observe(el);
      return () => observer.disconnect();
    }, [manageLazyLifecycle, loading]);

    useImperativeHandle(
      forwardedRef,
      () => ({
        reveal: (options) => (canAnimate ? revealRef.current?.reveal(options) ?? Promise.resolve() : Promise.resolve()),
        hide: (options) => (canAnimate ? revealRef.current?.hide(options) ?? Promise.resolve() : Promise.resolve()),
        get element() {
          return canAnimate ? revealRef.current?.element ?? null : fallbackRef.current;
        },
      }),
      [canAnimate],
    );

    const classes = className ? `overview-ascii-reveal ${className}` : "overview-ascii-reveal";

    if (!canAnimate) {
      return createElement(
        as,
        {
          ...domProps,
          ref: fallbackRef,
          className: classes,
          "aria-busy": loading ? true : domProps["aria-busy"],
        },
        children,
      );
    }

    return (
      <AsciiReveal
        ref={revealRef}
        as={as}
        preset={preset}
        speed={speed}
        duration={duration}
        origin={origin}
        selector={selector}
        revealOnMount={manageLazyLifecycle ? false : effectiveRevealOnMount}
        revealOnHydrate={revealOnHydrate}
        loading={manageLazyLifecycle ? undefined : loading}
        shimmer={shimmer}
        mascot={mascot}
        lazy={manageLazyLifecycle ? false : lazy}
        fallback={fallback}
        onRevealComplete={onRevealComplete}
        className={classes}
        data-lazy-pending={lazyPending ? "" : undefined}
        aria-busy={loading ? true : domProps["aria-busy"]}
        {...domProps}
      >
        {children}
      </AsciiReveal>
    );
  },
);

export type AsciiCardSkeletonProps = AsciiSkeletonProps;

export function AsciiCardSkeleton({
  variant = "scan",
  animate = true,
  style,
  ...rest
}: AsciiCardSkeletonProps) {
  const canAnimate = useCanAnimateAscii();
  return <AsciiSkeleton {...rest} variant={variant} style={{ ...style, ...skeletonTiming }} animate={animate && canAnimate} />;
}

export function AsciiLoading({
  label,
  as = "div",
  className,
  id,
  lines = 2,
  widths = ["88%", "62%"],
  seed,
  variant,
}: Pick<AsciiCardSkeletonProps, "lines" | "widths" | "seed" | "variant"> & {
  label: string;
  as?: "div" | "span";
  className?: string;
  id?: string;
}) {
  const Element = as;
  return (
    <Element id={id} className={className} role="status">
      <span className="sr-only" data-ascii="skip">{label}</span>
      <AsciiCardSkeleton as="span" lines={lines} widths={widths} seed={seed} variant={variant} />
    </Element>
  );
}

// Every Overview card reveals as one full-card dither wave. useCanAnimateAscii() inside
// AsciiCardReveal still falls back to plain rendering under reduced motion or without Canvas 2D.
export const OVERVIEW_CARD_REVEAL = { preset: "dither", duration: "cinematic", speed: 1 } as const;

// Non-card headers, labels, and inline async blocks use the fast dither wave so LCP stays
// snappy and simultaneous reveal bursts avoid saturating the main thread.
export const OVERVIEW_FAST_REVEAL = { preset: "dither", duration: "fast", speed: 1 } as const;

const PRESSURE_RAMP = " ░▒▓█";

function hashCell(a: number, b: number, c = 1): number {
  let h = Math.imul(a | 0, 668265261) ^ Math.imul((b | 0) + 2654435769 | 0, 2246822507) ^ Math.imul((c | 0) + 1663821227 | 0, 3266489909);
  h ^= h >>> 15;
  h = Math.imul(h, 739982445);
  h ^= h >>> 12;
  return (h >>> 0) / 4294967296;
}

/** Determines whether an observed ASCII surface reveal transition should wait, start the bar wave, or settle immediately. */
export function resolvePressureRevealTransition(
  sawRevealSurface: boolean,
  hasRevealAttr: boolean,
  arOpacityRaw: string,
): "wait" | "play" | "settle" {
  if (!hasRevealAttr) {
    return sawRevealSurface ? "settle" : "play";
  }
  const arOpacity = parseFloat(arOpacityRaw);
  return Number.isFinite(arOpacity) && arOpacity > 0.05 ? "play" : "wait";
}

/**
 * Synchronizes the pressure track's stepped CSS fill and a crisp `░▒▓█` dither
 * decode wave with the enclosing `[data-ascii="surface"]` reveal wave.
 */
export function AsciiPressureTrack({ value, limit }: { value: number; limit: number }) {
  const canAnimate = useCanAnimateAscii();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const readingRef = useRef({ value, limit });
  readingRef.current = { value, limit };

  useIsomorphicLayoutEffect(() => {
    if (!canAnimate) return;
    const canvas = canvasRef.current;
    const track = canvas?.parentElement;
    if (!canvas || !track) return;

    track.setAttribute("data-pressure-anim", "pending");

    return () => {
      track.removeAttribute("data-pressure-anim");
    };
  }, [canAnimate]);

  useEffect(() => {
    if (!canAnimate) return;
    const canvas = canvasRef.current;
    const track = canvas?.parentElement;
    if (!canvas || !track) return;

    let raf = 0;
    let observer: MutationObserver | null = null;
    let started = false;

    const startWave = () => {
      if (started) return;
      started = true;
      observer?.disconnect();
      observer = null;
      track.setAttribute("data-pressure-anim", "play");

      const rect = track.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(rect.width * dpr));
      canvas.height = Math.max(1, Math.round(rect.height * dpr));

      const style = getComputedStyle(track);
      const fontFamily = style.getPropertyValue("--ascii-font").trim() || "ui-monospace, monospace";
      const flashColor = style.getPropertyValue("--ascii-flash").trim() || "#ffffff";
      const glyphColor = style.getPropertyValue("--ascii-glyph").trim() || "#a6a6a6";
      const fillColor = style.getPropertyValue("--color-border-strong").trim() || "#737373";
      const inkColor = style.getPropertyValue("--overview-pressure-ink").trim() || style.getPropertyValue("--color-text").trim() || "#f3f3f3";
      const dangerColor = style.getPropertyValue("--color-danger").trim() || "#ff858c";

      const cellH = Math.max(9, rect.height);
      const cellW = Math.max(6, cellH * 0.62);
      const cols = Math.max(1, Math.floor(rect.width / cellW));
      const actualCellW = rect.width / cols;
      const duration = 440;
      const tickMs = 45;
      const startTime = performance.now();
      let lastPaint = -Infinity;

      const frame = (now: number) => {
        const elapsed = now - startTime;
        const p = Math.min(1, elapsed / duration);
        if (p >= 1) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          raf = 0;
          return;
        }
        raf = window.requestAnimationFrame(frame);
        if (elapsed - lastPaint < 28) return;
        lastPaint = elapsed;

        const { value: currentValue, limit: currentLimit } = readingRef.current;
        const u = Math.max(0, Math.min(100, currentValue)) / 100;
        const l = Math.max(0, Math.min(100, currentLimit)) / 100;
        const eased = 1 - Math.pow(1 - p, 3);
        const front = eased * Math.max(u, l, 0.08);
        const tick = Math.floor(elapsed / tickMs);
        const settleAlpha = p < 0.7 ? 1 : 1 - (p - 0.7) / 0.3;

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, rect.width, rect.height);
        ctx.font = `400 ${Math.round(cellH * 0.92)}px ${fontFamily}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";

        const cy = rect.height / 2 + 0.5;
        for (let col = 0; col < cols; col++) {
          const x = (col + 0.5) / cols;
          const cx = (col + 0.5) * actualCellW;

          if (x <= u) {
            if (x <= front) {
              const dist = front - x;
              if (dist < 0.05 && p < 0.9) {
                ctx.fillStyle = flashColor;
                ctx.globalAlpha = settleAlpha;
                ctx.fillText("█", cx, cy);
              } else if (dist < 0.18) {
                const idx = 1 + Math.floor(hashCell(col, tick, 3) * 4);
                ctx.fillStyle = x > l ? dangerColor : dist < 0.1 ? inkColor : fillColor;
                ctx.globalAlpha = settleAlpha * 0.95;
                ctx.fillText(PRESSURE_RAMP[idx] ?? "▓", cx, cy);
              } else {
                ctx.fillStyle = x > l ? dangerColor : x > u - 0.05 ? inkColor : fillColor;
                ctx.globalAlpha = settleAlpha * 0.72;
                ctx.fillText(hashCell(col, tick, 5) > 0.25 ? "▓" : "█", cx, cy);
              }
            } else if (p < 0.75) {
              ctx.fillStyle = glyphColor;
              ctx.globalAlpha = 0.28 * (1 - p / 0.75);
              ctx.fillText(hashCell(col, tick, 7) > 0.5 ? "░" : "·", cx, cy);
            }
          } else if (p < 0.52) {
            ctx.fillStyle = glyphColor;
            ctx.globalAlpha = 0.2 * (1 - p / 0.52);
            ctx.fillText(hashCell(col, tick, 11) > 0.35 ? "·" : "░", cx, cy);
          }

          if (Math.abs(x - l) <= 0.5 / cols && Math.abs(front - l) < 0.12 && p < 0.88) {
            ctx.fillStyle = flashColor;
            ctx.globalAlpha = 0.9 * (1 - Math.abs(front - l) / 0.12);
            ctx.fillText("│", cx, cy);
          }
        }
        ctx.globalAlpha = 1;
      };

      raf = window.requestAnimationFrame(frame);
    };

    const surface = track.closest('[data-ascii="surface"]') as HTMLElement | null;
    let sawRevealSurface = Boolean(surface && surface.hasAttribute("data-ar-s"));

    const evaluateSurface = () => {
      if (!surface) return "play";
      const hasAttr = surface.hasAttribute("data-ar-s");
      if (hasAttr) sawRevealSurface = true;
      return resolvePressureRevealTransition(
        sawRevealSurface,
        hasAttr,
        surface.style.getPropertyValue("--ar-o"),
      );
    };

    const settleWithoutReplay = () => {
      if (started) return;
      started = true;
      observer?.disconnect();
      observer = null;
      track.removeAttribute("data-pressure-anim");
    };

    const initialAction = evaluateSurface();
    if (initialAction === "play") {
      startWave();
    } else if (initialAction === "settle") {
      settleWithoutReplay();
    } else if (surface && typeof MutationObserver === "function") {
      observer = new MutationObserver(() => {
        const action = evaluateSurface();
        if (action === "play") startWave();
        else if (action === "settle") settleWithoutReplay();
      });
      observer.observe(surface, { attributes: true, attributeFilter: ["style", "data-ar-s"] });
    } else {
      startWave();
    }

    return () => {
      observer?.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [canAnimate]);

  if (!canAnimate) return null;
  return <canvas ref={canvasRef} className="overview-pressure-ascii" data-ascii="skip" aria-hidden="true" />;
}

export type { AsciiRevealHandle };
