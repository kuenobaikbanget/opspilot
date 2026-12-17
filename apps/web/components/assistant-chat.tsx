"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import type { AiProvider, ChatCitation, ChatMessage, ChatSseEvent, ChatThread, PrivacyConsentSettings } from "@opspilot/contracts";
import {
  ApiError,
  createChatThread,
  deleteChatThread,
  getChatThread,
  listChatThreads,
  updateChatThread,
} from "../lib/api";
import { streamChatMessage } from "../lib/assistant-stream";
import { useWorkspace } from "../app/(workspace)/workspace";
import { Badge, Button, ButtonLink, Field, Input, Notice, Panel, Select, Textarea } from "./ui";

/** One measured tool call as persisted on the message (`tool_trace_json`) or streamed live. */
type ToolTraceEntry = {
  tool: string;
  ok?: boolean;
  summary?: string;
  errorCode?: string;
  durationMs?: number;
  input?: Record<string, unknown>;
  startedAt?: number;
};

/** Accumulates one in-flight assistant turn from the SSE stream. */
type LiveTurn = {
  status: string;
  content: string;
  toolTrace: ToolTraceEntry[];
  skillsUsed: string[];
  citations: ChatCitation[];
  usage: Record<string, number> | null;
  error: string | null;
};

const EMPTY_LIVE: LiveTurn = { status: "", content: "", toolTrace: [], skillsUsed: [], citations: [], usage: null, error: null };

function shortId(id: string) {
  return id.replace(/-/g, "").slice(0, 8);
}

function citationHref(kind: ChatCitation["kind"]): string | null {
  switch (kind) {
    case "host": return "/hosts";
    case "incident": return "/incidents";
    case "memory": return "/memory";
    case "skill": return "/skills";
    case "drift": return "/drift";
    case "alert": return "/incidents";
    case "evidence": return "/incidents";
    default: return null;
  }
}

function usageLabel(usage: Record<string, number> | null): string | null {
  if (!usage) return null;
  const parts: string[] = [];
  if (typeof usage.totalTokens === "number") parts.push(`${usage.totalTokens} tokens`);
  else if (typeof usage.inputTokens === "number" && typeof usage.outputTokens === "number") {
    parts.push(`${usage.inputTokens + usage.outputTokens} tokens`);
  }
  if (typeof usage.estimatedCostUsd === "number") parts.push(`≈ $${usage.estimatedCostUsd.toFixed(6)}`);
  return parts.length ? parts.join(" · ") : null;
}

function statusLabel(event: ChatSseEvent): string | null {
  if (event.type === "status") return event.status === "tool_running" ? "Running tools…" : "Thinking…";
  if (event.type === "tool_start") {
    if (event.tool === "load_skill") {
      const slug = typeof event.input?.slug === "string" ? event.input.slug : null;
      return slug ? `Loading skill ${slug}…` : "Loading skill…";
    }
    return `Running ${event.tool}…`;
  }
  return null;
}

/** Measured Tool Trace block: visually separated from the AI hypothesis text. */
function ToolTrace({ entries }: { entries: ToolTraceEntry[] }) {
  if (!entries.length) return null;
  return (
    <details className="tool-trace">
      <summary>Measured tool trace · {entries.length} {entries.length === 1 ? "call" : "calls"}</summary>
      <ul>
        {entries.map((entry, index) => (
          <li key={index} className="tool-trace-entry">
            <span className="tool-trace-tool">{entry.tool}</span>
            {entry.ok === undefined
              ? <Badge tone="info">running</Badge>
              : entry.ok
                ? <Badge tone="success">ok</Badge>
                : <Badge tone="danger">error{entry.errorCode ? ` · ${entry.errorCode}` : ""}</Badge>}
            {typeof entry.durationMs === "number" && <span className="tool-trace-duration">{entry.durationMs} ms</span>}
            {entry.summary && <span className="tool-trace-summary">{entry.summary}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

function Citations({ citations }: { citations: ChatCitation[] | null }) {
  if (!citations?.length) return null;
  return (
    <div className="assistant-citations" aria-label="Citations">
      {citations.map((citation, index) => {
        const href = citationHref(citation.kind);
        const label = `${citation.kind} ${shortId(citation.id)}${citation.label ? ` · ${citation.label}` : ""}`;
        return href
          ? <Link key={`${citation.kind}:${citation.id}:${index}`} className="assistant-citation" href={href}>{label}</Link>
          : <span key={`${citation.kind}:${citation.id}:${index}`} className="assistant-citation">{label}</span>;
      })}
    </div>
  );
}

function MessageBody({ message, live }: { message?: ChatMessage; live?: LiveTurn }) {
  const content = live ? live.content : message?.content ?? "";
  const trace = (live?.toolTrace ?? (message?.toolTrace as ToolTraceEntry[] | null) ?? []) as ToolTraceEntry[];
  const skills = live ? live.skillsUsed : message?.skillsUsed ?? [];
  const citations = live ? live.citations : message?.citations ?? null;
  const usage = live ? live.usage : message?.usage ?? null;
  return (
    <div className="assistant-message-body">
      {live?.error && <Notice tone="danger" role="alert">Assistant stream error: {live.error}</Notice>}
      <div className="assistant-text">{content.split(/\n{2,}/).map((paragraph, index) => <p key={index}>{paragraph}</p>)}</div>
      {!!skills?.length && (
        <div className="assistant-skills">
          {skills.map(slug => <Badge key={slug} tone="info">skill · {slug}</Badge>)}
        </div>
      )}
      <ToolTrace entries={trace} />
      <Citations citations={citations} />
      {usageLabel(usage) && <p className="assistant-usage">Measured usage: {usageLabel(usage)}</p>}
    </div>
  );
}

type NewChatForm = {
  title: string;
  scope: string;
  providerId: string;
  model: string;
  allowLiveAgentChecks: boolean;
};

const NEW_CHAT_INITIAL: NewChatForm = { title: "", scope: "", providerId: "", model: "", allowLiveAgentChecks: false };

export function AssistantChat({ consent, consentLoading, consentError, onConsentRefresh, providers, providersLoading }: {
  consent: PrivacyConsentSettings | null;
  consentLoading: boolean;
  consentError: string;
  onConsentRefresh: () => void;
  providers: AiProvider[];
  providersLoading: boolean;
}) {
  const { fleet, incidents } = useWorkspace();
  const hosts = fleet?.hosts ?? [];
  const [threads, setThreads] = useState<ChatThread[] | null>(null);
  const [threadsError, setThreadsError] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ thread: ChatThread; messages: ChatMessage[] } | null>(null);
  const [detailError, setDetailError] = useState("");
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [composer, setComposer] = useState("");
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [showNewChat, setShowNewChat] = useState(false);
  const [newChat, setNewChat] = useState<NewChatForm>(NEW_CHAT_INITIAL);
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scopeRef = useRef<AbortController | null>(null);
  const listRef = useRef<AbortController | null>(null);
  const chatRef = useRef<HTMLDivElement>(null);

  const consentGranted = consent?.aiEgressConsentGranted === true;
  const enabledProviders = providers.filter(provider => provider.enabled);

  const reloadThreads = useCallback(async (selectId?: string | null) => {
    listRef.current?.abort();
    const controller = new AbortController();
    listRef.current = controller;
    try {
      const list = await listChatThreads(controller.signal);
      if (controller.signal.aborted) return;
      setThreads(list);
      setThreadsError("");
      setActiveId(current => selectId !== undefined
        ? selectId
        : current && list.some(thread => thread.id === current) ? current : list[0]?.id ?? null);
    } catch (cause) {
      if (!controller.signal.aborted && !(cause instanceof ApiError && cause.status === 401)) {
        setThreadsError(cause instanceof Error ? cause.message : "Chat threads could not be loaded.");
      }
    }
  }, []);

  useEffect(() => { void reloadThreads(); return () => listRef.current?.abort(); }, [reloadThreads]);

  const loadDetail = useCallback(async (id: string) => {
    scopeRef.current?.abort();
    const controller = new AbortController();
    scopeRef.current = controller;
    try {
      const data = await getChatThread(id, controller.signal);
      if (controller.signal.aborted) return;
      setDetail(data);
      setDetailError("");
    } catch (cause) {
      if (!controller.signal.aborted && !(cause instanceof ApiError && cause.status === 401)) {
        setDetailError(cause instanceof Error ? cause.message : "This thread could not be loaded.");
      }
    }
  }, []);

  useEffect(() => {
    if (activeId) void loadDetail(activeId);
    else setDetail(null);
    return () => scopeRef.current?.abort();
  }, [activeId, loadDetail]);

  // Keep the chat area pinned to the newest content while streaming.
  useEffect(() => {
    const node = chatRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [detail?.messages.length, live?.content, live?.status, live?.toolTrace.length]);

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    setCreating(true);
    setActionError("");
    try {
      const scope = newChat.scope;
      const thread = await createChatThread({
        title: newChat.title.trim() || "New chat",
        hostId: scope.startsWith("host:") ? scope.slice(5) : null,
        incidentId: scope.startsWith("incident:") ? scope.slice(9) : null,
        providerId: newChat.providerId || null,
        model: newChat.model.trim() || null,
        allowLiveAgentChecks: newChat.allowLiveAgentChecks,
      });
      setNewChat(NEW_CHAT_INITIAL);
      setShowNewChat(false);
      await reloadThreads(thread.id);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "The chat thread could not be created.");
    } finally {
      setCreating(false);
    }
  }

  async function handleDelete(id: string) {
    setActionError("");
    try {
      await deleteChatThread(id);
      setConfirmDelete(null);
      await reloadThreads(activeId === id ? null : activeId);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "The chat thread could not be deleted.");
    }
  }

  async function handleToggleLiveChecks(thread: ChatThread, value: boolean) {
    setActionError("");
    try {
      const updated = await updateChatThread(thread.id, { allowLiveAgentChecks: value });
      setDetail(current => current && current.thread.id === updated.id ? { thread: updated, messages: current.messages } : current);
      setThreads(current => current?.map(item => item.id === updated.id ? updated : item) ?? current);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "The live-checks toggle could not be saved.");
    }
  }

  async function handleProviderChange(thread: ChatThread, providerId: string) {
    setActionError("");
    try {
      const updated = await updateChatThread(thread.id, { providerId: providerId || null, model: null });
      setDetail(current => current && current.thread.id === updated.id ? { thread: updated, messages: current.messages } : current);
      setThreads(current => current?.map(item => item.id === updated.id ? updated : item) ?? current);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "The provider pin could not be saved.");
    }
  }

  function handleLiveEvent(event: ChatSseEvent) {
    setLive(current => {
      if (!current) return current;
      const next: LiveTurn = { ...current, toolTrace: [...current.toolTrace], skillsUsed: [...current.skillsUsed] };
      const status = statusLabel(event);
      if (status) next.status = status;
      switch (event.type) {
        case "tool_start":
          next.toolTrace.push({ tool: event.tool, input: event.input, startedAt: Date.now() });
          break;
        case "tool_result": {
          const index = next.toolTrace.findLastIndex(entry => entry.tool === event.tool && entry.ok === undefined);
          const startedAt = index >= 0 ? next.toolTrace[index]!.startedAt : undefined;
          const startInput = index >= 0 ? next.toolTrace[index]!.input : undefined;
          const entry: ToolTraceEntry = {
            tool: event.tool,
            ok: event.ok,
            summary: event.summary,
            ...(event.errorCode ? { errorCode: event.errorCode } : {}),
            durationMs: typeof startedAt === "number" ? Date.now() - startedAt : undefined,
          };
          if (index >= 0) next.toolTrace[index] = entry;
          else next.toolTrace.push(entry);
          if (event.tool === "load_skill" && event.ok && typeof startInput?.slug === "string" && !next.skillsUsed.includes(startInput.slug)) {
            next.skillsUsed.push(startInput.slug);
          }
          next.status = "Thinking…";
          break;
        }
        case "delta":
          next.content += event.content;
          break;
        case "citations":
          next.citations = event.citations;
          break;
        case "done":
          next.usage = event.usage;
          next.status = "";
          break;
        case "error":
          next.error = `${event.code}: ${event.message}`;
          next.status = "";
          break;
        default:
          break;
      }
      return next;
    });
  }

  async function handleSend(event: FormEvent) {
    event.preventDefault();
    const threadId = activeId;
    const content = composer.trim();
    if (!threadId || !content || sending) return;
    if (!consentGranted) {
      setActionError("Grant AI egress consent in Provider settings before sending chat data to an external provider.");
      return;
    }
    setSending(true);
    setActionError("");
    setComposer("");
    const optimistic: ChatMessage = {
      id: `local-${Date.now()}`, threadId, role: "user", content,
      toolTrace: null, skillsUsed: null, citations: null, usage: null, createdAt: new Date().toISOString(),
    };
    setDetail(current => current && current.thread.id === threadId ? { ...current, messages: [...current.messages, optimistic] } : current);
    setLive({ ...EMPTY_LIVE, status: "Thinking…" });
    const controller = new AbortController();
    abortRef.current = controller;
    let streamError: string | null = null;
    try {
      await streamChatMessage(threadId, content, {
        signal: controller.signal,
        onEvent: (streamEvent) => {
          if (streamEvent.type === "error") {
            streamError = `Assistant stream error: ${streamEvent.code}: ${streamEvent.message}`;
          }
          handleLiveEvent(streamEvent);
        },
      });
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "privacy_consent_required") {
        setActionError("Privacy consent is required before chat data leaves this workspace. Grant AI egress consent in Provider settings.");
      } else if (!(cause instanceof DOMException && cause.name === "AbortError") && !(cause instanceof Error && cause.name === "AbortError")) {
        setActionError(cause instanceof Error ? cause.message : "The chat turn failed.");
      }
    } finally {
      abortRef.current = null;
      if (streamError) {
        setActionError(streamError);
      }
      setSending(false);
      setLive(null);
      await loadDetail(threadId);
      await reloadThreads(threadId);
    }
  }

  function handleStop() {
    abortRef.current?.abort();
  }

  const activeThread = detail?.thread ?? threads?.find(thread => thread.id === activeId) ?? null;

  return (
    <div className="assistant-layout">
      <aside className="assistant-sidebar" aria-label="Chat threads">
        <div className="assistant-sidebar-head">
          <h2>Threads</h2>
          <Button size="sm" variant="secondary" onClick={() => setShowNewChat(value => !value)} aria-expanded={showNewChat}>New chat</Button>
        </div>
        {showNewChat && (
          <Panel className="assistant-new-chat" aria-label="Create a new chat thread">
            <form onSubmit={handleCreate}>
              <Field id="new-chat-title" label="Title">
                <Input id="new-chat-title" value={newChat.title} onChange={event => setNewChat(current => ({ ...current, title: event.target.value }))} placeholder="New chat" maxLength={200} />
              </Field>
              <Field id="new-chat-scope" label="Scope (optional)" hint="Pin the thread to one host or incident.">
                <Select id="new-chat-scope" value={newChat.scope} onChange={event => setNewChat(current => ({ ...current, scope: event.target.value }))}>
                  <option value="">No scope</option>
                  {hosts.map(host => <option key={host.id} value={`host:${host.id}`}>Host · {host.hostname}</option>)}
                  {incidents.map(incident => <option key={incident.id} value={`incident:${incident.id}`}>Incident · {incident.title}</option>)}
                </Select>
              </Field>
              <Field id="new-chat-provider" label="Provider (optional)" hint={providersLoading ? "Loading providers…" : "Defaults to the workspace provider when unset."}>
                <Select id="new-chat-provider" value={newChat.providerId} onChange={event => setNewChat(current => ({ ...current, providerId: event.target.value }))}>
                  <option value="">Provider default</option>
                  {enabledProviders.map(provider => <option key={provider.id} value={provider.id}>{provider.name} · {provider.defaultModel}</option>)}
                </Select>
              </Field>
              <Field id="new-chat-model" label="Model (optional)">
                <Input id="new-chat-model" value={newChat.model} onChange={event => setNewChat(current => ({ ...current, model: event.target.value }))} placeholder="Provider default model" maxLength={200} />
              </Field>
              <label className="assistant-toggle">
                <input type="checkbox" checked={newChat.allowLiveAgentChecks} onChange={event => setNewChat(current => ({ ...current, allowLiveAgentChecks: event.target.checked }))} />
                <span>Allow live agent checks for this thread (bounded, read-only diagnostics)</span>
              </label>
              <Button type="submit" variant="primary" loading={creating}>Create thread</Button>
            </form>
          </Panel>
        )}
        {threadsError && <Notice tone="warning" role="alert">{threadsError}</Notice>}
        {!threads && !threadsError && <p className="muted">Loading threads…</p>}
        <ul className="assistant-thread-list">
          {threads?.map(thread => (
            <li key={thread.id} className={`assistant-thread${thread.id === activeId ? " assistant-thread--active" : ""}`}>
              <button type="button" className="assistant-thread-open" onClick={() => { setActiveId(thread.id); setConfirmDelete(null); }} aria-current={thread.id === activeId ? "true" : undefined}>
                <span className="assistant-thread-title">{thread.title}</span>
                <span className="assistant-thread-meta">{thread.allowLiveAgentChecks ? "live checks on" : "DB reads only"} · {new Date(thread.updatedAt).toLocaleDateString()}</span>
              </button>
              {confirmDelete === thread.id
                ? <span className="assistant-thread-confirm">
                    <Button size="sm" variant="danger" onClick={() => void handleDelete(thread.id)}>Confirm delete</Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(null)}>Keep</Button>
                  </span>
                : <Button size="sm" variant="ghost" className="assistant-thread-delete" aria-label={`Delete thread ${thread.title}`} onClick={() => setConfirmDelete(thread.id)}>Delete</Button>}
            </li>
          ))}
          {threads?.length === 0 && <li className="muted">No threads yet — start a New chat.</li>}
        </ul>
      </aside>

      <section className="assistant-main" aria-label="Conversation">
        {!consentLoading && consent && !consentGranted && (
          <Notice tone="warning" role="alert" className="assistant-consent-banner">
            <span>External AI egress is blocked: chat data may only leave this workspace after you grant AI egress consent. </span>
            <ButtonLink href="/providers" variant="secondary" size="sm" onClick={onConsentRefresh}>Open Provider settings</ButtonLink>
          </Notice>
        )}
        {consentError && <Notice tone="warning" role="alert">{consentError}</Notice>}
        {actionError && <Notice tone="danger" role="alert">{actionError}</Notice>}

        {activeThread && (
          <div className="assistant-threadbar">
            <div className="assistant-threadbar-info">
              <h2>{activeThread.title}</h2>
              <span className="muted">
                {activeThread.hostId ? "Scoped to a host" : activeThread.incidentId ? "Scoped to an incident" : "Fleet scope"}
              </span>
            </div>
            <div className="assistant-threadbar-controls">
              <Field id="thread-provider" label="Provider">
                <Select id="thread-provider" value={activeThread.providerId ?? ""} onChange={event => void handleProviderChange(activeThread, event.target.value)} disabled={sending}>
                  <option value="">Provider default</option>
                  {enabledProviders.map(provider => <option key={provider.id} value={provider.id}>{provider.name} · {provider.defaultModel}</option>)}
                </Select>
              </Field>
              <label className="assistant-toggle" title={activeThread.allowLiveAgentChecks ? "Live agent checks are ON: the assistant may invoke bounded, read-only agent diagnostic tools for this thread." : "Live agent checks are OFF: only database read tools run."}>
                <input
                  type="checkbox"
                  checked={activeThread.allowLiveAgentChecks}
                  disabled={sending}
                  onChange={event => void handleToggleLiveChecks(activeThread, event.target.checked)}
                />
                <span>Allow live agent checks {activeThread.allowLiveAgentChecks ? "(on — bounded read-only agent diagnostics may run)" : "(off — DB read tools only)"}</span>
              </label>
              <ButtonLink href="/skills" variant="ghost" size="sm">Skills &amp; Persona</ButtonLink>
            </div>
          </div>
        )}

        {detailError && <Notice tone="warning" role="alert">{detailError}</Notice>}

        <div className="assistant-chat" ref={chatRef}>
          {!activeThread && <p className="muted">Select a thread or create a New chat to start.</p>}
          {detail?.messages.map(message => (
            <article key={message.id} className={`assistant-message assistant-message--${message.role}`}>
              <header className="assistant-message-head">
                {message.role === "assistant"
                  ? <Badge tone="info">AI Assistant · Hypothesis</Badge>
                  : <Badge tone="neutral">You · Human input</Badge>}
              </header>
              <MessageBody message={message} />
            </article>
          ))}
          {live && (
            <article className="assistant-message assistant-message--assistant assistant-message--live">
              <header className="assistant-message-head">
                <Badge tone="info">AI Assistant · Hypothesis</Badge>
                {live.status && <span className="assistant-live-status" role="status">{live.status}</span>}
                {sending && <Button size="sm" variant="danger" onClick={handleStop}>Stop</Button>}
              </header>
              <MessageBody live={live} />
            </article>
          )}
        </div>

        <form className="assistant-composer" onSubmit={handleSend}>
          <Textarea
            id="assistant-composer"
            aria-label="Message the assistant"
            placeholder={consentGranted ? "Ask about the fleet…" : "Grant AI egress consent to chat with an external provider."}
            value={composer}
            maxLength={4000}
            rows={3}
            disabled={!activeThread || sending || !consentGranted}
            onChange={event => setComposer(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void handleSend(event as unknown as FormEvent);
              }
            }}
          />
          <div className="assistant-composer-actions">
            <span className="muted">{composer.length}/4000</span>
            <Button type="submit" variant="primary" loading={sending} disabled={!activeThread || !composer.trim() || !consentGranted}>
              Send
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}
