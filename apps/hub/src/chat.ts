import type { SQL } from "bun";
import {
  PRIVACY_CONSENT_REQUIRED,
  parseCreateChatThreadRequest,
  parseSendChatMessageRequest,
  parseUpdateChatThreadRequest,
  type ChatCitation,
  type ChatMessage,
  type ChatSseEvent,
  type ChatThread,
  type CreateChatThreadRequest,
  type DiagnosticTool,
  type PrivacyConsentSettings,
  type SendChatMessageRequest,
  type UpdateChatThreadRequest,
} from "@opspilot/contracts";
import {
  buildAssistantSystemPrompt,
  formatUntrustedToolResult,
  redact,
  redactText,
  streamChatTurn,
  type ChatStreamDelta,
  type ChatToolCall,
  type ChatTurnMessage,
  type ProviderConnection,
  type StreamChatTurnInput,
  type StreamChatTurnOptions,
} from "@opspilot/ai";
import { decryptProviderKey, ProviderCredentialError, readProviderMasterKey } from "@opspilot/ai/credentials";
import { ProviderError } from "@opspilot/ai/provider-http";
import { executeChatTool, getToolDefinitionsForThread, type ChatToolContext, type ChatToolResult } from "./chat-tools";
import { aiOrigin, apiError, j, parseJsonBody, urlUUID } from "./http";
import { PrivacyConsentError, requirePrivacyConsent } from "./privacy";
import { getPersona, listSkills } from "./skills";

/**
 * Phase 2C AI Assistant: Hub chat threads API + SSE streaming orchestrator.
 *
 * Safety invariants (mirrors AGENTS.md / docs/AI-DESIGN.md):
 * - There is NO generic remote shell execution tool: the model may only call the
 *   enumerated read-only tools from Phase 2B (`getToolDefinitionsForThread` /
 *   `executeChatTool` reject everything else, including `exec_shell`).
 * - Fail closed before ANY outbound LLM call: the exact ALLOWED_ORIGIN is required
 *   and `requirePrivacyConsent(db, "assistant_chat")` must pass (persisted
 *   `ai_egress_consent_granted = TRUE`), otherwise the route returns a JSON
 *   `403 { code: "privacy_consent_required" }` and an audited `privacy.egress_blocked`
 *   event — before the SSE stream starts and before the provider is resolved.
 * - Provider credentials stay server-side: the API key is decrypted in memory from
 *   the AES-256-GCM envelope via the master key and only ever appears in request
 *   headers to the provider; it is never written to the DB, SSE or audit events.
 * - Every tool output fed back to the LLM goes through `formatUntrustedToolResult`
 *   (redacted + `BEGIN/END UNTRUSTED INPUT` framing), and the final assistant text
 *   is redacted again before persistence.
 * - The tool loop is bounded: at most `min(persona.maxToolSteps, 6)` tool steps and
 *   a 60-second total turn deadline; the SSE stream itself is bounded per turn.
 * - Abort-safe: `signal.aborted` is checked before every tool execution and before
 *   persisting the final assistant message; an aborted turn persists nothing, emits no
 *   `assistant.chat.completed`, and writes a best-effort non-secret
 *   `assistant.chat.aborted` audit event instead.
 * - User message content is redacted (secret layers always, PII layers when the
 *   workspace opted into `redact_pii`) BEFORE it is persisted to `ai_chat_messages`
 *   and before it enters any LLM prompt.
 * - Cumulative tool output fed back to the model in one turn is capped at
 *   `CHAT_TURN_MAX_TOOL_OUTPUT_CHARS`; once the remaining budget drops below
 *   `CHAT_TURN_TOOL_OUTPUT_MIN_STEP_CHARS` each result is capped to the remainder,
 *   and at zero a concise omission notice is inserted instead of raw output.
 * - One streaming turn per thread: a concurrent `POST .../messages` on a thread that
 *   is already streaming is rejected with `409 thread_busy` (in-flight set, always
 *   released in `finally`).
 * - Tool calls returned in a single model step run with bounded concurrency
 *   (`CHAT_TOOL_MAX_CONCURRENCY`); their results are consumed in deterministic
 *   `calls` order for the message list, tool trace, skills and citations.
 * - Like privacy.ts/skills.ts every function takes an explicit SQL executor; the
 *   `streamTurn` and `runAgentDiagnostic` dependencies are injectable for tests.
 */

// ---------------------------------------------------------------------------
// Types & bounds
// ---------------------------------------------------------------------------

/** Injectable streaming-turn dependency; production default is `streamChatTurn` from @opspilot/ai. */
export type StreamTurnFn = (
  conn: ProviderConnection,
  input: StreamChatTurnInput,
  opts?: StreamChatTurnOptions,
) => AsyncGenerator<ChatStreamDelta>;

/** Injectable live agent diagnostic dispatcher (wired to the agent WS dispatcher in index.ts). */
export type RunAgentDiagnosticFn = (
  hostId: string,
  tool: DiagnosticTool,
  service?: string,
) => Promise<{ ok: boolean; content: string }>;

export type ChatRouteDeps = {
  streamTurn?: StreamTurnFn;
  runAgentDiagnostic?: RunAgentDiagnosticFn;
  /** Test-only override for reading the provider master key. */
  readMasterKey?: (env: Record<string, string | undefined>) => Uint8Array | null;
};

/** Max threads returned by GET /api/chat/threads. */
export const CHAT_THREADS_LIST_MAX = 50;
/** Default threads page size. */
export const CHAT_THREADS_LIST_DEFAULT = 20;
/** Max messages returned by GET /api/chat/threads/:id. */
export const CHAT_MESSAGES_LIMIT_MAX = 200;
/** Sliding history window: last N messages ... */
export const CHAT_HISTORY_WINDOW = 12;
/** ... bounded to about this many chars of prior content. */
export const CHAT_HISTORY_MAX_CHARS = 24_000;
/** Total deadline for one chat turn (all tool steps + streaming). */
export const CHAT_TURN_DEADLINE_MS = 60_000;
/** Hard cap on tool steps per turn, independent of the persona setting. */
export const HARD_MAX_TOOL_STEPS = 6;
/** Cap for the tool_start input preview sent over SSE. */
const TOOL_INPUT_PREVIEW_MAX_CHARS = 4_000;
/** Cumulative cap on tool-output chars fed back to the model within one turn. */
export const CHAT_TURN_MAX_TOOL_OUTPUT_CHARS = 32_000;
/**
 * Once the remaining per-turn tool-output budget drops below this many chars, each
 * remaining tool result is capped to the remainder instead of the default cap, so
 * multi-step tool loops cannot balloon the prompt or blow the context window.
 */
export const CHAT_TURN_TOOL_OUTPUT_MIN_STEP_CHARS = 8_000;
/** Max tool calls executing concurrently within a single model step. */
export const CHAT_TOOL_MAX_CONCURRENCY = 4;

/**
 * Thread ids with a chat turn currently streaming. One turn per thread: a concurrent
 * `POST /api/chat/threads/:id/messages` on a busy thread is rejected with
 * `409 thread_busy`. Always released in a `finally` (abort, error and stream cancel
 * included).
 */
const inFlightThreadTurns = new Set<string>();

type ToolTraceEntry = {
  tool: string;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
  summary: string;
};

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

type ThreadRow = {
  id: string;
  title: string;
  host_id: string | null;
  incident_id: string | null;
  provider_id: string | null;
  model: string | null;
  allow_live_agent_checks: boolean;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
};

type MessageRow = {
  id: string;
  thread_id: string;
  role: "user" | "assistant";
  content: string;
  tool_trace_json: unknown;
  skills_used_json: unknown;
  citations_json: unknown;
  usage_json: unknown;
  created_at: Date | string;
};

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function rowToThread(row: ThreadRow): ChatThread {
  return {
    id: row.id,
    title: row.title,
    hostId: row.host_id,
    incidentId: row.incident_id,
    providerId: row.provider_id,
    model: row.model,
    allowLiveAgentChecks: row.allow_live_agent_checks === true,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function rowToMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    role: row.role,
    content: row.content,
    toolTrace: (row.tool_trace_json ?? null) as unknown[] | null,
    skillsUsed: (row.skills_used_json ?? null) as string[] | null,
    citations: (row.citations_json ?? null) as ChatCitation[] | null,
    usage: (row.usage_json ?? null) as Record<string, number> | null,
    createdAt: toIso(row.created_at),
  };
}

async function auditEvent(executor: SQL, action: string, targetId: string | null, data: object): Promise<void> {
  await executor`INSERT INTO audit_events(action,target_id,data) VALUES(${action},${targetId},${data}::jsonb)`;
}

// ---------------------------------------------------------------------------
// Explicit-executor CRUD (unit/integration-testable, no module-level DB import)
// ---------------------------------------------------------------------------

/** Lists threads newest first, at most `limit` (≤ CHAT_THREADS_LIST_MAX). */
export async function listChatThreads(executor: SQL, limit: number): Promise<ChatThread[]> {
  const rows = await executor<ThreadRow[]>`
    SELECT id,title,host_id,incident_id,provider_id,model,allow_live_agent_checks,created_by,created_at,updated_at
    FROM ai_chat_threads ORDER BY updated_at DESC, id DESC LIMIT ${limit}`;
  return rows.map(rowToThread);
}

/** Creates a thread (live agent checks default to FALSE) with its audit event in one transaction. */
export async function createChatThread(
  executor: SQL,
  req: CreateChatThreadRequest,
  actor = "admin",
): Promise<ChatThread> {
  return await executor.begin(async (tx) => {
    const [row] = await tx<ThreadRow[]>`
      INSERT INTO ai_chat_threads(title,host_id,incident_id,provider_id,model,allow_live_agent_checks,created_by)
      VALUES(${req.title},${req.hostId ?? null},${req.incidentId ?? null},${req.providerId ?? null},${req.model ?? null},${req.allowLiveAgentChecks ?? false},${actor})
      RETURNING id,title,host_id,incident_id,provider_id,model,allow_live_agent_checks,created_by,created_at,updated_at`;
    await auditEvent(tx, "assistant.chat_thread_created", row.id, {
      title: row.title,
      allowLiveAgentChecks: row.allow_live_agent_checks,
      providerId: row.provider_id,
      model: row.model,
      createdBy: actor,
    });
    return rowToThread(row);
  });
}

/** Reads one thread; null when absent. */
export async function getChatThread(executor: SQL, id: string): Promise<ChatThread | null> {
  const rows = await executor<ThreadRow[]>`
    SELECT id,title,host_id,incident_id,provider_id,model,allow_live_agent_checks,created_by,created_at,updated_at
    FROM ai_chat_threads WHERE id=${id} LIMIT 1`;
  return rows[0] ? rowToThread(rows[0]) : null;
}

/** Lists one thread's messages oldest first, at most `limit` (≤ CHAT_MESSAGES_LIMIT_MAX). */
export async function listChatThreadMessages(executor: SQL, threadId: string, limit: number): Promise<ChatMessage[]> {
  const rows = await executor<MessageRow[]>`
    SELECT id,thread_id,role,content,tool_trace_json,skills_used_json,citations_json,usage_json,created_at
    FROM ai_chat_messages WHERE thread_id=${threadId}
    ORDER BY created_at ASC, id ASC LIMIT ${limit}`;
  return rows.map(rowToMessage);
}

export type UpdateChatThreadResult = { ok: true; thread: ChatThread } | { ok: false; notFound: true };

/** Applies a validated thread patch and audits the changed field names (never values). */
export async function updateChatThread(
  executor: SQL,
  id: string,
  update: UpdateChatThreadRequest,
  actor = "admin",
): Promise<UpdateChatThreadResult> {
  return await executor.begin(async (tx) => {
    const [current] = await tx<ThreadRow[]>`SELECT * FROM ai_chat_threads WHERE id=${id} FOR UPDATE`;
    if (!current) return { ok: false, notFound: true } as const;
    const title = update.title ?? current.title;
    const allowLiveAgentChecks = update.allowLiveAgentChecks ?? current.allow_live_agent_checks;
    const providerId = update.providerId !== undefined ? update.providerId : current.provider_id;
    const model = update.model !== undefined ? update.model : current.model;
    const changedFields = [
      ...(update.title !== undefined && update.title !== current.title ? ["title"] : []),
      ...(update.allowLiveAgentChecks !== undefined && update.allowLiveAgentChecks !== current.allow_live_agent_checks ? ["allowLiveAgentChecks"] : []),
      ...(update.providerId !== undefined && update.providerId !== current.provider_id ? ["providerId"] : []),
      ...(update.model !== undefined && update.model !== current.model ? ["model"] : []),
    ];
    const [row] = await tx<ThreadRow[]>`
      UPDATE ai_chat_threads SET title=${title},allow_live_agent_checks=${allowLiveAgentChecks},provider_id=${providerId},model=${model},updated_at=NOW()
      WHERE id=${id}
      RETURNING id,title,host_id,incident_id,provider_id,model,allow_live_agent_checks,created_by,created_at,updated_at`;
    await auditEvent(tx, "assistant.chat_thread_updated", id, {
      changedFields,
      allowLiveAgentChecks: row.allow_live_agent_checks,
      providerId: row.provider_id,
      model: row.model,
      updatedBy: actor,
    });
    return { ok: true, thread: rowToThread(row) } as const;
  });
}

/** Deletes a thread; messages cascade. Returns false when the thread did not exist. */
export async function deleteChatThread(executor: SQL, id: string, actor = "admin"): Promise<boolean> {
  return await executor.begin(async (tx) => {
    const rows = await tx<{ id: string }[]>`DELETE FROM ai_chat_threads WHERE id=${id} RETURNING id`;
    if (!rows.length) return false;
    await auditEvent(tx, "assistant.chat_thread_deleted", id, { deletedBy: actor });
    return true;
  });
}

export type AppendChatMessageInput = {
  threadId: string;
  role: "user" | "assistant";
  content: string;
  toolTrace?: unknown[] | null;
  skillsUsed?: string[] | null;
  citations?: ChatCitation[] | null;
  usage?: Record<string, number> | null;
};

/** Persists one chat message row. */
export async function appendChatMessage(executor: SQL, msg: AppendChatMessageInput): Promise<ChatMessage> {
  const [row] = await executor<MessageRow[]>`
    INSERT INTO ai_chat_messages(thread_id,role,content,tool_trace_json,skills_used_json,citations_json,usage_json)
    VALUES(${msg.threadId},${msg.role},${msg.content},${msg.toolTrace ?? null}::jsonb,${msg.skillsUsed ?? null}::jsonb,${msg.citations ?? null}::jsonb,${msg.usage ?? null}::jsonb)
    RETURNING id,thread_id,role,content,tool_trace_json,skills_used_json,citations_json,usage_json,created_at`;
  return rowToMessage(row);
}

// ---------------------------------------------------------------------------
// Provider resolution (BYOK, server-side credentials)
// ---------------------------------------------------------------------------

type ProviderRow = {
  id: string;
  protocol: "openai-compatible" | "anthropic" | "gemini";
  base_url: string;
  default_model: string;
  enabled: boolean;
  api_key_ciphertext: string;
};

type ResolvedProvider =
  | { ok: true; conn: ProviderConnection; model: string }
  | { ok: false; response: Response };

/**
 * Resolves the thread's pinned enabled provider, or the default (oldest) enabled
 * provider when the thread pins none, and decrypts its key in memory. Fails cleanly
 * with 400/409 when no provider is available, the pinned one is gone/disabled, or
 * the master key cannot open the envelope. The API key never leaves this function's
 * `conn` (headers-only use inside the provider adapters).
 */
async function resolveChatProvider(db: SQL, thread: ChatThread, masterKey: Uint8Array): Promise<ResolvedProvider> {
  let providerId = thread.providerId;
  if (!providerId) {
    const rows = await db<{ id: string }[]>`SELECT id FROM ai_providers WHERE enabled=TRUE ORDER BY created_at ASC, id ASC LIMIT 1`;
    providerId = rows[0]?.id ?? null;
  }
  if (!providerId) {
    return { ok: false, response: apiError("No enabled AI provider is configured for this thread", "provider_unavailable", 400) };
  }
  const rows = await db<ProviderRow[]>`
    SELECT id,protocol,base_url,default_model,enabled,api_key_ciphertext FROM ai_providers WHERE id=${providerId} LIMIT 1`;
  const provider = rows[0];
  if (!provider) return { ok: false, response: apiError("Provider unavailable", "provider_unavailable", 409) };
  if (!provider.enabled) return { ok: false, response: apiError("Provider is disabled", "provider_disabled", 409) };
  let apiKey: string;
  try {
    apiKey = decryptProviderKey(provider.id, provider.api_key_ciphertext, masterKey);
  } catch (error) {
    if (error instanceof ProviderCredentialError) {
      return { ok: false, response: apiError("Provider credentials unavailable", "credential_unavailable", 409) };
    }
    throw error;
  }
  const model = thread.model ?? provider.default_model;
  return {
    ok: true,
    conn: { id: provider.id, protocol: provider.protocol, baseUrl: provider.base_url, apiKey, model },
    model,
  };
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

/** Serializes one event as `event: <type>\ndata: <json>\n\n`. */
function encodeSseEvent(event: ChatSseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Bounds the tool-call input preview so a hostile model cannot flood the SSE stream. */
function boundedToolInput(args: Record<string, unknown>): Record<string, unknown> {
  const raw = JSON.stringify(args) ?? "{}";
  if (raw.length <= TOOL_INPUT_PREVIEW_MAX_CHARS) return args;
  return { truncated: true, preview: raw.slice(0, TOOL_INPUT_PREVIEW_MAX_CHARS) };
}

/**
 * Wraps the orchestration coroutine in a `text/event-stream` Response. Client
 * disconnects abort the turn via the request signal / stream cancel.
 */
function sseResponse(req: Request, run: (emit: (event: ChatSseEvent) => void, signal: AbortSignal) => Promise<void>): Response {
  const encoder = new TextEncoder();
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  req.signal?.addEventListener("abort", onAbort, { once: true });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: ChatSseEvent) => {
        if (abort.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(encodeSseEvent(event)));
        } catch {
          // controller already closed
        }
      };
      void run(emit, abort.signal)
        .catch(() => {
          // run() reports its own error events; this is a last-resort guard
        })
        .finally(() => {
          req.signal?.removeEventListener("abort", onAbort);
          try {
            controller.close();
          } catch {
            // already closed
          }
        });
    },
    cancel() {
      abort.abort();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ---------------------------------------------------------------------------
// Orchestration loop
// ---------------------------------------------------------------------------

/**
 * Pure sliding-window selector over rows ordered newest-first (`created_at DESC, id DESC`):
 * picks rows until the next row would exceed `maxChars` (always keeping at least the newest
 * row), reverses into chronological order, drops any leading `assistant` messages so
 * Anthropic/Gemini conversations always begin on a `user` turn, and finally merges any
 * consecutive `user` messages with a blank line (e.g. a prior turn failed after persisting
 * its user message) so providers with strict user/assistant alternation never reject
 * the request.
 */
export function trimHistoryWindow(
  rowsDesc: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
  maxChars: number,
): ChatTurnMessage[] {
  const picked: { role: "user" | "assistant"; content: string }[] = [];
  let total = 0;
  for (const row of rowsDesc) {
    // newest first; drop older messages once the char budget is exhausted
    if (total + row.content.length > maxChars && picked.length > 0) break;
    picked.push({ role: row.role, content: row.content });
    total += row.content.length;
  }
  const chronological = picked.reverse();
  while (chronological[0]?.role === "assistant") {
    chronological.shift();
  }
  // Normalize consecutive user turns by merging them with a blank line.
  const normalized: ChatTurnMessage[] = [];
  for (const message of chronological) {
    const last = normalized.at(-1);
    if (last && last.role === "user" && message.role === "user") {
      last.content = `${last.content}\n\n${message.content}`;
    } else {
      normalized.push({ role: message.role, content: message.content });
    }
  }
  return normalized;
}

/**
 * Sliding history window: the newest `maxMessages` messages of the thread,
 * trimmed from the oldest side until the total content stays within
 * `maxChars`. Leading `assistant` messages are dropped after reversing so
 * Anthropic/Gemini conversations always begin on a `user` turn. The
 * just-persisted user message is the newest row, so the returned window
 * (chronological order) always ends with it.
 */
async function loadHistoryWindow(
  db: SQL,
  threadId: string,
  maxMessages: number,
  maxChars: number,
): Promise<ChatTurnMessage[]> {
  const rows = await db<{ role: "user" | "assistant"; content: string }[]>`
    SELECT role,content FROM ai_chat_messages WHERE thread_id=${threadId}
    ORDER BY created_at DESC, id DESC LIMIT ${maxMessages}`;
  return trimHistoryWindow(rows, maxChars);
}

function scopeSummaryOf(thread: ChatThread): string | undefined {
  if (thread.hostId) return `host ${thread.hostId}`;
  if (thread.incidentId) return `incident ${thread.incidentId}`;
  return undefined;
}

type TurnState = {
  answer: string;
  stopReason: string;
  toolTrace: ToolTraceEntry[];
  skillsUsed: string[];
  citations: Map<string, ChatCitation>;
  usage: { inputTokens: number; outputTokens: number; thinkingTokens: number; totalTokens: number; estimatedCostUsd: number | null };
  sawUsage: boolean;
};

function isChatAbortError(error: unknown, signal: AbortSignal, aborted: boolean): boolean {
  if (aborted || signal.aborted) return true;
  if (error instanceof ProviderError && error.code === "provider_aborted") return true;
  if (typeof error === "object" && error !== null && "name" in error && (error as { name?: unknown }).name === "AbortError") {
    return true;
  }
  return false;
}

/**
 * Runs the bounded tool loop for one chat turn, emitting SSE events as it goes.
 * Exported for direct testing of the loop semantics with an injected `streamTurn`.
 */
export async function runChatTurn(
  db: SQL,
  thread: ChatThread,
  conn: ProviderConnection,
  model: string,
  privacy: Pick<PrivacyConsentSettings, "redactPii">,
  userContent: string,
  deps: ChatRouteDeps,
  emit: (event: ChatSseEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const messageId = crypto.randomUUID();
  const threadId = thread.id;
  emit({ type: "status", threadId, messageId, status: "started" });

  const persona = await getPersona(db);
  const skillCatalog = await listSkills(db, { enabled: true });
  const history = await loadHistoryWindow(db, threadId, CHAT_HISTORY_WINDOW, CHAT_HISTORY_MAX_CHARS);
  const systemPrompt = buildAssistantSystemPrompt({
    persona,
    skillCatalog,
    allowLiveAgentChecks: thread.allowLiveAgentChecks,
    scopeSummary: scopeSummaryOf(thread),
  });
  const toolDefs = getToolDefinitionsForThread(thread.allowLiveAgentChecks);
  // The window already ends with the just-persisted (redacted) user message — either as
  // the last row itself or merged into it with "\n\n" by trimHistoryWindow when a
  // previous user turn is adjacent.
  const messages: ChatTurnMessage[] = [...history];
  const lastHistory = messages.at(-1);
  const historyEndsWithUserTurn = lastHistory?.role === "user" &&
    (lastHistory.content === userContent || lastHistory.content.endsWith(`\n\n${userContent}`));
  if (!historyEndsWithUserTurn) {
    messages.push({ role: "user", content: userContent });
  }

  const streamTurn = deps.streamTurn ?? streamChatTurn;
  const toolCtx: ChatToolContext = {
    db,
    allowLiveAgentChecks: thread.allowLiveAgentChecks,
    threadId,
    actor: "assistant",
    ...(deps.runAgentDiagnostic ? { runAgentDiagnostic: deps.runAgentDiagnostic } : {}),
  };

  const state: TurnState = {
    answer: "",
    stopReason: "stop",
    toolTrace: [],
    skillsUsed: [],
    citations: new Map(),
    usage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0, estimatedCostUsd: null },
    sawUsage: false,
  };

  const turnStartMs = Date.now();
  const maxSteps = Math.min(Math.max(1, Math.floor(persona.maxToolSteps)), HARD_MAX_TOOL_STEPS);
  let steps = 0;
  // Cumulative chars of framed tool output fed back to the model this turn.
  let toolOutputCharsUsed = 0;
  // Set when the abort signal fires; an aborted turn persists nothing and only
  // writes the non-secret `assistant.chat.aborted` audit event.
  let aborted = false;
  const auditAbortedTurn = (): Promise<void> =>
    auditEvent(db, "assistant.chat.aborted", threadId, {
      messageId,
      providerId: conn.id,
      model,
      stopReason: state.stopReason,
      toolCalls: state.toolTrace.length,
    }).catch(() => {});

  try {
    while (true) {
      if (signal.aborted) {
        aborted = true;
        break;
      }
      const remaining = CHAT_TURN_DEADLINE_MS - (Date.now() - turnStartMs);
      if (remaining <= 0) {
        state.stopReason = "turn_deadline";
        break;
      }
      const generator = streamTurn(
        conn,
        { systemPrompt, messages, tools: toolDefs, signal },
        { timeoutMs: remaining },
      );
      const calls: ChatToolCall[] = [];
      let segment = "";
      for await (const delta of generator) {
        if (delta.type === "delta") {
          segment += delta.text;
          state.answer += delta.text;
          emit({ type: "delta", threadId, messageId, content: delta.text });
        } else if (delta.type === "tool_call") {
          calls.push(delta.call);
        } else if (delta.type === "done") {
          if (delta.usage) {
            state.sawUsage = true;
            state.usage.inputTokens += delta.usage.inputTokens;
            state.usage.outputTokens += delta.usage.outputTokens;
            state.usage.thinkingTokens += delta.usage.thinkingTokens;
            state.usage.totalTokens += delta.usage.totalTokens;
            if (delta.usage.estimatedCostUsd !== null) {
              state.usage.estimatedCostUsd = (state.usage.estimatedCostUsd ?? 0) + delta.usage.estimatedCostUsd;
            }
          }
          if (delta.stopReason) state.stopReason = delta.stopReason;
        }
      }
      if (!calls.length) break;
      // Hard cap: stop cleanly even if the model keeps requesting tool calls.
      if (steps >= maxSteps) {
        state.stopReason = "max_tool_steps";
        break;
      }
      steps += 1;
      messages.push({ role: "assistant", content: segment, toolCalls: calls });
      emit({ type: "status", threadId, messageId, status: "tool_running" });
      // Execute this step's tool calls with bounded concurrency. Each worker checks
      // the abort signal and the turn deadline BEFORE starting the next tool, so an
      // aborted turn never starts remaining tools (in-flight ones finish). tool_start
      // is emitted in `calls` order (index claiming happens before the first await);
      // tool_result events are flushed in `calls` order as soon as the prefix settles.
      const results: (ChatToolResult | null)[] = new Array(calls.length).fill(null);
      const settled = new Array(calls.length).fill(false);
      let nextIndex = 0;
      let nextEmitIndex = 0;
      const flushResults = (): void => {
        while (nextEmitIndex < calls.length && settled[nextEmitIndex]) {
          const index = nextEmitIndex;
          const call = calls[index]!;
          const result = results[index]!;
          emit({
            type: "tool_result",
            threadId,
            messageId,
            tool: result.tool,
            ok: result.ok,
            summary: result.summary,
            ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          });
          nextEmitIndex += 1;
        }
      };
      const runWorker = async (): Promise<void> => {
        while (true) {
          if (signal.aborted) {
            aborted = true;
            return;
          }
          if (Date.now() - turnStartMs >= CHAT_TURN_DEADLINE_MS) {
            state.stopReason = "turn_deadline";
            return;
          }
          const index = nextIndex;
          nextIndex += 1;
          if (index >= calls.length) return;
          const call = calls[index]!;
          emit({ type: "tool_start", threadId, messageId, tool: call.name, input: boundedToolInput(call.arguments) });
          // executeChatTool rejects non-allowlisted tools (e.g. exec_shell) and fails
          // closed on live agent tools when the thread does not allow them.
          const result = await executeChatTool(toolCtx, { name: call.name, arguments: call.arguments });
          results[index] = result;
          settled[index] = true;
          flushResults();
        }
      };
      const workerCount = Math.min(CHAT_TOOL_MAX_CONCURRENCY, calls.length);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      // Consume the results in deterministic `calls` order for the message list, tool
      // trace, skills and citations, applying the per-turn tool-output budget.
      for (let index = 0; index < calls.length; index += 1) {
        const call = calls[index]!;
        const result = results[index];
        if (!result) continue; // abort/deadline hit before this tool started
        const remainingBudget = CHAT_TURN_MAX_TOOL_OUTPUT_CHARS - toolOutputCharsUsed;
        let framed: string;
        if (remainingBudget <= 0) {
          // Budget exhausted: insert a concise omission notice instead of raw output.
          framed = formatUntrustedToolResult(
            call.name,
            "[TOOL OUTPUT OMITTED: per-turn tool-output budget exhausted]",
            { redactPii: privacy.redactPii },
          ).formatted;
        } else {
          // Below the minimum step budget, cap this result to what is left of the turn.
          const maxChars = remainingBudget < CHAT_TURN_TOOL_OUTPUT_MIN_STEP_CHARS ? remainingBudget : undefined;
          // Untrusted framing: redact + BEGIN/END UNTRUSTED INPUT before the LLM sees it.
          framed = formatUntrustedToolResult(call.name, result.output, {
            redactPii: privacy.redactPii,
            ...(maxChars !== undefined ? { maxChars } : {}),
          }).formatted;
        }
        toolOutputCharsUsed += framed.length;
        messages.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: framed });
        state.toolTrace.push({
          tool: result.tool,
          ok: result.ok,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          durationMs: result.durationMs,
          summary: result.summary,
        });
        if (result.skillLoaded && !state.skillsUsed.includes(result.skillLoaded.slug)) {
          state.skillsUsed.push(result.skillLoaded.slug);
        }
        for (const citation of result.citations) {
          state.citations.set(`${citation.kind}:${citation.id}`, citation);
        }
      }
      if (aborted) break;
      if (state.stopReason === "turn_deadline") break;
    }

    // Abort-safe persistence: an aborted turn must not persist a partial/fallback
    // assistant message and must not emit `assistant.chat.completed` — only the
    // non-secret `assistant.chat.aborted` audit event, best-effort.
    if (aborted || signal.aborted) {
      await auditAbortedTurn();
      return;
    }

    // Redact the final assistant text again before persistence; never store raw echoes.
    let finalText = redact(state.answer);
    if (!finalText.trim().length) {
      finalText = state.stopReason === "max_tool_steps"
        ? "The tool-step limit was reached before a final answer was produced."
        : "The chat turn ended before a final answer was produced.";
    }
    const citationsList = [...state.citations.values()];
    const usageJson: Record<string, number> | null = state.sawUsage
      ? {
        inputTokens: state.usage.inputTokens,
        outputTokens: state.usage.outputTokens,
        thinkingTokens: state.usage.thinkingTokens,
        totalTokens: state.usage.totalTokens,
        ...(state.usage.estimatedCostUsd !== null
          ? { estimatedCostUsd: Math.round(state.usage.estimatedCostUsd * 1_000_000) / 1_000_000 }
          : {}),
      }
      : null;

    await appendChatMessage(db, {
      threadId,
      role: "assistant",
      content: finalText,
      toolTrace: state.toolTrace.length ? state.toolTrace : null,
      skillsUsed: state.skillsUsed.length ? state.skillsUsed : null,
      citations: citationsList.length ? citationsList : null,
      usage: usageJson,
    });
    await db`UPDATE ai_chat_threads SET updated_at=NOW() WHERE id=${threadId}`;
    await auditEvent(db, "assistant.chat.completed", threadId, {
      messageId,
      providerId: conn.id,
      model,
      stopReason: state.stopReason,
      toolCalls: state.toolTrace.length,
      skillsUsed: state.skillsUsed,
      citationsCount: citationsList.length,
      usage: usageJson,
    });
    if (citationsList.length) {
      emit({ type: "citations", threadId, messageId, citations: citationsList });
    }
    emit({ type: "done", threadId, messageId, stopReason: state.stopReason, usage: usageJson });
  } catch (error) {
    if (isChatAbortError(error, signal, aborted)) {
      await auditAbortedTurn();
      return;
    }
    const code = error instanceof ProviderError ? error.code : "chat_failed";
    const message = error instanceof ProviderError ? error.message : "Chat turn failed";
    await auditEvent(db, "assistant.chat.failed", threadId, { messageId, code }).catch(() => {});
    emit({ type: "error", threadId, messageId, code, message });
  }
}

// ---------------------------------------------------------------------------
// HTTP routes (called behind the shared admin auth, Origin, CSRF and rate limits)
// ---------------------------------------------------------------------------

function parseLimitParam(req: Request, max: number, fallback: number): number | Response {
  const raw = new URL(req.url).searchParams.get("limit");
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) return apiError(`limit must be an integer between 1 and ${max}`, "invalid_request");
  const limit = Number(raw);
  if (limit < 1 || limit > max) return apiError(`limit must be an integer between 1 and ${max}`, "invalid_request");
  return limit;
}

function safeDecodeId(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** POST /api/chat/threads/:id/messages — the SSE streaming endpoint. */
async function handleSendMessage(req: Request, db: SQL, rawId: string, deps: ChatRouteDeps): Promise<Response> {
  const forbidden = aiOrigin(req);
  if (forbidden) return forbidden;
  const threadId = safeDecodeId(rawId);
  if (!threadId || !urlUUID(threadId)) return apiError("Invalid thread id", "invalid_request");

  const bodyOrError = await parseJsonBody(req);
  if (bodyOrError instanceof Response) return bodyOrError;
  const parsed: SendChatMessageRequest | null = parseSendChatMessageRequest(bodyOrError);
  if (!parsed) {
    return apiError("Message body must be exactly { content } with content 1-4000 chars", "invalid_request");
  }

  const thread = await getChatThread(db, threadId.toLowerCase());
  if (!thread) return apiError("Chat thread not found", "thread_not_found", 404);

  // Fail closed BEFORE starting SSE and before resolving any provider: external AI
  // egress requires persisted consent (audited privacy.egress_blocked on denial).
  let privacy: PrivacyConsentSettings;
  try {
    privacy = await requirePrivacyConsent(db, "assistant_chat");
  } catch (error) {
    if (error instanceof PrivacyConsentError) {
      return apiError("Privacy consent is required before sending chat data to an external AI provider", PRIVACY_CONSENT_REQUIRED, 403);
    }
    throw error;
  }

  const readMasterKey = deps.readMasterKey ?? readProviderMasterKey;
  const masterKey = readMasterKey(process.env);
  if (!masterKey) return apiError("Provider credentials unavailable", "credential_unavailable", 409);

  const resolved = await resolveChatProvider(db, thread, masterKey);
  if (!resolved.ok) return resolved.response;
  const { conn, model } = resolved;

  // One streaming turn per thread: reject a concurrent send while a turn is already
  // in flight for this threadId. The lock is released in the stream wrapper's
  // `finally`, covering normal completion, abort, error and stream cancel.
  if (inFlightThreadTurns.has(thread.id)) {
    return apiError("A chat turn is already in progress for this thread", "thread_busy", 409);
  }
  inFlightThreadTurns.add(thread.id);

  // Redact the user message BEFORE persisting it and BEFORE it enters any LLM prompt:
  // secret-shaped tokens are always stripped, email/IP additionally when the workspace
  // opted into `redact_pii`. Raw pasted secrets must never land in ai_chat_messages.
  const redactedContent = redactText(parsed.content, {
    redactEmail: privacy.redactPii,
    redactIp: privacy.redactPii,
  }).text;

  // Persist the (redacted) user message before the stream starts.
  try {
    await appendChatMessage(db, { threadId: thread.id, role: "user", content: redactedContent });
  } catch (error) {
    inFlightThreadTurns.delete(thread.id);
    throw error;
  }

  return sseResponse(req, async (emit, signal) => {
    try {
      await runChatTurn(db, thread, conn, model, privacy, redactedContent, deps, emit, signal);
    } finally {
      inFlightThreadTurns.delete(thread.id);
    }
  });
}

/**
 * `/api/chat/threads` REST endpoints plus the SSE `POST /api/chat/threads/:id/messages`.
 * Returns null when the path is not a chat route. All routes are called behind the
 * shared admin authentication, Origin, CSRF and rate-limit checks in index.ts;
 * state-changing methods re-check the exact ALLOWED_ORIGIN here like skills.ts.
 */
export async function chatRoutes(
  req: Request,
  path: string,
  method: string,
  db: SQL,
  deps: ChatRouteDeps = {},
): Promise<Response | null> {
  if (path === "/api/chat/threads") {
    if (method === "GET") {
      const limit = parseLimitParam(req, CHAT_THREADS_LIST_MAX, CHAT_THREADS_LIST_DEFAULT);
      if (limit instanceof Response) return limit;
      return j({ threads: await listChatThreads(db, limit) });
    }
    if (method !== "POST") return null;
    const forbidden = aiOrigin(req);
    if (forbidden) return forbidden;
    const bodyOrError = await parseJsonBody(req);
    if (bodyOrError instanceof Response) return bodyOrError;
    const parsed = parseCreateChatThreadRequest(bodyOrError);
    if (!parsed) {
      return apiError(
        "Thread body: title 1-200, optional hostId/incidentId/providerId UUIDs (or null), model ≤200 (or null), allowLiveAgentChecks boolean",
        "invalid_request",
      );
    }
    // Reference checks keep foreign keys honest without leaking existence semantics.
    if (parsed.hostId) {
      const rows = await db<{ id: string }[]>`SELECT id FROM agents WHERE id=${parsed.hostId} AND revoked_at IS NULL LIMIT 1`;
      if (!rows.length) return apiError("Unknown hostId", "invalid_request");
    }
    if (parsed.incidentId) {
      const rows = await db<{ id: string }[]>`SELECT id FROM incidents WHERE id=${parsed.incidentId} LIMIT 1`;
      if (!rows.length) return apiError("Unknown incidentId", "invalid_request");
    }
    if (parsed.providerId) {
      const rows = await db<{ id: string }[]>`SELECT id FROM ai_providers WHERE id=${parsed.providerId} LIMIT 1`;
      if (!rows.length) return apiError("Unknown providerId", "invalid_request");
    }
    return j({ thread: await createChatThread(db, parsed, "admin") }, 201);
  }

  const messagesMatch = path.match(/^\/api\/chat\/threads\/([^/]+)\/messages$/);
  if (messagesMatch && method === "POST") {
    return handleSendMessage(req, db, messagesMatch[1]!, deps);
  }

  const threadMatch = path.match(/^\/api\/chat\/threads\/([^/]+)$/);
  if (!threadMatch) return null;
  const id = safeDecodeId(threadMatch[1]!);
  if (id === null) return apiError("Invalid percent-encoding in thread id", "invalid_request");
  if (!urlUUID(id)) return apiError("Invalid thread id", "invalid_request");
  const threadId = id.toLowerCase();

  if (method === "GET") {
    const thread = await getChatThread(db, threadId);
    if (!thread) return apiError("Chat thread not found", "thread_not_found", 404);
    const limit = parseLimitParam(req, CHAT_MESSAGES_LIMIT_MAX, CHAT_MESSAGES_LIMIT_MAX);
    if (limit instanceof Response) return limit;
    return j({ thread, messages: await listChatThreadMessages(db, threadId, limit) });
  }

  if (method !== "PATCH" && method !== "DELETE") return null;
  const forbidden = aiOrigin(req);
  if (forbidden) return forbidden;

  if (method === "DELETE") {
    const deleted = await deleteChatThread(db, threadId, "admin");
    if (!deleted) return apiError("Chat thread not found", "thread_not_found", 404);
    return j({ ok: true });
  }

  const bodyOrError = await parseJsonBody(req);
  if (bodyOrError instanceof Response) return bodyOrError;
  const update = parseUpdateChatThreadRequest(bodyOrError);
  if (!update) {
    return apiError(
      "Thread patch fields: title 1-200, allowLiveAgentChecks boolean, providerId UUID|null, model ≤200|null",
      "invalid_request",
    );
  }
  if (update.providerId) {
    const rows = await db<{ id: string }[]>`SELECT id FROM ai_providers WHERE id=${update.providerId} LIMIT 1`;
    if (!rows.length) return apiError("Provider unavailable", "provider_unavailable", 404);
  }
  const result = await updateChatThread(db, threadId, update, "admin");
  if (!result.ok) return apiError("Chat thread not found", "thread_not_found", 404);
  return j({ thread: result.thread });
}
