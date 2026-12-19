import { afterEach, expect, test } from "bun:test";
import type { ChatSseEvent } from "@opspilot/contracts";
import { ApiError } from "../apps/web/lib/api";
import { decodeSseEvent, parseSseChunk, streamChatMessage } from "../apps/web/lib/assistant-stream";
import { citationHref, isSafeCitationId, safeCitationParam } from "../apps/web/lib/citation-links";
import { exportSkillMarkdown, parseSkillMarkdown } from "../apps/web/lib/skill-markdown";

// ---------------------------------------------------------------------------
// SSE chunk parser
// ---------------------------------------------------------------------------

test("parseSseChunk parses complete frames and keeps the partial remainder", () => {
  const first = parseSseChunk("event: status\ndata: {\"type\":\"status\"}\n\nevent: delta\ndata: {\"type\":\"del");
  expect(first.frames).toEqual([{ event: "status", data: "{\"type\":\"status\"}" }]);
  expect(first.rest).toBe("event: delta\ndata: {\"type\":\"del");
  const second = parseSseChunk(`${first.rest}ta\"}\n\n`);
  expect(second.frames).toEqual([{ event: "delta", data: "{\"type\":\"delta\"}" }]);
  expect(second.rest).toBe("");
});

test("parseSseChunk handles multi-line data, comments and CRLF line endings", () => {
  const chunk = parseSseChunk(": keep-alive\r\n\r\nevent: delta\r\ndata: line1\r\ndata: line2\r\n\r\n");
  expect(chunk.frames).toEqual([{ event: "delta", data: "line1\nline2" }]);
  expect(chunk.rest).toBe("");
});

test("parseSseChunk drops frames without data and defaults the event name to message", () => {
  const chunk = parseSseChunk("event: status\n\ndata: {\"type\":\"delta\"}\n\n");
  expect(chunk.frames).toEqual([{ event: "message", data: "{\"type\":\"delta\"}" }]);
  const empty = parseSseChunk("event: status\n\n");
  expect(empty.frames).toEqual([]);
  expect(empty.rest).toBe("");
});

test("decodeSseEvent returns typed events and rejects malformed payloads", () => {
  const event = decodeSseEvent({ event: "tool_result", data: JSON.stringify({ type: "tool_result", threadId: "t", messageId: "m", tool: "list_hosts", ok: true, summary: "2 hosts" }) });
  expect(event?.type).toBe("tool_result");
  expect(decodeSseEvent({ event: "delta", data: "not json" })).toBeNull();
  expect(decodeSseEvent({ event: "delta", data: JSON.stringify({ nope: 1 }) })).toBeNull();
  expect(decodeSseEvent({ event: "bad event!", data: "{}" })).toBeNull();
});

// ---------------------------------------------------------------------------
// streamChatMessage (stubbed fetch)
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
const realDocument = (globalThis as { document?: unknown }).document;

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = realDocument;
});

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("streamChatMessage posts with credentials and CSRF header and replays every SSE event in order", async () => {
  (globalThis as { document?: unknown }).document = { cookie: "other=1; opspilot_csrf=tok123; more=2" };
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return sseResponse([
      "event: status\ndata: {\"type\":\"status\",\"threadId\":\"t1\",\"messageId\":\"m1\",\"status\":\"started\"}\n\n",
      "event: tool_start\ndata: {\"type\":\"tool_start\",\"threadId\":\"t1\",\"messageId\":\"m1\",\"tool\":\"load_skill\",\"input\":{\"slug\":\"disk-pressure\"}}\n\n",
      "event: tool_result\ndata: {\"type\":\"tool_result\",\"threadId\":\"t1\",\"messageId\":\"m1\",\"tool\":\"load_skill\",\"ok\":true,\"summary\":\"loaded\"}\n\n",
      "event: delta\ndata: {\"type\":\"delta\",\"threadId\":\"t1\",\"messageId\":\"m1\",\"content\":\"Hello \"}\n\n",
      "event: delta\ndata: {\"type\":\"delta\",\"threadId\":\"t1\",\"messageId\":\"m1\",\"content\":\"world\"}\n\n",
      "event: citations\ndata: {\"type\":\"citations\",\"threadId\":\"t1\",\"messageId\":\"m1\",\"citations\":[{\"kind\":\"host\",\"id\":\"abc\"}]}\n\n",
      "event: done\ndata: {\"type\":\"done\",\"threadId\":\"t1\",\"messageId\":\"m1\",\"stopReason\":\"end_turn\",\"usage\":{\"totalTokens\":42}}\n\n",
    ]);
  }) as typeof fetch;

  const events: ChatSseEvent[] = [];
  await streamChatMessage("t1", "hi there", { onEvent: event => events.push(event) });

  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("/api/chat/threads/t1/messages");
  expect(calls[0]!.init.method).toBe("POST");
  expect(calls[0]!.init.credentials).toBe("include");
  const headers = calls[0]!.init.headers as Record<string, string>;
  expect(headers["x-opspilot-csrf"]).toBe("tok123");
  expect(headers["content-type"]).toBe("application/json");
  expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ content: "hi there" });

  expect(events.map(event => event.type)).toEqual(["status", "tool_start", "tool_result", "delta", "delta", "citations", "done"]);
  const deltas = events.filter((event): event is Extract<ChatSseEvent, { type: "delta" }> => event.type === "delta");
  expect(deltas.map(event => event.content).join("")).toBe("Hello world");
  const done = events.find(event => event.type === "done");
  expect(done && done.type === "done" && done.usage).toEqual({ totalTokens: 42 });
});

test("streamChatMessage fails closed with the hub code on 403 privacy_consent_required", async () => {
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ error: "Privacy consent is required before sending chat data to an external AI provider", code: "privacy_consent_required" }),
    { status: 403, headers: { "content-type": "application/json" } },
  )) as typeof fetch;
  const events: ChatSseEvent[] = [];
  let thrown: unknown = null;
  try {
    await streamChatMessage("t1", "hello", { onEvent: event => events.push(event) });
  } catch (cause) {
    thrown = cause;
  }
  expect(thrown).toBeInstanceOf(ApiError);
  expect((thrown as ApiError).code).toBe("privacy_consent_required");
  expect((thrown as ApiError).status).toBe(403);
  expect(events).toEqual([]);
});

test("streamChatMessage surfaces non-200 JSON errors with their code and status", async () => {
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ error: "Chat thread not found", code: "thread_not_found" }),
    { status: 404, headers: { "content-type": "application/json" } },
  )) as typeof fetch;
  let thrown: unknown = null;
  try {
    await streamChatMessage("missing", "hello");
  } catch (cause) {
    thrown = cause;
  }
  expect(thrown).toBeInstanceOf(ApiError);
  expect((thrown as ApiError).code).toBe("thread_not_found");
  expect((thrown as ApiError).status).toBe(404);
});

test("streamChatMessage aborts an in-flight stream when the signal fires", async () => {
  globalThis.fetch = ((url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal | null;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("event: status\ndata: {\"type\":\"status\",\"threadId\":\"t1\",\"messageId\":\"m1\",\"status\":\"started\"}\n\n"));
        signal?.addEventListener("abort", () => controller.error(new DOMException("The operation was aborted.", "AbortError")), { once: true });
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  }) as typeof fetch;

  const controller = new AbortController();
  const events: ChatSseEvent[] = [];
  const pending = streamChatMessage("t1", "hello", { signal: controller.signal, onEvent: event => {
    events.push(event);
    controller.abort();
  } });
  let thrown: unknown = null;
  try {
    await pending;
  } catch (cause) {
    thrown = cause;
  }
  expect(events.map(event => event.type)).toEqual(["status"]);
  expect(thrown).toBeTruthy();
  expect((thrown as Error).name).toBe("AbortError");
});

// ---------------------------------------------------------------------------
// Citation deep links (citationHref)
// ---------------------------------------------------------------------------

const CITED_ID = "11111111-2222-4333-8444-555555555555";

test("citationHref deep-links every citation kind to the referenced item", () => {
  expect(citationHref({ kind: "host", id: CITED_ID })).toBe(`/hosts?host=${CITED_ID}`);
  expect(citationHref({ kind: "incident", id: CITED_ID })).toBe(`/incidents?incident=${CITED_ID}`);
  expect(citationHref({ kind: "memory", id: CITED_ID })).toBe(`/memory?memory=${CITED_ID}`);
  expect(citationHref({ kind: "skill", id: "disk-pressure-playbook" })).toBe("/skills?skill=disk-pressure-playbook");
  expect(citationHref({ kind: "drift", id: CITED_ID })).toBe(`/drift?drift=${CITED_ID}`);
  expect(citationHref({ kind: "alert", id: `${CITED_ID}:cpu` })).toBe(`/hosts?host=${CITED_ID}&alert=cpu`);
  expect(citationHref({ kind: "evidence", id: CITED_ID })).toBe(`/incidents?evidence=${CITED_ID}`);
});

test("citationHref URL-encodes ids into the query value", () => {
  expect(citationHref({ kind: "host", id: "1abc:def" })).toBe("/hosts?host=1abc%3Adef");
  expect(citationHref({ kind: "skill", id: "slug_1.2-3" })).toBe("/skills?skill=slug_1.2-3");
});

test("citationHref falls back to the safe list route for empty or malformed ids", () => {
  const malformed = ["", "   ", "javascript:alert(1)", "../../etc/passwd", "a/b", "a\\b", "..", "with space", 'quote"', "x".repeat(200), null, undefined, 42];
  for (const id of malformed) {
    const href = citationHref({ kind: "host", id: id as string });
    expect(href).toBe("/hosts");
    expect(href!.startsWith("/hosts")).toBe(true);
  }
  expect(citationHref({ kind: "incident", id: "" })).toBe("/incidents");
  expect(citationHref({ kind: "memory", id: "" })).toBe("/memory");
  expect(citationHref({ kind: "skill", id: "" })).toBe("/skills");
  expect(citationHref({ kind: "drift", id: "" })).toBe("/drift");
  expect(citationHref({ kind: "evidence", id: "" })).toBe("/incidents");
  expect(citationHref({ kind: "alert", id: "not-a-composite" })).toBe("/incidents");
  expect(citationHref({ kind: "alert", id: "javascript:cpu" })).toBe("/incidents");
  expect(citationHref({ kind: "alert", id: `${CITED_ID}:bad metric!` })).toBe("/incidents");
});

test("citationHref returns null for citation kinds without a target page", () => {
  expect(citationHref({ kind: "tool", id: "list_hosts" })).toBeNull();
});

test("isSafeCitationId accepts UUIDs, slugs and alert composites only", () => {
  expect(isSafeCitationId(CITED_ID)).toBe(true);
  expect(isSafeCitationId("disk-pressure-playbook")).toBe(true);
  expect(isSafeCitationId(`${CITED_ID}:cpu`)).toBe(true);
  expect(isSafeCitationId("javascript:alert(1)")).toBe(false);
  expect(isSafeCitationId("JAVASCRIPT:x")).toBe(false);
  expect(isSafeCitationId("../..")).toBe(false);
  expect(isSafeCitationId("")).toBe(false);
  expect(isSafeCitationId(null)).toBe(false);
  expect(isSafeCitationId(42)).toBe(false);
});

test("safeCitationParam validates URL-decoded query values like the pages do", () => {
  expect(safeCitationParam(`?host=${CITED_ID}`, "host")).toBe(CITED_ID);
  expect(safeCitationParam(`?skill=${encodeURIComponent("1abc:def")}`, "skill")).toBe("1abc:def");
  expect(safeCitationParam("?host=javascript%3Aalert(1)", "host")).toBeNull();
  expect(safeCitationParam("?host=..%2F..%2Fetc", "host")).toBeNull();
  expect(safeCitationParam("?other=1", "host")).toBeNull();
  expect(safeCitationParam("", "host")).toBeNull();
  expect(safeCitationParam("?host=", "host")).toBeNull();
});

// ---------------------------------------------------------------------------
// Skill Markdown import/export
// ---------------------------------------------------------------------------

const sample = {
  slug: "disk-pressure-playbook",
  title: "Disk pressure playbook",
  description: "Triages disk pressure on a host.",
  triggers: ["disk pressure", "disk full", "df -h"],
  allowedTools: ["list_hosts", "disk_usage", "recent_logs"],
  contentMd: "# Disk pressure\n\n1. Check `df -h`.\n2. Inspect recent logs.",
};

test("skill Markdown export/import round-trips every field", () => {
  const exported = exportSkillMarkdown(sample);
  expect(exported.startsWith("---\n")).toBe(true);
  expect(exported).toContain("slug: disk-pressure-playbook");
  const parsed = parseSkillMarkdown(exported);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.draft.slug).toBe(sample.slug);
    expect(parsed.draft.title).toBe(sample.title);
    expect(parsed.draft.description).toBe(sample.description);
    expect(parsed.draft.triggers).toEqual(sample.triggers);
    expect(parsed.draft.allowedTools).toEqual(sample.allowedTools);
    expect(parsed.draft.contentMd).toBe(sample.contentMd);
  }
});

test("skill Markdown export/import round-trips empty lists and quoted scalars", () => {
  const exported = exportSkillMarkdown({ ...sample, triggers: [], allowedTools: [], title: 'Weird: "title" with, commas' });
  expect(exported).toContain("triggers: []");
  expect(exported).toContain("allowedTools: []");
  const parsed = parseSkillMarkdown(exported);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.draft.triggers).toEqual([]);
    expect(parsed.draft.allowedTools).toEqual([]);
    expect(parsed.draft.title).toBe('Weird: "title" with, commas');
  }
});

test("parseSkillMarkdown imports a bare Markdown file as body-only draft", () => {
  const parsed = parseSkillMarkdown("# Just a playbook\n\nDo the thing.");
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.draft.contentMd).toBe("# Just a playbook\n\nDo the thing.");
    expect(parsed.draft.slug).toBeUndefined();
    expect(parsed.draft.allowedTools).toEqual([]);
  }
});

test("parseSkillMarkdown supports inline flow lists in frontmatter", () => {
  const parsed = parseSkillMarkdown("---\nslug: s1\ntitle: T\ndescription: D\ntriggers: [alpha, beta]\nallowedTools: [list_hosts]\n---\n\nBody text.");
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.draft.triggers).toEqual(["alpha", "beta"]);
    expect(parsed.draft.allowedTools).toEqual(["list_hosts"]);
  }
});

test("parseSkillMarkdown rejects malformed input (negative cases)", () => {
  expect(parseSkillMarkdown("")).toMatchObject({ ok: false });
  expect(parseSkillMarkdown("---\nslug: bad slug!\n---\n\nBody").ok).toBe(false);
  const badTool = parseSkillMarkdown("---\nslug: ok-slug\nallowedTools:\n  - exec_shell\n---\n\nBody");
  expect(badTool.ok).toBe(false);
  if (!badTool.ok) expect(badTool.error).toContain("exec_shell");
  const unterminated = parseSkillMarkdown("---\nslug: ok-slug\ntitle: T\n\nBody never closed");
  expect(unterminated.ok).toBe(false);
  if (!unterminated.ok) expect(unterminated.error).toContain("Unterminated frontmatter");
  const badLine = parseSkillMarkdown("---\nthis is not a key value line\n---\n\nBody");
  expect(badLine.ok).toBe(false);
  const dupTriggers = parseSkillMarkdown("---\nslug: ok-slug\ntriggers:\n  - same\n  - same\n---\n\nBody");
  expect(dupTriggers.ok).toBe(false);
  if (!dupTriggers.ok) expect(dupTriggers.error).toContain("Duplicate");
  const emptyBody = parseSkillMarkdown("---\nslug: ok-slug\ntitle: T\ndescription: D\n---\n\n   \n");
  expect(emptyBody.ok).toBe(false);
  if (!emptyBody.ok) expect(emptyBody.error).toContain("empty");
  const bigBody = parseSkillMarkdown(`---\nslug: ok-slug\n---\n\n${"x".repeat(16001)}`);
  expect(bigBody.ok).toBe(false);
  const orphanItem = parseSkillMarkdown("---\n  - orphan\n---\n\nBody");
  expect(orphanItem.ok).toBe(false);
});

// ---------------------------------------------------------------------------
// AssistantChat & SkillsManager DOM scenarios (Findings 3, 4, 5)
// ---------------------------------------------------------------------------

async function uiScenario(name: string) {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", new URL("../apps/web/test-fixtures/assistant-ui.tsx", import.meta.url).pathname, name],
    {
      env: { PATH: process.env.PATH || "", NODE_ENV: "development" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(`Assistant UI scenario ${name} failed: ${stderr || stdout}`);
  return JSON.parse(stdout) as Record<string, unknown>;
}

test("AssistantChat retains SSE error notice after stream completes and live turn clears", async () => {
  const { alerts, liveElements } = await uiScenario("chat-sse-error");
  expect(liveElements).toBe(0);
  expect((alerts as string[]).some((text) => text.includes("provider_http") && text.includes("Upstream returned 502"))).toBe(true);
});

test("AssistantChat resets pinned model to null when switching thread provider", async () => {
  const { patchBodies, thread } = await uiScenario("chat-provider-switch");
  expect(patchBodies).toEqual([
    { providerId: "22222222-2222-4222-8222-222222222222", model: null },
  ]);
  expect((thread as { providerId: string; model: string | null }).model).toBeNull();
});

test("SkillsManager surfaces invalid .md import error when the editor drawer is closed", async () => {
  const { alerts, editorOpen } = await uiScenario("skills-import-error");
  expect(editorOpen).toBe(false);
  expect((alerts as string[]).some((text) => text.includes("Import failed:"))).toBe(true);
});

// ---------------------------------------------------------------------------
// Citation deep-link DOM regressions (PR #67)
// ---------------------------------------------------------------------------

async function citationUiScenario(name: string) {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", new URL("../apps/web/test-fixtures/citation-links-ui.tsx", import.meta.url).pathname, name],
    {
      env: { PATH: process.env.PATH || "", NODE_ENV: "development" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(`Citation UI scenario ${name} failed: ${stderr || stdout}`);
  return JSON.parse(stdout) as Record<string, unknown>;
}

test("IncidentsPage honors ?incident= once without locking subsequent incident selection", async () => {
  const { initialTitle, afterClickTitle } = await citationUiScenario("incidents-incident-param");
  expect(initialTitle).toBe("Second disk pressure");
  expect(afterClickTitle).toBe("First CPU spike");
});

test("IncidentsPage ?evidence= waits for incidents to load and survives list refreshes", async () => {
  const { selectedTitle, highlighted, focusedEvidence, afterClickTitle } = await citationUiScenario("incidents-evidence-param");
  expect(selectedTitle).toBe("Second disk pressure");
  expect(highlighted).toBe(true);
  expect(focusedEvidence).toBe(true);
  expect(afterClickTitle).toBe("First CPU spike");
});

test("MemoryPage scrolls and focuses ?memory= once without stealing focus on search updates", async () => {
  const { initialScrollCalls, initialFocusedCard, afterSearchScrollCalls, searchRetainedFocus } = await citationUiScenario("memory-param-focus");
  expect(initialScrollCalls).toBe(1);
  expect(initialFocusedCard).toBe(true);
  expect(afterSearchScrollCalls).toBe(1);
  expect(searchRetainedFocus).toBe(true);
});
