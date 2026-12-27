import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  AGENT_SECURITY_EVENT_SOURCES,
  parseSecurityEventsFrame,
} from "../packages/contracts/src/index";

/**
 * Go-to-TS wire interop: the fixtures under tests/fixtures/security-frames/ are
 * byte-exact `json.Marshal` output of the Go agent's `securityEventsFrame` type,
 * produced by TestSecurityEventsInteropFixtures in agent/internal/agent/security_test.go
 * (regenerate with OPSPILOT_SECURITY_DUMP_DIR; that test byte-compares them on every
 * run where the repository layout is visible, so serialization drift fails loudly).
 *
 * Every fixture must be accepted by the Hub-side strict parser parseSecurityEventsFrame.
 */

// fixedSecurityTime() in the Go test pins every observedAt to 2026-01-15T12:00:00.000Z,
// so the validation "now" is pinned to the same instant (inside the 15-minute age bound).
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

const FIXTURES_DIR = new URL("./fixtures/security-frames/", import.meta.url).pathname;

// Exact key set of the Go securityEventItem struct (no omitempty anywhere).
const GO_ITEM_KEYS = [
  "source",
  "category",
  "severity",
  "ruleName",
  "srcIp",
  "targetService",
  "eventCount",
  "windowSeconds",
  "summary",
  "details",
  "observedAt",
].sort();

async function loadFixtures(): Promise<{ name: string; frame: Record<string, unknown> }[]> {
  const names = (await readdir(FIXTURES_DIR)).filter((name) => name.endsWith(".json")).sort();
  expect(names.length).toBeGreaterThan(0);
  return Promise.all(
    names.map(async (name) => ({
      name,
      frame: JSON.parse(await Bun.file(join(FIXTURES_DIR, name)).text()) as Record<string, unknown>,
    })),
  );
}

test("Go-serialized security_events fixtures are accepted by parseSecurityEventsFrame", async () => {
  const fixtures = await loadFixtures();
  const sources = new Set<string>();
  let sawNullSrcIp = false;
  let sawNullTargetService = false;
  let sawSetSrcIp = false;
  let sawSetTargetService = false;

  for (const { name, frame } of fixtures) {
    const parsed = parseSecurityEventsFrame(frame, NOW);
    if (parsed === null) throw new Error(`fixture ${name} was rejected by parseSecurityEventsFrame`);
    expect(parsed.type).toBe("security_events");
    for (const item of parsed.events) {
      sources.add(item.source);
      if (item.srcIp === null) sawNullSrcIp = true;
      else sawSetSrcIp = true;
      if (item.targetService === null) sawNullTargetService = true;
      else sawSetTargetService = true;
    }
  }

  // Every opt-in agent source is represented; hub_auth is Hub-only and never on the wire.
  expect([...sources].sort()).toEqual([...AGENT_SECURITY_EVENT_SOURCES].sort());
  // The strict parser requires the keys present with null when absent (Go pointers
  // without omitempty), and both shapes must interop.
  expect(sawNullSrcIp).toBe(true);
  expect(sawNullTargetService).toBe(true);
  expect(sawSetSrcIp).toBe(true);
  expect(sawSetTargetService).toBe(true);
});

test("fixtures carry the exact Go wire shape (11 keys, null pointers, millisecond UTC timestamps)", async () => {
  const fixtures = await loadFixtures();
  for (const { name, frame } of fixtures) {
    expect(Object.keys(frame).sort()).toEqual(["events", "type"]);
    expect(frame.type).toBe("security_events");
    const events = frame.events as Record<string, unknown>[];
    expect(Array.isArray(events)).toBe(true);
    expect(events.length).toBeGreaterThanOrEqual(1);
    for (const item of events) {
      expect(Object.keys(item).sort()).toEqual(GO_ITEM_KEYS);
      // Go formats observedAt as "2006-01-02T15:04:05.000Z" — milliseconds always present.
      expect(item.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      // details is always a flat object (Go map[string]any, never null).
      expect(typeof item.details).toBe("object");
      expect(item.details).not.toBeNull();
      expect(Array.isArray(item.details)).toBe(false);
    }
  }
});

test("re-serialized parsed fixtures still pass the frame byte cap and re-parse", async () => {
  const fixtures = await loadFixtures();
  for (const { name, frame } of fixtures) {
    const parsed = parseSecurityEventsFrame(frame, NOW);
    if (parsed === null) throw new Error(`fixture ${name} was rejected`);
    // The Hub re-serializes normalized frames; the round-trip must remain valid.
    const roundTrip = parseSecurityEventsFrame(JSON.parse(JSON.stringify(parsed)), NOW);
    expect(roundTrip).not.toBeNull();
    expect(roundTrip!.events).toEqual(parsed.events);
  }
});
