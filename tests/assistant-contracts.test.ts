import { expect, test } from "bun:test";
import {
  ALLOWED_TOOLS,
  CHAT_DB_READ_TOOLS,
  CHAT_READ_ONLY_TOOLS,
  isChatReadOnlyTool,
  parseCreateAiSkillRequest,
  parseCreateChatThreadRequest,
  parseSendChatMessageRequest,
  parseUpdateChatThreadRequest,
  parseUpdateAiPersonaRequest,
  parseUpdateAiSkillRequest,
} from "../packages/contracts/src/index";

// ---------------------------------------------------------------------------
// Tool allowlists
// ---------------------------------------------------------------------------

test("chat read-only tools are exactly the enumerated DB read set plus the agent diagnostic allowlist", () => {
  expect([...CHAT_DB_READ_TOOLS]).toEqual([
    "list_hosts",
    "get_host_telemetry",
    "get_host_signals",
    "list_active_alerts",
    "get_recent_drift",
    "search_incident_memory",
    "get_incident_detail",
    "list_security_events",
    "get_security_summary",
    "load_skill",
  ]);
  expect([...CHAT_READ_ONLY_TOOLS]).toEqual([...CHAT_DB_READ_TOOLS, ...ALLOWED_TOOLS]);
  expect(new Set(CHAT_READ_ONLY_TOOLS).size).toBe(CHAT_READ_ONLY_TOOLS.length);
  // No shell / generic execution anywhere in the read-only union.
  for (const tool of CHAT_READ_ONLY_TOOLS) {
    expect(tool).toMatch(/^[a-z_]+$/);
  }
  expect(isChatReadOnlyTool("list_hosts")).toBe(true);
  expect(isChatReadOnlyTool("docker_logs")).toBe(true);
  expect(isChatReadOnlyTool("execute_shell")).toBe(false);
  expect(isChatReadOnlyTool("rm -rf /")).toBe(false);
  expect(isChatReadOnlyTool("")).toBe(false);
  expect(isChatReadOnlyTool(42)).toBe(false);
});

// ---------------------------------------------------------------------------
// Persona parser
// ---------------------------------------------------------------------------

test("parseUpdateAiPersonaRequest accepts valid partial updates", () => {
  expect(parseUpdateAiPersonaRequest({ displayName: "Fleet Copilot" })).toEqual({ displayName: "Fleet Copilot" });
  expect(parseUpdateAiPersonaRequest({ personaPrompt: "Be direct." })).toEqual({ personaPrompt: "Be direct." });
  expect(parseUpdateAiPersonaRequest({ fleetContextMd: "" })).toEqual({ fleetContextMd: "" });
  expect(parseUpdateAiPersonaRequest({ fleetContextMd: "# Fleet\n- 3 hosts" })).toEqual({ fleetContextMd: "# Fleet\n- 3 hosts" });
  expect(parseUpdateAiPersonaRequest({ maxToolSteps: 1 })).toEqual({ maxToolSteps: 1 });
  expect(parseUpdateAiPersonaRequest({ maxToolSteps: 6 })).toEqual({ maxToolSteps: 6 });
  expect(parseUpdateAiPersonaRequest({ displayName: "  trimmed  ", maxToolSteps: 4 })).toEqual({
    displayName: "trimmed",
    maxToolSteps: 4,
  });
});

test("parseUpdateAiPersonaRequest rejects out-of-range and malformed input (negative)", () => {
  for (const bad of [
    {},
    null,
    [],
    "persona",
    { unknown: "x" },
    { displayName: "x", extra: true },
    { displayName: "" },
    { displayName: "   " },
    { displayName: "x".repeat(81) },
    { displayName: 42 },
    { personaPrompt: "" },
    { personaPrompt: "p".repeat(4001) },
    { personaPrompt: null },
    { fleetContextMd: 123 },
    { fleetContextMd: "x".repeat(16001) },
    { maxToolSteps: 0 },
    { maxToolSteps: 7 },
    { maxToolSteps: -1 },
    { maxToolSteps: 2.5 },
    { maxToolSteps: "4" },
    { maxToolSteps: Number.NaN },
  ]) {
    expect(parseUpdateAiPersonaRequest(bad)).toBeNull();
  }
  expect(parseUpdateAiPersonaRequest({ fleetContextMd: "x".repeat(16000) })).toEqual({ fleetContextMd: "x".repeat(16000) });
  expect(parseUpdateAiPersonaRequest({ personaPrompt: "p".repeat(4000) })).toEqual({ personaPrompt: "p".repeat(4000) });
});

// ---------------------------------------------------------------------------
// Skill parsers
// ---------------------------------------------------------------------------

const VALID_SKILL = {
  slug: "disk-cleanup-playbook",
  title: "Disk cleanup playbook",
  description: "How to triage and clean disk growth safely.",
  triggers: ["disk cleanup", "logs full"],
  contentMd: "# Playbook\n1. Check telemetry.",
  allowedTools: ["get_host_telemetry", "list_active_alerts", "disk_usage"],
  enabled: true,
};

test("parseCreateAiSkillRequest accepts a valid skill and defaults optional fields", () => {
  expect(parseCreateAiSkillRequest(VALID_SKILL)).toEqual(VALID_SKILL);
  expect(parseCreateAiSkillRequest({
    slug: "minimal-skill",
    title: "Minimal",
    description: "d",
    contentMd: "c",
  })).toEqual({
    slug: "minimal-skill",
    title: "Minimal",
    description: "d",
    contentMd: "c",
    triggers: [],
    allowedTools: [],
    enabled: true,
  });
});

test("parseCreateAiSkillRequest rejects invalid slugs (negative)", () => {
  for (const slug of ["", "-lead", "UPPER", "has space", "a", "x".repeat(65), "under_score", "sl/ash", 42]) {
    const bad = { ...VALID_SKILL, slug };
    expect(parseCreateAiSkillRequest(bad)).toBeNull();
  }
  for (const slug of ["ab", "a1", "x".repeat(64), "triage-oom-2"]) {
    expect(parseCreateAiSkillRequest({ ...VALID_SKILL, slug })).not.toBeNull();
  }
});

test("parseCreateAiSkillRequest rejects oversized fields, unknown keys and non-allowlisted tools (negative)", () => {
  for (const bad of [
    null,
    [],
    {},
    { ...VALID_SKILL, unknown: true },
    { title: "t", description: "d", contentMd: "c" }, // missing slug
    { slug: "ok-slug", title: "t", description: "d" }, // missing contentMd
    { ...VALID_SKILL, title: "" },
    { ...VALID_SKILL, title: "t".repeat(121) },
    { ...VALID_SKILL, description: "" },
    { ...VALID_SKILL, description: "d".repeat(301) },
    { ...VALID_SKILL, contentMd: "" },
    { ...VALID_SKILL, contentMd: "c".repeat(16001) },
    { ...VALID_SKILL, contentMd: 5 },
    { ...VALID_SKILL, triggers: "disk" },
    { ...VALID_SKILL, triggers: Array.from({ length: 21 }, (_, i) => `t${i}`) },
    { ...VALID_SKILL, triggers: ["x".repeat(61)] },
    { ...VALID_SKILL, triggers: ["dup", "dup"] },
    { ...VALID_SKILL, triggers: [42] },
    { ...VALID_SKILL, allowedTools: ["execute_shell"] },
    { ...VALID_SKILL, allowedTools: ["list_hosts", "rm -rf /"] },
    { ...VALID_SKILL, allowedTools: ["LIST_HOSTS"] },
    { ...VALID_SKILL, allowedTools: Array.from({ length: 21 }, (_, i) => CHAT_DB_READ_TOOLS[i % CHAT_DB_READ_TOOLS.length]) },
    { ...VALID_SKILL, allowedTools: "list_hosts" },
    { ...VALID_SKILL, allowedTools: ["list_hosts", "list_hosts"] },
    { ...VALID_SKILL, enabled: "yes" },
  ]) {
    expect(parseCreateAiSkillRequest(bad)).toBeNull();
  }
  // Boundary values that must pass.
  expect(parseCreateAiSkillRequest({ ...VALID_SKILL, title: "t".repeat(120), description: "d".repeat(300), contentMd: "c".repeat(16000) })).not.toBeNull();
  expect(parseCreateAiSkillRequest({ ...VALID_SKILL, triggers: Array.from({ length: 20 }, (_, i) => `t${i}`) })).not.toBeNull();
  expect(parseCreateAiSkillRequest({ ...VALID_SKILL, allowedTools: [...CHAT_READ_ONLY_TOOLS] })).not.toBeNull();
});

test("parseUpdateAiSkillRequest accepts partial updates and rejects empty/unknown/malformed (negative)", () => {
  expect(parseUpdateAiSkillRequest({ enabled: false })).toEqual({ enabled: false });
  expect(parseUpdateAiSkillRequest({ title: "New title" })).toEqual({ title: "New title" });
  expect(parseUpdateAiSkillRequest({ slug: "new-slug-2", allowedTools: ["get_recent_drift"] })).toEqual({
    slug: "new-slug-2",
    allowedTools: ["get_recent_drift"],
  });
  for (const bad of [
    null,
    {},
    [],
    { unknown: 1 },
    { slug: "BAD SLUG" },
    { title: "" },
    { contentMd: "c".repeat(16001) },
    { allowedTools: ["sudo"] },
    { enabled: 1 },
    { triggers: ["ok", "x".repeat(61)] },
  ]) {
    expect(parseUpdateAiSkillRequest(bad)).toBeNull();
  }
});

// ---------------------------------------------------------------------------
// Chat thread / message parsers
// ---------------------------------------------------------------------------

test("parseCreateChatThreadRequest accepts valid threads including allowLiveAgentChecks", () => {
  expect(parseCreateChatThreadRequest({ title: "Why is web down?" })).toEqual({ title: "Why is web down?" });
  const full = {
    title: "OOM on db-1",
    hostId: "00000000-0000-4000-8000-000000000001",
    incidentId: "00000000-0000-4000-8000-000000000002",
    providerId: "00000000-0000-4000-8000-000000000003",
    model: "gpt-4.1-mini",
    allowLiveAgentChecks: true,
  };
  expect(parseCreateChatThreadRequest(full)).toEqual(full);
  expect(parseCreateChatThreadRequest({ title: "t", hostId: null, model: null })).toEqual({
    title: "t",
    hostId: null,
    model: null,
  });
  expect(parseCreateChatThreadRequest({ title: "t", allowLiveAgentChecks: false })).toEqual({
    title: "t",
    allowLiveAgentChecks: false,
  });
});

test("parseCreateChatThreadRequest rejects malformed input (negative)", () => {
  for (const bad of [
    null,
    {},
    { hostId: "00000000-0000-4000-8000-000000000001" }, // missing title
    { title: "" },
    { title: "t".repeat(201) },
    { title: "t", hostId: "not-a-uuid" },
    { title: "t", incidentId: 42 },
    { title: "t", providerId: "00000000-0000-4000-8000-00000000000" },
    { title: "t", model: "m".repeat(201) },
    { title: "t", model: "   " },
    { title: "t", allowLiveAgentChecks: "yes" },
    { title: "t", extra: true },
  ]) {
    expect(parseCreateChatThreadRequest(bad)).toBeNull();
  }
});

test("parseUpdateChatThreadRequest accepts valid partial updates", () => {
  expect(parseUpdateChatThreadRequest({ title: "Renamed" })).toEqual({ title: "Renamed" });
  expect(parseUpdateChatThreadRequest({ allowLiveAgentChecks: true })).toEqual({ allowLiveAgentChecks: true });
  expect(parseUpdateChatThreadRequest({ allowLiveAgentChecks: false })).toEqual({ allowLiveAgentChecks: false });
  expect(parseUpdateChatThreadRequest({ providerId: "00000000-0000-4000-8000-000000000003" })).toEqual({
    providerId: "00000000-0000-4000-8000-000000000003",
  });
  // null clears the pinned provider / model.
  expect(parseUpdateChatThreadRequest({ providerId: null, model: null })).toEqual({ providerId: null, model: null });
  expect(parseUpdateChatThreadRequest({ model: "gpt-4.1-mini" })).toEqual({ model: "gpt-4.1-mini" });
  // providerId is lowercased for storage consistency.
  expect(parseUpdateChatThreadRequest({ providerId: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" })).toEqual({
    providerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  });
});

test("parseUpdateChatThreadRequest rejects empty bodies, unknown keys and out-of-bounds values (negative)", () => {
  for (const bad of [
    null,
    {},
    [],
    { title: "" },
    { title: "t".repeat(201) },
    { allowLiveAgentChecks: "yes" },
    { allowLiveAgentChecks: 1 },
    { providerId: "not-a-uuid" },
    { providerId: 42 },
    { model: "" },
    { model: "   " },
    { model: "m".repeat(201) },
    { hostId: "00000000-0000-4000-8000-000000000001" }, // not a patchable field
    { incidentId: "00000000-0000-4000-8000-000000000002" },
    { title: "ok", extra: true },
  ]) {
    expect(parseUpdateChatThreadRequest(bad)).toBeNull();
  }
});

test("parseSendChatMessageRequest enforces content 1..4000 and rejects unknown keys (negative)", () => {
  expect(parseSendChatMessageRequest({ content: "hello" })).toEqual({ content: "hello" });
  expect(parseSendChatMessageRequest({ content: "x".repeat(4000) })).toEqual({ content: "x".repeat(4000) });
  for (const bad of [
    null,
    {},
    [],
    { content: "" },
    { content: "   " },
    { content: "x".repeat(4001) },
    { content: 42 },
    { content: "ok", extra: "no" },
    { text: "ok" },
  ]) {
    expect(parseSendChatMessageRequest(bad)).toBeNull();
  }
});
