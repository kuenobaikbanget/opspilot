"use client";

import { useEffect, useRef } from "react";

export const DEFAULT_SCROLLBAR_IDLE_MS = 1500;
export const DEFAULT_SCROLLBAR_EDGE_PX = 24;
const TRACK_PADDING_PX = 16;
const MIN_THUMB_PX = 36;
const FADE_IN_MS = 240;
const FADE_OUT_MS = 600;

export type ThumbMetrics = {
  hasOverflow: boolean;
  trackHeight: number;
  thumbHeight: number;
  maxScroll: number;
  thumbOffset: number;
};

/** Computes overlay scrollbar track and thumb geometry from viewport and scroll dimensions. */
export function computeThumbMetrics(
  viewportHeight: number,
  scrollHeight: number,
  scrollTop: number,
  trackPadding = TRACK_PADDING_PX,
  minThumbPx = MIN_THUMB_PX,
): ThumbMetrics {
  const hasOverflow = scrollHeight > viewportHeight + 1;
  const trackHeight = Math.max(0, viewportHeight - trackPadding);
  if (!hasOverflow || trackHeight <= 0) {
    return { hasOverflow: false, trackHeight, thumbHeight: 0, maxScroll: 0, thumbOffset: 0 };
  }
  const thumbHeight = Math.min(
    trackHeight,
    Math.max(minThumbPx, Math.round(trackHeight * (viewportHeight / scrollHeight))),
  );
  const maxScroll = Math.max(1, scrollHeight - viewportHeight);
  const progress = Math.min(1, Math.max(0, scrollTop / maxScroll));
  const thumbOffset = Math.round((trackHeight - thumbHeight) * progress);
  return { hasOverflow: true, trackHeight, thumbHeight, maxScroll, thumbOffset };
}

export type AutoHideScrollbarOptions = {
  idleMs?: number;
  edgeThresholdPx?: number;
  trackEl?: HTMLElement | null;
  thumbEl?: HTMLElement | null;
  windowRef?: Pick<
    Window,
    | "innerWidth"
    | "scrollY"
    | "scrollTo"
    | "addEventListener"
    | "removeEventListener"
    | "setTimeout"
    | "clearTimeout"
    | "requestAnimationFrame"
    | "cancelAnimationFrame"
    | "getComputedStyle"
    | "matchMedia"
  >;
  documentRef?: Pick<Document, "documentElement" | "body" | "addEventListener" | "removeEventListener">;
};

/**
 * Syncs an overlay viewport scrollbar with native scroll position, fades it in on activity
 * or edge hover, and fades it out smoothly after an idle period without altering layout width.
 */
export function attachAutoHideScrollbar(options: AutoHideScrollbarOptions = {}): () => void {
  const win = options.windowRef ?? window;
  const doc = options.documentRef ?? document;
  const root = doc.documentElement;
  const track = options.trackEl ?? null;
  const thumb = options.thumbEl ?? null;
  const idleMs = options.idleMs ?? DEFAULT_SCROLLBAR_IDLE_MS;
  const edgeThresholdPx = options.edgeThresholdPx ?? DEFAULT_SCROLLBAR_EDGE_PX;

  let hideTimer: number | null = null;
  let syncRaf: number | null = null;
  let innerAlphaRaf: number | null = null;
  let isPointerOnEdge = false;
  let isDragging = false;
  let dragStartY = 0;
  let dragStartScrollTop = 0;
  let currentInnerAlpha = 0;
  let targetInnerAlpha = 0;
  let lastMetrics: ThumbMetrics = {
    hasOverflow: false,
    trackHeight: 0,
    thumbHeight: 0,
    maxScroll: 0,
    thumbOffset: 0,
  };

  const prefersReducedMotion = () =>
    typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const isScrollLocked = () => {
    if (typeof win.getComputedStyle !== "function") return false;
    const bodyStyle = doc.body ? win.getComputedStyle(doc.body) : null;
    const rootStyle = win.getComputedStyle(root);
    return bodyStyle?.overflowY === "hidden" || rootStyle.overflowY === "hidden";
  };

  const getScrollTop = () => (typeof win.scrollY === "number" ? win.scrollY : root.scrollTop || 0);

  const setScrollTop = (top: number) => {
    if (typeof win.scrollTo === "function") {
      win.scrollTo({ top });
    } else {
      root.scrollTop = top;
    }
  };

  const syncOverlayGeometry = () => {
    syncRaf = null;
    const viewportHeight = root.clientHeight || 0;
    const scrollHeight = root.scrollHeight || 0;
    const metrics = computeThumbMetrics(viewportHeight, scrollHeight, getScrollTop());
    lastMetrics = metrics;

    if (!track || !thumb) return;
    const active = metrics.hasOverflow && !isScrollLocked();
    track.setAttribute("data-has-overflow", active ? "true" : "false");
    if (!active) return;

    thumb.style.height = `${metrics.thumbHeight}px`;
    thumb.style.transform = `translate3d(0, ${metrics.thumbOffset}px, 0)`;
  };

  const scheduleGeometrySync = () => {
    if (syncRaf !== null) return;
    if (typeof win.requestAnimationFrame === "function") {
      syncRaf = win.requestAnimationFrame(syncOverlayGeometry);
    } else {
      syncOverlayGeometry();
    }
  };

  const applyInnerThumbAlpha = (alpha: number) => {
    currentInnerAlpha = alpha;
    root.style?.setProperty("--scrollbar-thumb", `rgb(115 115 115 / ${alpha.toFixed(3)})`);
  };

  const animateInnerThumbTo = (nextAlpha: number) => {
    targetInnerAlpha = nextAlpha;
    if (innerAlphaRaf !== null && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(innerAlphaRaf);
      innerAlphaRaf = null;
    }
    if (prefersReducedMotion() || typeof win.requestAnimationFrame !== "function") {
      applyInnerThumbAlpha(nextAlpha);
      return;
    }
    const startAlpha = currentInnerAlpha;
    if (Math.abs(nextAlpha - startAlpha) < 0.01) {
      applyInnerThumbAlpha(nextAlpha);
      return;
    }
    const duration = nextAlpha > startAlpha ? FADE_IN_MS : FADE_OUT_MS;
    let startTime: number | null = null;
    const step = (now: number) => {
      if (startTime === null) startTime = now;
      const elapsed = Math.min(1, Math.max(0, (now - startTime) / duration));
      const eased = 1 - Math.pow(1 - elapsed, 3);
      applyInnerThumbAlpha(startAlpha + (targetInnerAlpha - startAlpha) * eased);
      if (elapsed < 1) {
        innerAlphaRaf = win.requestAnimationFrame(step);
      } else {
        innerAlphaRaf = null;
      }
    };
    innerAlphaRaf = win.requestAnimationFrame(step);
  };

  const clearHideTimer = () => {
    if (hideTimer !== null) {
      win.clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const hide = () => {
    clearHideTimer();
    root.removeAttribute("data-scrolling");
    track?.removeAttribute("data-visible");
    animateInnerThumbTo(0);
  };

  const scheduleHide = () => {
    clearHideTimer();
    if (isPointerOnEdge || isDragging) return;
    hideTimer = win.setTimeout(() => {
      hideTimer = null;
      hide();
    }, idleMs);
  };

  const show = (autoHide = true) => {
    root.setAttribute("data-scrolling", "true");
    track?.setAttribute("data-visible", "true");
    animateInnerThumbTo(1);
    scheduleGeometrySync();
    if (autoHide) scheduleHide();
    else clearHideTimer();
  };

  const isNearEdge = (clientX: number) => clientX >= win.innerWidth - edgeThresholdPx;

  const syncPointerOnEdge = (pointer: PointerEvent) => {
    if (pointer.pointerType === "touch") {
      isPointerOnEdge = false;
      return;
    }
    if (typeof pointer.clientX === "number") {
      isPointerOnEdge = isNearEdge(pointer.clientX);
    }
  };

  const onScroll = () => {
    show(true);
  };

  const onActivity = () => {
    show(true);
  };

  const onPointerMove = (event: Event) => {
    const pointer = event as PointerEvent;
    if (isDragging) {
      syncPointerOnEdge(pointer);
      const scrollableTrack = Math.max(1, lastMetrics.trackHeight - lastMetrics.thumbHeight);
      const deltaY = pointer.clientY - dragStartY;
      const nextTop = dragStartScrollTop + (deltaY / scrollableTrack) * lastMetrics.maxScroll;
      setScrollTop(Math.max(0, Math.min(lastMetrics.maxScroll, nextTop)));
      scheduleGeometrySync();
      return;
    }
    if (pointer.pointerType === "touch" || typeof pointer.clientX !== "number") return;
    if (isNearEdge(pointer.clientX)) {
      isPointerOnEdge = true;
      show(false);
    } else if (isPointerOnEdge) {
      isPointerOnEdge = false;
      scheduleHide();
    }
  };

  const onTrackPointerDown = (event: Event) => {
    if (!track || !thumb || !lastMetrics.hasOverflow) return;
    const pointer = event as PointerEvent;
    if (pointer.button !== undefined && pointer.button !== 0) return;
    pointer.preventDefault?.();

    const target = pointer.target as Node | null;
    if (target && thumb.contains(target)) {
      dragStartScrollTop = getScrollTop();
    } else {
      const rect = track.getBoundingClientRect();
      const scrollableTrack = Math.max(1, lastMetrics.trackHeight - lastMetrics.thumbHeight);
      const clickOffset = pointer.clientY - rect.top - lastMetrics.thumbHeight / 2;
      const fraction = Math.min(1, Math.max(0, clickOffset / scrollableTrack));
      dragStartScrollTop = fraction * lastMetrics.maxScroll;
      setScrollTop(dragStartScrollTop);
      scheduleGeometrySync();
    }

    isDragging = true;
    dragStartY = pointer.clientY;
    syncPointerOnEdge(pointer);
    track.setAttribute("data-dragging", "true");
    track.setPointerCapture?.(pointer.pointerId);
    show(false);
  };

  const onPointerDown = (event: Event) => {
    if (isDragging) return;
    const pointer = event as PointerEvent;
    if (typeof pointer.clientX !== "number" || !isNearEdge(pointer.clientX)) return;
    if (pointer.pointerType === "touch") {
      isPointerOnEdge = false;
    }
    show(true);
  };

  const finishDrag = (pointer: PointerEvent, isCancel: boolean) => {
    if (!isDragging) return;
    isDragging = false;
    if (isCancel) {
      isPointerOnEdge = false;
    } else {
      syncPointerOnEdge(pointer);
    }
    track?.removeAttribute("data-dragging");
    if (track && typeof pointer.pointerId === "number") {
      try {
        track.releasePointerCapture?.(pointer.pointerId);
      } catch {
        // Ignore if pointer capture was already released.
      }
    }
    scheduleHide();
  };

  const onPointerUp = (event: Event) => {
    finishDrag(event as PointerEvent, false);
  };

  const onPointerCancel = (event: Event) => {
    finishDrag(event as PointerEvent, true);
  };

  const onWindowBlur = () => {
    isDragging = false;
    isPointerOnEdge = false;
    track?.removeAttribute("data-dragging");
    scheduleHide();
  };

  const resizeObserver =
    typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => scheduleGeometrySync()) : null;
  resizeObserver?.observe(root);
  if (doc.body) resizeObserver?.observe(doc.body);

  scheduleGeometrySync();

  doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
  win.addEventListener("wheel", onActivity, { passive: true });
  win.addEventListener("touchmove", onActivity, { passive: true });
  win.addEventListener("resize", scheduleGeometrySync, { passive: true });
  win.addEventListener("pointermove", onPointerMove, { passive: true });
  win.addEventListener("pointerdown", onPointerDown, { passive: true });
  win.addEventListener("pointerup", onPointerUp, { passive: true });
  win.addEventListener("pointercancel", onPointerCancel, { passive: true });
  win.addEventListener("blur", onWindowBlur);
  track?.addEventListener("pointerdown", onTrackPointerDown);

  return () => {
    clearHideTimer();
    if (syncRaf !== null && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(syncRaf);
    }
    if (innerAlphaRaf !== null && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(innerAlphaRaf);
    }
    resizeObserver?.disconnect();
    root.removeAttribute("data-scrolling");
    root.style?.removeProperty("--scrollbar-thumb");
    track?.removeAttribute("data-visible");
    track?.removeAttribute("data-dragging");
    doc.removeEventListener("scroll", onScroll, { capture: true });
    win.removeEventListener("wheel", onActivity);
    win.removeEventListener("touchmove", onActivity);
    win.removeEventListener("resize", scheduleGeometrySync);
    win.removeEventListener("pointermove", onPointerMove);
    win.removeEventListener("pointerdown", onPointerDown);
    win.removeEventListener("pointerup", onPointerUp);
    win.removeEventListener("pointercancel", onPointerCancel);
    win.removeEventListener("blur", onWindowBlur);
    track?.removeEventListener("pointerdown", onTrackPointerDown);
  };
}

export function ScrollbarAutoHide() {
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);

  useEffect(
    () =>
      attachAutoHideScrollbar({
        trackEl: trackRef.current,
        thumbEl: thumbRef.current,
      }),
    [],
  );

  return (
    <div ref={trackRef} className="app-scrollbar" aria-hidden="true">
      <div ref={thumbRef} className="app-scrollbar-thumb" />
    </div>
  );
}
