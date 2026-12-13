import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { attachAutoHideScrollbar, computeThumbMetrics } from "../apps/web/components/scrollbar-auto-hide";

type Listener = (event: Event) => void;

function createFakeEl(initial: { clientHeight?: number; scrollHeight?: number; clientWidth?: number } = {}) {
  const attrs = new Map<string, string>();
  const styles = new Map<string, string>();
  const listeners = new Map<string, Set<Listener>>();
  const el = {
    clientHeight: initial.clientHeight ?? 800,
    scrollHeight: initial.scrollHeight ?? 2400,
    clientWidth: initial.clientWidth ?? 1280,
    scrollTop: 0,
    style: {
      height: "",
      transform: "",
      setProperty(name: string, value: string) {
        styles.set(name, value);
      },
      getPropertyValue(name: string) {
        return styles.get(name) ?? "";
      },
      removeProperty(name: string) {
        styles.delete(name);
      },
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn as Listener);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(fn as Listener);
    },
    emit(type: string, event: Partial<PointerEvent> = {}) {
      for (const fn of listeners.get(type) ?? []) {
        fn(event as Event);
      }
    },
    getBoundingClientRect() {
      return { top: 8, bottom: 792, left: 1264, right: 1278, width: 14, height: 784 } as DOMRect;
    },
    contains(node: unknown) {
      return node === el;
    },
  };
  return el;
}

function createFakeDom(overrides: { clientHeight?: number; scrollHeight?: number } = {}) {
  const root = createFakeEl({
    clientHeight: overrides.clientHeight ?? 800,
    scrollHeight: overrides.scrollHeight ?? 2400,
    clientWidth: 1280,
  });
  const track = createFakeEl();
  const thumb = createFakeEl();
  const docListeners = new Map<string, Set<Listener>>();
  const winListeners = new Map<string, Set<Listener>>();
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  let scrollY = 0;

  const add = (map: Map<string, Set<Listener>>, type: string, fn: Listener) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };

  const remove = (map: Map<string, Set<Listener>>, type: string, fn: Listener) => {
    map.get(type)?.delete(fn);
  };

  const emit = (map: Map<string, Set<Listener>>, type: string, event: Partial<PointerEvent> = {}) => {
    for (const fn of map.get(type) ?? []) {
      fn(event as Event);
    }
  };

  const windowRef = {
    innerWidth: 1280,
    get scrollY() {
      return scrollY;
    },
    scrollTo(opts?: ScrollToOptions) {
      if (opts && typeof opts.top === "number") scrollY = opts.top;
    },
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      add(winListeners, type, fn as Listener);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      remove(winListeners, type, fn as Listener);
    },
    setTimeout(fn: TimerHandler) {
      const id = nextTimerId++;
      timers.set(id, fn as () => void);
      return id;
    },
    clearTimeout(id: number | undefined) {
      if (id !== undefined) timers.delete(id);
    },
    matchMedia() {
      return { matches: true } as MediaQueryList;
    },
  } as unknown as Window;

  const documentRef = {
    documentElement: root as unknown as HTMLElement,
    body: null as unknown as HTMLElement,
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      add(docListeners, type, fn as Listener);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      remove(docListeners, type, fn as Listener);
    },
  } as unknown as Document;

  const flushTimers = () => {
    const entries = [...timers.values()];
    timers.clear();
    for (const fn of entries) fn();
  };

  return {
    root,
    track,
    thumb,
    windowRef,
    documentRef,
    setScrollY: (y: number) => {
      scrollY = y;
    },
    getScrollY: () => scrollY,
    emitDoc: (type: string, event?: Partial<PointerEvent>) => emit(docListeners, type, event),
    emitWin: (type: string, event?: Partial<PointerEvent>) => emit(winListeners, type, event),
    flushTimers,
    pendingTimerCount: () => timers.size,
  };
}

test("computeThumbMetrics computes proportional thumb size and offset with clamping", () => {
  expect(computeThumbMetrics(800, 800, 0).hasOverflow).toBe(false);

  const top = computeThumbMetrics(800, 2400, 0);
  expect(top.hasOverflow).toBe(true);
  expect(top.trackHeight).toBe(784);
  expect(top.thumbHeight).toBe(Math.round(784 * (800 / 2400)));
  expect(top.thumbOffset).toBe(0);

  const bottom = computeThumbMetrics(800, 2400, 1600);
  expect(bottom.thumbOffset).toBe(top.trackHeight - top.thumbHeight);

  const hugeDoc = computeThumbMetrics(800, 50000, 0);
  expect(hugeDoc.thumbHeight).toBe(36);
});

test("overlay scrollbar starts hidden, syncs on scroll, and hides after idle timeout", () => {
  const dom = createFakeDom();
  const detach = attachAutoHideScrollbar({
    idleMs: 1500,
    trackEl: dom.track as unknown as HTMLElement,
    thumbEl: dom.thumb as unknown as HTMLElement,
    windowRef: dom.windowRef,
    documentRef: dom.documentRef,
  });

  expect(dom.track.getAttribute("data-has-overflow")).toBe("true");
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  dom.setScrollY(800);
  dom.emitDoc("scroll");
  expect(dom.track.getAttribute("data-visible")).toBe("true");
  expect(dom.root.getAttribute("data-scrolling")).toBe("true");
  expect(dom.thumb.style.height).toBe("261px");
  expect(dom.thumb.style.transform).toBe("translate3d(0, 262px, 0)");
  expect(dom.pendingTimerCount()).toBe(1);

  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();
  expect(dom.root.getAttribute("data-scrolling")).toBeNull();

  detach();
});

test("hovering near right edge keeps overlay scrollbar visible until pointer moves away", () => {
  const dom = createFakeDom();
  const detach = attachAutoHideScrollbar({
    idleMs: 1500,
    edgeThresholdPx: 24,
    trackEl: dom.track as unknown as HTMLElement,
    thumbEl: dom.thumb as unknown as HTMLElement,
    windowRef: dom.windowRef,
    documentRef: dom.documentRef,
  });

  dom.emitWin("pointermove", { clientX: 1270 });
  expect(dom.track.getAttribute("data-visible")).toBe("true");
  expect(dom.pendingTimerCount()).toBe(0);

  dom.emitWin("pointermove", { clientX: 600 });
  expect(dom.track.getAttribute("data-visible")).toBe("true");
  expect(dom.pendingTimerCount()).toBe(1);

  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  detach();
});

test("dragging overlay thumb scrolls proportionally and fades only after release + idle", () => {
  const dom = createFakeDom();
  const detach = attachAutoHideScrollbar({
    idleMs: 1500,
    trackEl: dom.track as unknown as HTMLElement,
    thumbEl: dom.thumb as unknown as HTMLElement,
    windowRef: dom.windowRef,
    documentRef: dom.documentRef,
  });

  dom.track.emit("pointerdown", {
    button: 0,
    clientY: 40,
    pointerId: 1,
    target: dom.thumb as unknown as EventTarget,
  });
  expect(dom.track.getAttribute("data-dragging")).toBe("true");
  expect(dom.track.getAttribute("data-visible")).toBe("true");

  // Track scrollable range is 784 - 261 = 523px; dragging half (~261.5px) scrolls ~half of 1600px (~800px).
  dom.emitWin("pointermove", { clientY: 301.5 });
  expect(dom.getScrollY()).toBeGreaterThan(795);
  expect(dom.getScrollY()).toBeLessThan(805);

  dom.emitWin("pointerup", { pointerId: 1 });
  expect(dom.track.getAttribute("data-dragging")).toBeNull();
  expect(dom.pendingTimerCount()).toBe(1);

  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  detach();
});

test("dragging from right edge away from edge and releasing schedules hide", () => {
  const dom = createFakeDom();
  const detach = attachAutoHideScrollbar({
    idleMs: 1500,
    edgeThresholdPx: 24,
    trackEl: dom.track as unknown as HTMLElement,
    thumbEl: dom.thumb as unknown as HTMLElement,
    windowRef: dom.windowRef,
    documentRef: dom.documentRef,
  });

  // Hover near right edge first so isPointerOnEdge starts true.
  dom.emitWin("pointermove", { clientX: 1270, pointerType: "mouse" });
  expect(dom.track.getAttribute("data-visible")).toBe("true");
  expect(dom.pendingTimerCount()).toBe(0);

  // Start dragging thumb near the edge, then drag away horizontally and release.
  dom.track.emit("pointerdown", {
    button: 0,
    clientX: 1270,
    clientY: 40,
    pointerId: 1,
    pointerType: "mouse",
    target: dom.thumb as unknown as EventTarget,
  });
  dom.emitWin("pointermove", { clientX: 600, clientY: 200, pointerType: "mouse" });
  dom.emitWin("pointerup", { clientX: 600, pointerId: 1, pointerType: "mouse" });

  expect(dom.track.getAttribute("data-dragging")).toBeNull();
  expect(dom.pendingTimerCount()).toBe(1);

  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  detach();
});

test("releasing drag still on edge keeps scrollbar visible, while pointercancel or away release hides after idle", () => {
  const dom = createFakeDom();
  const detach = attachAutoHideScrollbar({
    idleMs: 1500,
    edgeThresholdPx: 24,
    trackEl: dom.track as unknown as HTMLElement,
    thumbEl: dom.thumb as unknown as HTMLElement,
    windowRef: dom.windowRef,
    documentRef: dom.documentRef,
  });

  dom.emitWin("pointermove", { clientX: 1270, pointerType: "mouse" });
  dom.track.emit("pointerdown", {
    button: 0,
    clientX: 1270,
    clientY: 40,
    pointerId: 1,
    pointerType: "mouse",
    target: dom.thumb as unknown as EventTarget,
  });

  // Release without an intervening move away, still at edge -> stays visible until move away.
  dom.emitWin("pointerup", { clientX: 1270, pointerId: 1, pointerType: "mouse" });
  expect(dom.pendingTimerCount()).toBe(0);
  expect(dom.track.getAttribute("data-visible")).toBe("true");

  // Drag again and end with pointerup away from edge without prior move away.
  dom.track.emit("pointerdown", {
    button: 0,
    clientX: 1270,
    clientY: 40,
    pointerId: 2,
    pointerType: "mouse",
    target: dom.thumb as unknown as EventTarget,
  });
  dom.emitWin("pointerup", { clientX: 700, pointerId: 2, pointerType: "mouse" });
  expect(dom.pendingTimerCount()).toBe(1);
  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  // Drag from edge and cancel -> clears edge state and schedules hide.
  dom.emitWin("pointermove", { clientX: 1270, pointerType: "mouse" });
  dom.track.emit("pointerdown", {
    button: 0,
    clientX: 1270,
    clientY: 40,
    pointerId: 3,
    pointerType: "mouse",
    target: dom.thumb as unknown as EventTarget,
  });
  dom.emitWin("pointercancel", { clientX: 1270, pointerId: 3, pointerType: "mouse" });
  expect(dom.pendingTimerCount()).toBe(1);
  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  detach();
});

test("pointerdown near edge auto-hides on touch taps and non-hover clicks while keeping mouse edge-hover visible", () => {
  const dom = createFakeDom();
  const detach = attachAutoHideScrollbar({
    idleMs: 1500,
    edgeThresholdPx: 24,
    trackEl: dom.track as unknown as HTMLElement,
    thumbEl: dom.thumb as unknown as HTMLElement,
    windowRef: dom.windowRef,
    documentRef: dom.documentRef,
  });

  // Touch tap near edge shows scrollbar and schedules idle hide (even if mouse hovered earlier).
  dom.emitWin("pointermove", { clientX: 1270, pointerType: "mouse" });
  expect(dom.pendingTimerCount()).toBe(0);
  dom.emitWin("pointerdown", { clientX: 1270, pointerType: "touch" });
  expect(dom.track.getAttribute("data-visible")).toBe("true");
  expect(dom.pendingTimerCount()).toBe(1);
  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  // Touch pointermove near edge does not lock edge hover.
  dom.emitWin("pointermove", { clientX: 1270, pointerType: "touch" });
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  // Mouse click near edge without prior hover also auto-hides after idle.
  dom.emitWin("pointerdown", { clientX: 1270, pointerType: "mouse" });
  expect(dom.track.getAttribute("data-visible")).toBe("true");
  expect(dom.pendingTimerCount()).toBe(1);
  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  // Mouse hover near edge + click keeps scrollbar visible until pointer moves away.
  dom.emitWin("pointermove", { clientX: 1270, pointerType: "mouse" });
  dom.emitWin("pointerdown", { clientX: 1270, pointerType: "mouse" });
  expect(dom.track.getAttribute("data-visible")).toBe("true");
  expect(dom.pendingTimerCount()).toBe(0);

  dom.emitWin("pointermove", { clientX: 600, pointerType: "mouse" });
  expect(dom.pendingTimerCount()).toBe(1);
  dom.flushTimers();
  expect(dom.track.getAttribute("data-visible")).toBeNull();

  detach();
});

test("detach cleans up active timers and attributes", () => {
  const dom = createFakeDom();
  const detach = attachAutoHideScrollbar({
    idleMs: 1500,
    trackEl: dom.track as unknown as HTMLElement,
    thumbEl: dom.thumb as unknown as HTMLElement,
    windowRef: dom.windowRef,
    documentRef: dom.documentRef,
  });

  dom.emitWin("wheel");
  expect(dom.track.getAttribute("data-visible")).toBe("true");
  expect(dom.pendingTimerCount()).toBe(1);

  detach();
  expect(dom.track.getAttribute("data-visible")).toBeNull();
  expect(dom.root.getAttribute("data-scrolling")).toBeNull();
  expect(dom.pendingTimerCount()).toBe(0);
});

test("base scrollbar CSS uses zero-width native scrollbar and primary coarse pointer guard", () => {
  const baseCss = readFileSync(new URL("../apps/web/app/styles/base.css", import.meta.url), "utf8");
  expect(baseCss).toContain("scrollbar-width: none;");
  expect(baseCss).toContain(".app-scrollbar");
  expect(baseCss).toContain('.app-scrollbar[data-visible="true"]');
  expect(baseCss).toContain("transition: opacity 600ms var(--ease-out) 150ms;");
  expect(baseCss).toContain("transition: opacity 240ms var(--ease-out) 0ms;");
  expect(baseCss).not.toContain("scaleX(");
  expect(baseCss).toContain("@media (pointer: coarse)");
  expect(baseCss).not.toContain("@media (any-pointer: coarse)");
  expect(baseCss).toContain("@media (prefers-reduced-motion: reduce)");
});
