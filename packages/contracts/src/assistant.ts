/**
 * Phase 1 AI Assistant contracts: persona settings, the skill registry, chat
 * threads/messages and the read-only tool allowlist the assistant may call.
 *
 * Safety invariants (mirrors AGENTS.md):
 * - There is NO generic remote shell execution tool. Chat tools are strictly the
 *   enumerated, read-only DB read tools below plus the agent diagnostic allowlist.
 * - Every request parser is strict: unknown keys are rejected and all strings/counts
 *   are bounded, so oversized or smuggled fields never reach the database.
 * - `allowedTools` on a skill may only name tools from {@link CHAT_READ_ONLY_TOOLS}.
 */

import { ALLOWED_TOOLS } from "./diagnostic-tools";

/**
 * Read-only Hub database tools the assistant chat may invoke. These only read the
 * monitoring read model (hosts, telemetry, signals, alerts, drift, incident memory);
 * they never execute anything on an agent.
 */
export const CHAT_DB_READ_TOOLS = [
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
] as const;

/** Union of assistant chat DB read tool names. */
export type ChatDbReadTool = (typeof CHAT_DB_READ_TOOLS)[number];

/**
 * Full read-only allowlist for assistant tool use: the chat DB read tools plus the
 * existing agent diagnostic allowlist (still read-only). Used to validate skill
 * `allowedTools`; anything outside this set is rejected.
 */
export const CHAT_READ_ONLY_TOOLS = [...CHAT_DB_READ_TOOLS, ...ALLOWED_TOOLS] as const;

/** Union of every tool name the assistant may ever be allowed to call. */
export type ChatReadOnlyTool = (typeof CHAT_READ_ONLY_TOOLS)[number];

/** True only for tool names inside {@link CHAT_READ_ONLY_TOOLS}. */
export function isChatReadOnlyTool(value: unknown): value is ChatReadOnlyTool {
  return typeof value === "string" && (CHAT_READ_ONLY_TOOLS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Persona
// ---------------------------------------------------------------------------

/** Persisted assistant persona (Postgres `ai_persona_settings` singleton, migration 023). */
export type AiPersonaSettings = {
  displayName: string;
  personaPrompt: string;
  fleetContextMd: string;
  maxToolSteps: number;
  revision: number;
  updatedBy: string;
  updatedAt: string;
};

/** Admin-supplied persona update; at least one field must be present. */
export type UpdateAiPersonaRequest = {
  displayName?: string;
  personaPrompt?: string;
  fleetContextMd?: string;
  maxToolSteps?: number;
};

export const PERSONA_DISPLAY_NAME_MAX = 80;
export const PERSONA_PROMPT_MAX = 4000;
export const FLEET_CONTEXT_MD_MAX = 16000;
export const MAX_TOOL_STEPS_MIN = 1;
export const MAX_TOOL_STEPS_MAX = 6;

const PERSONA_FIELDS = ["displayName", "personaPrompt", "fleetContextMd", "maxToolSteps"] as const;

/**
 * Strict persona update parser: known keys only, at least one field,
 * `displayName` 1..80, `personaPrompt` 1..4000, `fleetContextMd` 0..16000,
 * `maxToolSteps` a safe integer 1..6. Returns null on any violation.
 */
export function parseUpdateAiPersonaRequest(value: unknown): UpdateAiPersonaRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !(PERSONA_FIELDS as readonly string[]).includes(key))) return null;
  const result: UpdateAiPersonaRequest = {};
  if (Object.hasOwn(value, "displayName")) {
    const parsed = boundedString(value.displayName, 1, PERSONA_DISPLAY_NAME_MAX);
    if (parsed === null) return null;
    result.displayName = parsed;
  }
  if (Object.hasOwn(value, "personaPrompt")) {
    const parsed = boundedString(value.personaPrompt, 1, PERSONA_PROMPT_MAX);
    if (parsed === null) return null;
    result.personaPrompt = parsed;
  }
  if (Object.hasOwn(value, "fleetContextMd")) {
    if (typeof value.fleetContextMd !== "string" || value.fleetContextMd.length > FLEET_CONTEXT_MD_MAX) return null;
    result.fleetContextMd = value.fleetContextMd;
  }
  if (Object.hasOwn(value, "maxToolSteps")) {
    const steps = value.maxToolSteps;
    if (typeof steps !== "number" || !Number.isSafeInteger(steps) || steps < MAX_TOOL_STEPS_MIN || steps > MAX_TOOL_STEPS_MAX) {
      return null;
    }
    result.maxToolSteps = steps;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

/** Persisted skill row (Postgres `ai_skills`, migration 023). */
export type AiSkill = {
  id: string;
  slug: string;
  title: string;
  description: string;
  triggers: string[];
  contentMd: string;
  allowedTools: string[];
  source: "builtin" | "custom";
  enabled: boolean;
  revision: number;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
};

/** Skill listing entry without the (potentially large) Markdown body. */
export type AiSkillSummary = Omit<AiSkill, "contentMd">;

export type CreateAiSkillRequest = {
  slug: string;
  title: string;
  description: string;
  triggers: string[];
  contentMd: string;
  allowedTools: string[];
  enabled: boolean;
};

export type UpdateAiSkillRequest = {
  slug?: string;
  title?: string;
  description?: string;
  triggers?: string[];
  contentMd?: string;
  allowedTools?: string[];
  enabled?: boolean;
};

export const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const SKILL_TITLE_MAX = 120;
export const SKILL_DESCRIPTION_MAX = 300;
export const SKILL_TRIGGERS_MAX = 20;
export const SKILL_TRIGGER_MAX = 60;
export const SKILL_CONTENT_MD_MAX = 16000;
export const SKILL_ALLOWED_TOOLS_MAX = 20;

const SKILL_FIELDS = ["slug", "title", "description", "triggers", "contentMd", "allowedTools", "enabled"] as const;

function parseSlug(value: unknown): string | null {
  if (typeof value !== "string" || !SKILL_SLUG_PATTERN.test(value)) return null;
  return value;
}

function parseTriggers(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > SKILL_TRIGGERS_MAX) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed.length || trimmed.length > SKILL_TRIGGER_MAX) return null;
    if (out.includes(trimmed)) return null;
    out.push(trimmed);
  }
  return out;
}

function parseAllowedTools(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > SKILL_ALLOWED_TOOLS_MAX) return null;
  const out: string[] = [];
  for (const item of value) {
    if (!isChatReadOnlyTool(item)) return null;
    if (out.includes(item)) return null;
    out.push(item);
  }
  return out;
}

function parseSkillFields(value: Record<string, unknown>, out: UpdateAiSkillRequest): boolean {
  if (Object.hasOwn(value, "slug")) {
    const parsed = parseSlug(value.slug);
    if (parsed === null) return false;
    out.slug = parsed;
  }
  if (Object.hasOwn(value, "title")) {
    const parsed = boundedString(value.title, 1, SKILL_TITLE_MAX);
    if (parsed === null) return false;
    out.title = parsed;
  }
  if (Object.hasOwn(value, "description")) {
    const parsed = boundedString(value.description, 1, SKILL_DESCRIPTION_MAX);
    if (parsed === null) return false;
    out.description = parsed;
  }
  if (Object.hasOwn(value, "triggers")) {
    const parsed = parseTriggers(value.triggers);
    if (parsed === null) return false;
    out.triggers = parsed;
  }
  if (Object.hasOwn(value, "contentMd")) {
    const parsed = boundedString(value.contentMd, 1, SKILL_CONTENT_MD_MAX);
    if (parsed === null) return false;
    out.contentMd = parsed;
  }
  if (Object.hasOwn(value, "allowedTools")) {
    const parsed = parseAllowedTools(value.allowedTools);
    if (parsed === null) return false;
    out.allowedTools = parsed;
  }
  if (Object.hasOwn(value, "enabled")) {
    if (typeof value.enabled !== "boolean") return false;
    out.enabled = value.enabled;
  }
  return true;
}

/**
 * Strict skill create parser: known keys only; `slug` must match
 * `^[a-z0-9][a-z0-9-]{1,63}$`, `title` 1..120, `description` 1..300, `triggers`
 * at most 20 unique items of at most 60 chars, `contentMd` 1..16000, `allowedTools`
 * at most 20 entries and every entry must be in {@link CHAT_READ_ONLY_TOOLS}.
 * `triggers`/`allowedTools`/`enabled` are optional and default to `[]`/`[]`/`true`.
 */
export function parseCreateAiSkillRequest(value: unknown): CreateAiSkillRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !(SKILL_FIELDS as readonly string[]).includes(key))) return null;
  if (!Object.hasOwn(value, "slug") || !Object.hasOwn(value, "title") ||
      !Object.hasOwn(value, "description") || !Object.hasOwn(value, "contentMd")) return null;
  const out: UpdateAiSkillRequest = {};
  if (!parseSkillFields(value, out)) return null;
  return {
    slug: out.slug!,
    title: out.title!,
    description: out.description!,
    contentMd: out.contentMd!,
    triggers: out.triggers ?? [],
    allowedTools: out.allowedTools ?? [],
    enabled: out.enabled ?? true,
  };
}

/**
 * Strict skill patch parser: same field rules as create, but every field is
 * optional and at least one must be present. Returns null on any violation.
 */
export function parseUpdateAiSkillRequest(value: unknown): UpdateAiSkillRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !(SKILL_FIELDS as readonly string[]).includes(key))) return null;
  const out: UpdateAiSkillRequest = {};
  if (!parseSkillFields(value, out)) return null;
  return out;
}

// ---------------------------------------------------------------------------
// Chat threads & messages
// ---------------------------------------------------------------------------

/** Persisted chat thread (Postgres `ai_chat_threads`, migration 023). */
export type ChatThread = {
  id: string;
  title: string;
  hostId: string | null;
  incidentId: string | null;
  providerId: string | null;
  model: string | null;
  allowLiveAgentChecks: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

/** A citation attached to an assistant message, pointing at fleet evidence. */
export type ChatCitation = {
  kind: "host" | "incident" | "memory" | "alert" | "drift" | "skill" | "tool" | "evidence" | "security_event";
  id: string;
  label?: string;
};

/** Persisted chat message (Postgres `ai_chat_messages`, migration 023). */
export type ChatMessage = {
  id: string;
  threadId: string;
  role: "user" | "assistant";
  content: string;
  toolTrace: unknown[] | null;
  skillsUsed: string[] | null;
  citations: ChatCitation[] | null;
  usage: Record<string, number> | null;
  createdAt: string;
};

/**
 * One server-sent event on the assistant chat stream (Phase 2C wire format),
 * serialized as `event: <type>\ndata: <json>\n\n`. Every event carries the
 * `threadId`/`messageId` pair so the client can correlate the stream with the
 * persisted rows; `error` may omit them only when the failure happened before an
 * assistant message id was minted. Event payloads are non-secret: tool results
 * carry only the ok flag, a short summary and an error code — never raw output.
 */
export type ChatSseEvent =
  | { type: "status"; threadId: string; messageId: string; status: "started" | "tool_running" }
  | { type: "tool_start"; threadId: string; messageId: string; tool: string; input: Record<string, unknown> }
  | { type: "tool_result"; threadId: string; messageId: string; tool: string; ok: boolean; summary: string; errorCode?: string }
  | { type: "delta"; threadId: string; messageId: string; content: string }
  | { type: "citations"; threadId: string; messageId: string; citations: ChatCitation[] }
  | { type: "done"; threadId: string; messageId: string; stopReason: string; usage: Record<string, number> | null }
  | { type: "error"; threadId?: string; messageId?: string; code: string; message: string };

export type CreateChatThreadRequest = {
  title: string;
  hostId?: string | null;
  incidentId?: string | null;
  providerId?: string | null;
  model?: string | null;
  allowLiveAgentChecks?: boolean;
};

export type UpdateChatThreadRequest = {
  title?: string;
  allowLiveAgentChecks?: boolean;
  providerId?: string | null;
  model?: string | null;
};

export type SendChatMessageRequest = {
  content: string;
};

export const CHAT_THREAD_TITLE_MAX = 200;
export const CHAT_MODEL_MAX = 200;
export const CHAT_MESSAGE_CONTENT_MAX = 4000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_THREAD_FIELDS = ["title", "hostId", "incidentId", "providerId", "model", "allowLiveAgentChecks"] as const;

/**
 * Strict chat-thread create parser: known keys only, `title` 1..200, optional
 * UUID `hostId`/`incidentId`/`providerId` (or null), optional `model` ≤200 chars
 * and optional boolean `allowLiveAgentChecks` (live agent checks stay opt-in and
 * default to false). Returns null on any violation.
 */
export function parseCreateChatThreadRequest(value: unknown): CreateChatThreadRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || !Object.hasOwn(value, "title") || keys.some((key) => !(CHAT_THREAD_FIELDS as readonly string[]).includes(key))) {
    return null;
  }
  const title = boundedString(value.title, 1, CHAT_THREAD_TITLE_MAX);
  if (title === null) return null;
  const out: CreateChatThreadRequest = { title };
  for (const key of ["hostId", "incidentId", "providerId"] as const) {
    if (!Object.hasOwn(value, key)) continue;
    const item = value[key];
    if (item !== null && (typeof item !== "string" || !UUID_PATTERN.test(item))) return null;
    out[key] = item;
  }
  if (Object.hasOwn(value, "model")) {
    const item = value.model;
    if (item !== null && (typeof item !== "string" || !item.trim().length || item.length > CHAT_MODEL_MAX)) return null;
    out.model = item === null ? null : item.trim();
  }
  if (Object.hasOwn(value, "allowLiveAgentChecks")) {
    if (typeof value.allowLiveAgentChecks !== "boolean") return null;
    out.allowLiveAgentChecks = value.allowLiveAgentChecks;
  }
  return out;
}

const CHAT_THREAD_UPDATE_FIELDS = ["title", "allowLiveAgentChecks", "providerId", "model"] as const;

/**
 * Strict chat-thread patch parser: known keys only, at least one field present.
 * `title` 1..200 when present, `allowLiveAgentChecks` boolean, `providerId`
 * a UUID or null (clears the pinned provider), `model` ≤200 chars or null
 * (falls back to the provider default model). Returns null on any violation.
 */
export function parseUpdateChatThreadRequest(value: unknown): UpdateChatThreadRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !(CHAT_THREAD_UPDATE_FIELDS as readonly string[]).includes(key))) return null;
  const out: UpdateChatThreadRequest = {};
  if (Object.hasOwn(value, "title")) {
    const title = boundedString(value.title, 1, CHAT_THREAD_TITLE_MAX);
    if (title === null) return null;
    out.title = title;
  }
  if (Object.hasOwn(value, "allowLiveAgentChecks")) {
    if (typeof value.allowLiveAgentChecks !== "boolean") return null;
    out.allowLiveAgentChecks = value.allowLiveAgentChecks;
  }
  if (Object.hasOwn(value, "providerId")) {
    const item = value.providerId;
    if (item !== null && (typeof item !== "string" || !UUID_PATTERN.test(item))) return null;
    out.providerId = item === null ? null : item.toLowerCase();
  }
  if (Object.hasOwn(value, "model")) {
    const item = value.model;
    if (item !== null && (typeof item !== "string" || !item.trim().length || item.length > CHAT_MODEL_MAX)) return null;
    out.model = item === null ? null : item.trim();
  }
  return out;
}

/**
 * Strict chat-message parser: exactly one known key, `content` 1..4000 chars.
 * Returns null on any violation.
 */
export function parseSendChatMessageRequest(value: unknown): SendChatMessageRequest | null {
  if (!requestObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "content") return null;
  const content = boundedString(value.content, 1, CHAT_MESSAGE_CONTENT_MAX);
  if (content === null) return null;
  return { content };
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

function requestObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Non-empty trimmed string within [min, max], or null. */
function boundedString(value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= min && trimmed.length <= max ? trimmed : null;
}
