import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { resolvePressureRevealTransition } from "../apps/web/components/ascii-card-reveal";

test("AsciiCardReveal clears data-lazy-pending before reveal or hide collects computed styles", () => {
  const revealTsx = readFileSync(new URL("../apps/web/components/ascii-card-reveal.tsx", import.meta.url), "utf8");
  const overviewCss = readFileSync(new URL("../apps/web/app/styles/overview.css", import.meta.url), "utf8");
  const overviewTsx = readFileSync(new URL("../apps/web/components/threshold-overview.tsx", import.meta.url), "utf8");
  expect(overviewCss).toContain(".overview-ascii-reveal[data-lazy-pending]");
  expect(overviewCss).toContain(".overview-ascii-reveal[data-ar-pending]");
  expect(overviewCss).toContain("min-block-size: calc(1px + var(--space-2) + 1.625rem);");
  expect(overviewTsx).toContain('<AsciiCardReveal as="li" className="overview-risk-item" lazy={true} fallback={false} {...cardReveal}>');
  const clearIdx = revealTsx.indexOf('el.removeAttribute("data-lazy-pending");');
  const revealIdx = revealTsx.indexOf("void handle.reveal()");
  expect(clearIdx).toBeGreaterThan(-1);
  expect(clearIdx).toBeLessThan(revealIdx);
});

test("inventory meter bars do not replay clip-in animation after reveal removes data-ar-s", () => {
  const overviewCss = readFileSync(new URL("../apps/web/app/styles/overview.css", import.meta.url), "utf8");
  expect(overviewCss).not.toContain(".overview-inventory-row:not([data-ar-s]) .overview-inventory-meter-fill");
  expect(overviewCss).toContain("transition: width 260ms steps(8, end);");
});

test("resolvePressureRevealTransition settles instead of replaying load bar after reveal finishes", () => {
  // While surface is hidden during reveal, keep waiting.
  expect(resolvePressureRevealTransition(true, true, "0")).toBe("wait");
  expect(resolvePressureRevealTransition(true, true, "0.04")).toBe("wait");

  // Once reveal opacity crosses threshold while surface is revealing, play synced wave.
  expect(resolvePressureRevealTransition(true, true, "0.2")).toBe("play");

  // If data-ar-s was previously seen and is now removed without playing, settle without replay.
  expect(resolvePressureRevealTransition(true, false, "")).toBe("settle");

  // If no reveal surface was ever active, play normally.
  expect(resolvePressureRevealTransition(false, false, "")).toBe("play");
});
