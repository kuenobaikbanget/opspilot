import { describe, expect, test } from "bun:test";
import { scoreEvidenceRelevance, sortScoredEvidence, type EvidenceLike } from "../packages/ai/src/evidence-scoring";

const incident = { title: "Disk full on web-01", category: "disk" };

const evidence: EvidenceLike[] = [
  { id: "ev-error", source: "recent_logs", content: "EXT4-fs error: disk full, write failed, 100% usage", created_at: "2025-01-01T10:05:00.000Z" },
  { id: "ev-disk", source: "disk_usage", content: "/dev/sda1 100% full (disk) for web-01", created_at: "2025-01-01T10:04:00.000Z" },
  { id: "ev-noise", source: "listening_ports", content: "ports 22 and 443 listening normally", created_at: "2025-01-01T10:03:00.000Z" },
];

describe("scoreEvidenceRelevance", () => {
  test("is fully deterministic: identical inputs produce identical scores, tags and order", () => {
    const cited = ["ev-error"];
    const first = scoreEvidenceRelevance(incident, evidence, cited);
    const second = scoreEvidenceRelevance(incident, evidence, cited);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    // Shuffled input evidence must not change per-item scores either.
    const shuffled = scoreEvidenceRelevance(incident, [...evidence].reverse(), cited);
    const byId = new Map(shuffled.map((item) => [item.id, item]));
    for (const item of first) expect(byId.get(item.id)).toEqual(item);
  });

  test("returns an empty array for empty evidence", () => {
    expect(scoreEvidenceRelevance(incident, [])).toEqual([]);
    expect(scoreEvidenceRelevance(incident, [], ["anything"])).toEqual([]);
  });

  test("high-signal error evidence outranks unrelated noisy evidence", () => {
    const scored = scoreEvidenceRelevance(incident, evidence);
    const byId = new Map(scored.map((item) => [item.id, item]));
    expect(byId.get("ev-error")!.relevance.score).toBeGreaterThan(byId.get("ev-noise")!.relevance.score);
    expect(byId.get("ev-error")!.relevance.matchedSignals).toContain("error_signal");
    expect(byId.get("ev-noise")!.relevance.matchedSignals).not.toContain("error_signal");
    // Disk incident: disk_usage is a category match even without error keywords.
    expect(byId.get("ev-disk")!.relevance.matchedSignals).toContain("category_match");
  });

  test("cited evidence is marked cited and unknown citation IDs never create phantom evidence", () => {
    const scored = scoreEvidenceRelevance(incident, evidence, ["ev-disk", "hallucinated-id", ""]);
    expect(scored).toHaveLength(evidence.length);
    const byId = new Map(scored.map((item) => [item.id, item]));
    expect(byId.get("ev-disk")!.relevance.cited).toBe(true);
    expect(byId.get("ev-disk")!.relevance.matchedSignals).toContain("cited_by_hypothesis");
    expect(byId.get("ev-error")!.relevance.cited).toBe(false);
    expect(byId.has("hallucinated-id")).toBe(false);
    // Cited boost applies while uncited high-signal evidence stays scored on its own merits.
    expect(byId.get("ev-error")!.relevance.score).toBeGreaterThan(0);
  });

  test("scores are always integers clamped to [0, 100]", () => {
    const maximal: EvidenceLike = {
      id: "ev-max",
      source: "recent_logs",
      content: "disk full error fail refused timeout oom killed 502 503 100% exited inactive drift for web-01 disk full",
      created_at: "2025-01-01T10:06:00.000Z",
    };
    const scored = scoreEvidenceRelevance(incident, [...evidence, maximal], ["ev-max", "ev-error"]);
    for (const item of scored) {
      expect(Number.isInteger(item.relevance.score)).toBe(true);
      expect(item.relevance.score).toBeGreaterThanOrEqual(0);
      expect(item.relevance.score).toBeLessThanOrEqual(100);
    }
    // Maximal evidence is the top score but the sum of bounded weights never exceeds 100.
    const maxScore = Math.max(...scored.map((item) => item.relevance.score));
    expect(scored.find((item) => item.id === "ev-max")!.relevance.score).toBe(maxScore);
    expect(maxScore).toBeLessThanOrEqual(100);
    expect(scoreEvidenceRelevance(incident, [{ id: "ev-plain", source: "x", content: "nothing notable" }])[0].relevance.score).toBe(0);
  });

  test("top_processes scores as a category match for cpu incidents", () => {
    const cpuIncident = { title: "CPU saturation on web-01", category: "cpu" };
    const scored = scoreEvidenceRelevance(cpuIncident, [
      { id: "ev-tops", source: "top_processes", content: "PID PPID COMMAND %CPU %MEM 123 1 java 190.2 12.1", created_at: "2025-01-01T10:05:00.000Z" },
      { id: "ev-ports", source: "listening_ports", content: "ports 22 and 443 listening normally", created_at: "2025-01-01T10:04:00.000Z" },
    ]);
    const byId = new Map(scored.map((item) => [item.id, item]));
    expect(byId.get("ev-tops")!.relevance.matchedSignals).toContain("category_match");
    // The %CPU column overlaps the incident title while idle ports do not.
    expect(byId.get("ev-tops")!.relevance.matchedSignals).toContain("keyword_overlap");
    expect(byId.get("ev-tops")!.relevance.score).toBeGreaterThan(byId.get("ev-ports")!.relevance.score);
  });

  test("oom_events scores as a category match with kernel OOM error signals for memory incidents", () => {
    const memoryIncident = { title: "Memory pressure on web-01", category: "memory" };
    const scored = scoreEvidenceRelevance(memoryIncident, [
      { id: "ev-oom", source: "oom_events", content: "kernel: java invoked oom-killer: gfp_mask=0x201\ncore: Out of memory: Killed process 123 (java)", created_at: "2025-01-01T10:05:00.000Z" },
    ]);
    expect(scored[0]!.relevance.matchedSignals).toContain("category_match");
    expect(scored[0]!.relevance.matchedSignals).toContain("error_signal");
    expect(scored[0]!.relevance.score).toBeGreaterThan(0);
  });

  test("docker_logs is a priority source and a category match for service incidents", () => {
    const serviceIncident = { title: "Storefront unavailable", category: "service" };
    const scored = scoreEvidenceRelevance(serviceIncident, [
      { id: "ev-dlogs", source: "docker_logs", content: "Error: connection refused while starting storefront", created_at: "2025-01-01T10:05:00.000Z" },
    ]);
    expect(scored[0]!.relevance.matchedSignals).toContain("category_match");
    expect(scored[0]!.relevance.matchedSignals).toContain("source_priority");
    expect(scored[0]!.relevance.matchedSignals).toContain("error_signal");
    // Deterministic: identical inputs produce identical scores.
    expect(scoreEvidenceRelevance(serviceIncident, [
      { id: "ev-dlogs", source: "docker_logs", content: "Error: connection refused while starting storefront", created_at: "2025-01-01T10:05:00.000Z" },
    ])).toEqual(scored);
  });

  test("the new tools are never category matches for disk incidents", () => {
    const scored = scoreEvidenceRelevance(incident, [
      { id: "ev-tops", source: "top_processes", content: "PID PPID COMMAND %CPU %MEM 1 1 proc 1.0 1.0", created_at: "2025-01-01T10:05:00.000Z" },
      { id: "ev-oom", source: "oom_events", content: "kernel: invoked oom-killer", created_at: "2025-01-01T10:04:00.000Z" },
      { id: "ev-dlogs", source: "docker_logs", content: "startup completed", created_at: "2025-01-01T10:03:00.000Z" },
    ]);
    for (const item of scored) {
      expect(item.relevance.matchedSignals).not.toContain("category_match");
    }
  });

  test("Hub tool:-prefixed priority sources match PRIORITY_SOURCES identically to raw names", () => {
    const serviceIncident = { title: "nginx degraded", category: "service" };
    for (const rawTool of ["recent_logs", "service_status", "docker_logs"] as const) {
      const [unprefixed] = scoreEvidenceRelevance(serviceIncident, [
        { id: "raw", source: rawTool, content: "ok", created_at: "2025-01-01T10:05:00.000Z" },
      ]);
      const [prefixed] = scoreEvidenceRelevance(serviceIncident, [
        { id: "prefixed", source: `tool:${rawTool}`, content: "ok", created_at: "2025-01-01T10:05:00.000Z" },
      ]);
      expect(prefixed!.relevance.matchedSignals).toContain("source_priority");
      expect(prefixed!.relevance.matchedSignals).toContain("category_match");
      expect(prefixed!.relevance.matchedSignals).toEqual(unprefixed!.relevance.matchedSignals);
      expect(prefixed!.relevance.score).toBe(unprefixed!.relevance.score);
    }

    // Case-insensitive tool: prefix also normalizes cleanly, while non-priority tools do not gain source_priority.
    const [upperDockerLogs] = scoreEvidenceRelevance(serviceIncident, [
      { id: "upper", source: "TOOL:Docker_Logs", content: "ok", created_at: "2025-01-01T10:05:00.000Z" },
    ]);
    expect(upperDockerLogs!.relevance.matchedSignals).toContain("source_priority");

    const [topProcesses] = scoreEvidenceRelevance({ title: "High load", category: "cpu" }, [
      { id: "tp", source: "tool:top_processes", content: "pid 1", created_at: "2025-01-01T10:05:00.000Z" },
    ]);
    expect(topProcesses!.relevance.matchedSignals).toContain("category_match");
    expect(topProcesses!.relevance.matchedSignals).not.toContain("source_priority");
  });
});

describe("sortScoredEvidence", () => {
  test("sorts cited first (when enabled), then score DESC, created_at DESC, id ASC — reproducibly", () => {
    const scored = scoreEvidenceRelevance(incident, evidence, ["ev-noise"]);
    const sorted = sortScoredEvidence(scored, { citedFirst: true });
    expect(sorted.map((item) => item.id)).toEqual(["ev-noise", "ev-disk", "ev-error"]);
    // Identical inputs always produce identical order.
    expect(sortScoredEvidence(scored, { citedFirst: true }).map((item) => item.id)).toEqual(sorted.map((item) => item.id));
    // Without citedFirst, pure score DESC ordering with deterministic tie-breaks.
    const plain = sortScoredEvidence(scored);
    expect(plain.map((item) => item.id)).toEqual(["ev-disk", "ev-error", "ev-noise"]);
    // Input array is not mutated.
    expect(scored.map((item) => item.id)).toEqual(["ev-error", "ev-disk", "ev-noise"]);
  });

  test("tie-breaks on created_at DESC then id ASC", () => {
    const items = scoreEvidenceRelevance(incident, [
      { id: "b-same", source: "other", content: "unrelated", created_at: "2025-01-01T10:00:00.000Z" },
      { id: "a-same", source: "other", content: "unrelated", created_at: "2025-01-01T10:00:00.000Z" },
      { id: "c-newer", source: "other", content: "unrelated", created_at: "2025-01-01T11:00:00.000Z" },
    ]);
    expect(sortScoredEvidence(items).map((item) => item.id)).toEqual(["c-newer", "a-same", "b-same"]);
  });
});
