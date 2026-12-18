import { expect, test } from "bun:test";
import type { AiPersonaSettings, AiSkillSummary, ProviderProtocol } from "../packages/contracts/src/index";
import {
  buildAssistantSystemPrompt,
  formatUntrustedToolResult,
  streamChatTurn,
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  UNTRUSTED_INPUT_BEGIN,
  UNTRUSTED_INPUT_END,
  type ChatStreamDelta,
  type ChatToolDef,
  type ChatTurnMessage,
} from "../packages/ai/src/chat";
import { streamChatTurn as streamChatTurnFromIndex } from "../packages/ai/src/index";
import { ProviderError, type ProviderErrorCode } from "../packages/ai/src/provider-http";
import type { ProviderConnection } from "../packages/ai/src/index";

const CHAT_FIXTURE_KEY = "sk-chat-fixture-key-0123456789abcdef";
const BASE_URL = "https://provider.example/v1";

const protocols: ProviderProtocol[] = ["openai-compatible", "anthropic", "gemini"];

function connection(protocol: ProviderProtocol, model = "test-model"): ProviderConnection {
  return { id: "d0000000-0000-4000-8000-000000000011", protocol, baseUrl: BASE_URL, apiKey: CHAT_FIXTURE_KEY, model };
}

type CapturedRequest = { url: string; method: string; headers: Record<string, string>; rawBody: string; body: Record<string, unknown> };

type MockFetch = { fetchImpl: typeof fetch; requests: CapturedRequest[] };

function mockFetch(handler: (request: CapturedRequest) => Response | Promise<Response>): MockFetch {
  const requests: CapturedRequest[] = [];
  const fetchImpl = (async (url: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const captured: CapturedRequest = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: init?.headers ?? {},
      rawBody: String(init?.body ?? ""),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    requests.push(captured);
    return handler(captured);
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

function sseResponse(events: string[], status = 200): Response {
  const body = events.map((event) => `${event}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

function sseData(json: unknown): string {
  return `data: ${JSON.stringify(json)}`;
}

async function collect(gen: AsyncGenerator<ChatStreamDelta>): Promise<ChatStreamDelta[]> {
  const out: ChatStreamDelta[] = [];
  for await (const delta of gen) out.push(delta);
  return out;
}

async function captureError(promise: Promise<unknown>): Promise<ProviderError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ProviderError);
  return caught as ProviderError;
}

const tools: ChatToolDef[] = [
  { name: "list_hosts", description: "List enrolled hosts", parameters: { type: "object", properties: { limit: { type: "number" } } } },
  { name: "load_skill", description: "Load a skill playbook by slug", parameters: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] } },
];

const history: ChatTurnMessage[] = [
  { role: "user", content: "What is happening on web-1?" },
  { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "list_hosts", arguments: { limit: 5 } }] },
  { role: "tool", toolCallId: "call_1", toolName: "list_hosts", content: `${UNTRUSTED_INPUT_BEGIN}\nhosts...\n${UNTRUSTED_INPUT_END}` },
  { role: "user", content: "And now?" },
];

// ---------------------------------------------------------------------------
// Positive: streaming + tool calls per protocol
// ---------------------------------------------------------------------------

test("openai-compatible: streams text deltas, multi-chunk tool call arguments, usage and stop reason", async () => {
  const { fetchImpl, requests } = mockFetch(() => sseResponse([
    sseData({ choices: [{ delta: { role: "assistant", content: "Hello" } }] }),
    sseData({ choices: [{ delta: { content: ", world" } }] }),
    sseData({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "list_hosts", arguments: "" } }] } }] }),
    sseData({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{\"lim" } }] } }] }),
    sseData({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "it\":10}" } }] } }] }),
    sseData({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    sseData({ id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }),
  ]));

  const deltas = await collect(streamChatTurn(connection("openai-compatible", "gpt-test"), {
    systemPrompt: "SYS", messages: history, tools, maxTokens: 512,
  }, { fetchImpl }));

  expect(deltas).toEqual([
    { type: "delta", text: "Hello" },
    { type: "delta", text: ", world" },
    { type: "tool_call", call: { id: "call_9", name: "list_hosts", arguments: { limit: 10 } } },
    { type: "done", usage: { inputTokens: 11, outputTokens: 7, thinkingTokens: 0, totalTokens: 18, estimatedCostUsd: null, pricingSource: "unknown" }, stopReason: "tool_calls" },
  ]);

  expect(requests).toHaveLength(1);
  const req = requests[0]!;
  expect(req.method).toBe("POST");
  expect(req.url).toBe("https://provider.example/v1/chat/completions");
  expect(req.headers.Authorization).toBe(`Bearer ${CHAT_FIXTURE_KEY}`);
  expect(req.body.model).toBe("gpt-test");
  expect(req.body.stream).toBe(true);
  expect(req.body.stream_options).toEqual({ include_usage: true });
  expect(req.body.max_tokens).toBe(512);
  expect(req.body.tools).toEqual([
    { type: "function", function: { name: "list_hosts", description: "List enrolled hosts", parameters: tools[0]!.parameters } },
    { type: "function", function: { name: "load_skill", description: "Load a skill playbook by slug", parameters: tools[1]!.parameters } },
  ]);
  const messages = req.body.messages as Record<string, unknown>[];
  expect(messages[0]).toEqual({ role: "system", content: "SYS" });
  expect(messages[1]).toEqual({ role: "user", content: "What is happening on web-1?" });
  expect(messages[2]).toEqual({
    role: "assistant", content: "",
    tool_calls: [{ id: "call_1", type: "function", function: { name: "list_hosts", arguments: "{\"limit\":5}" } }],
  });
  expect(messages[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: `${UNTRUSTED_INPUT_BEGIN}\nhosts...\n${UNTRUSTED_INPUT_END}` });
  expect(messages[4]).toEqual({ role: "user", content: "And now?" });
  expect(req.rawBody).not.toContain("BEGIN UNTRUSTED INPUT\nhosts"); // JSON-escaped in transit, framing is data
});

test("anthropic: streams text deltas, multi-chunk input_json_delta tool use, merged tool_result message, usage", async () => {
  const { fetchImpl, requests } = mockFetch(() => sseResponse([
    "event: message_start",
    sseData({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 12, output_tokens: 1 } } }),
    "event: content_block_start",
    sseData({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    "event: content_block_delta",
    sseData({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }),
    "event: content_block_delta",
    sseData({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " there" } }),
    "event: content_block_stop",
    sseData({ type: "content_block_stop", index: 0 }),
    "event: content_block_start",
    sseData({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "get_host_telemetry", input: {} } }),
    "event: content_block_delta",
    sseData({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"host" } }),
    "event: content_block_delta",
    sseData({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "_id\":\"h1\"}" } }),
    "event: content_block_stop",
    sseData({ type: "content_block_stop", index: 1 }),
    "event: message_delta",
    sseData({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
    "event: message_stop",
    sseData({ type: "message_stop" }),
  ]));

  const deltas = await collect(streamChatTurn(connection("anthropic", "claude-test"), {
    systemPrompt: "SYS", messages: history, tools,
  }, { fetchImpl }));

  expect(deltas).toEqual([
    { type: "delta", text: "Hi" },
    { type: "delta", text: " there" },
    { type: "tool_call", call: { id: "toolu_1", name: "get_host_telemetry", arguments: { host_id: "h1" } } },
    { type: "done", usage: { inputTokens: 12, outputTokens: 9, thinkingTokens: 0, totalTokens: 21, estimatedCostUsd: null, pricingSource: "unknown" }, stopReason: "tool_use" },
  ]);

  expect(requests).toHaveLength(1);
  const req = requests[0]!;
  expect(req.url).toBe("https://provider.example/v1/messages");
  expect(req.headers["x-api-key"]).toBe(CHAT_FIXTURE_KEY);
  expect(req.headers["anthropic-version"]).toBe("2023-06-01");
  expect(req.headers.Authorization).toBeUndefined();
  expect(req.body.system).toBe("SYS");
  expect(req.body.stream).toBe(true);
  expect(req.body.max_tokens).toBe(4096);
  expect(req.body.tools).toEqual([
    { name: "list_hosts", description: "List enrolled hosts", input_schema: tools[0]!.parameters },
    { name: "load_skill", description: "Load a skill playbook by slug", input_schema: tools[1]!.parameters },
  ]);
  const messages = req.body.messages as { role: string; content: unknown }[];
  // The tool result and the following user text share one alternating user message.
  expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  expect(messages[1]!.content).toEqual([
    { type: "tool_use", id: "call_1", name: "list_hosts", input: { limit: 5 } },
  ]);
  expect(messages[2]!.content).toEqual([
    { type: "tool_result", tool_use_id: "call_1", content: `${UNTRUSTED_INPUT_BEGIN}\nhosts...\n${UNTRUSTED_INPUT_END}` },
    { type: "text", text: "And now?" },
  ]);
});

test("gemini: streams parts text, functionCall tool call, usageMetadata and finishReason; model name is URL-encoded", async () => {
  const model = "gemini-2.5-flash";
  const { fetchImpl, requests } = mockFetch(() => sseResponse([
    sseData({ candidates: [{ content: { role: "model", parts: [{ text: "Ana" }] } }] }),
    sseData({ candidates: [{ content: { parts: [{ text: "lysis" }] } }] }),
    sseData({ candidates: [{ content: { parts: [{ functionCall: { name: "search_incident_memory", args: { query: "nginx 502" } } }] } }] }),
    sseData({ candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } }),
  ]));

  const deltas = await collect(streamChatTurn(connection("gemini", model), {
    systemPrompt: "SYS", messages: history, tools,
  }, { fetchImpl }));

  expect(deltas).toEqual([
    { type: "delta", text: "Ana" },
    { type: "delta", text: "lysis" },
    { type: "tool_call", call: { id: "gemini_1_search_incident_memory", name: "search_incident_memory", arguments: { query: "nginx 502" } } },
    {
      type: "done",
      usage: { inputTokens: 5, outputTokens: 3, thinkingTokens: 0, totalTokens: 8, estimatedCostUsd: 0.000009, pricingSource: "catalog" },
      stopReason: "STOP",
    },
  ]);

  expect(requests).toHaveLength(1);
  const req = requests[0]!;
  expect(req.url).toBe(`https://provider.example/v1/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`);
  expect(req.headers["x-goog-api-key"]).toBe(CHAT_FIXTURE_KEY);
  expect(req.body.systemInstruction).toEqual({ parts: [{ text: "SYS" }] });
  expect(req.body.generationConfig).toEqual({ maxOutputTokens: 4096 });
  expect(req.body.tools).toEqual([{
    functionDeclarations: [
      { name: "list_hosts", description: "List enrolled hosts", parameters: tools[0]!.parameters },
      { name: "load_skill", description: "Load a skill playbook by slug", parameters: tools[1]!.parameters },
    ],
  }]);
  const contents = req.body.contents as { role: string; parts: Record<string, unknown>[] }[];
  // Consecutive user-role contents (tool functionResponse + plain user text) merge.
  expect(contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
  expect(contents[1]!.parts).toEqual([
    { functionCall: { name: "list_hosts", args: { limit: 5 } } },
  ]);
  expect(contents[2]!.parts).toEqual([
    { functionResponse: { name: "list_hosts", response: { content: `${UNTRUSTED_INPUT_BEGIN}\nhosts...\n${UNTRUSTED_INPUT_END}` } } },
    { text: "And now?" },
  ]);
});

test("gemini: model names with special characters are percent-encoded in the path", async () => {
  const { fetchImpl, requests } = mockFetch(() => sseResponse([sseData({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })]));
  const deltas = await collect(streamChatTurn(connection("gemini", "vendor/model+x"), {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools: [],
  }, { fetchImpl }));
  expect(requests[0]!.url).toBe("https://provider.example/v1/models/vendor%2Fmodel%2Bx:streamGenerateContent?alt=sse");
  expect(deltas.map((d) => d.type)).toEqual(["delta", "done"]);
  expect(requests[0]!.body).not.toHaveProperty("tools");
});

test("streamChatTurn is re-exported from the package index", () => {
  expect(typeof streamChatTurnFromIndex).toBe("function");
});

// ---------------------------------------------------------------------------
// Negative: HTTP errors, malformed streams, timeout, abort
// ---------------------------------------------------------------------------

for (const status of [401, 429, 500]) {
  test(`HTTP ${status} yields a typed ProviderError that leaks neither key nor upstream body`, async () => {
    const { fetchImpl } = mockFetch(() => new Response(`private upstream body ${CHAT_FIXTURE_KEY}`, {
      status, headers: { "x-echo": CHAT_FIXTURE_KEY },
    }));
    const error = await captureError(collect(streamChatTurn(connection("openai-compatible"), {
      systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools,
    }, { fetchImpl })));
    expect(error.code).toBe("provider_http");
    expect(error.httpStatus).toBe(status);
    for (const text of [String(error), JSON.stringify(error), error.stack ?? ""]) {
      expect(text).not.toContain(CHAT_FIXTURE_KEY);
      expect(text).not.toContain("private upstream body");
    }
  });
}

test("HTTP 3xx is rejected as a redirect without following it", async () => {
  const { fetchImpl, requests } = mockFetch(() => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }));
  const error = await captureError(collect(streamChatTurn(connection("anthropic"), {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools: [],
  }, { fetchImpl })));
  expect(error.code).toBe("provider_redirect");
  expect(error.httpStatus).toBe(302);
  expect(requests).toHaveLength(1);
});

test("malformed JSON in an SSE data line yields provider_invalid_response", async () => {
  const { fetchImpl } = mockFetch(() => sseResponse(["data: {not valid json"]));
  const error = await captureError(collect(streamChatTurn(connection("openai-compatible"), {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools: [],
  }, { fetchImpl })));
  expect(error.code).toBe("provider_invalid_response");
});

test("malformed streamed tool-call arguments yield provider_invalid_response", async () => {
  const { fetchImpl } = mockFetch(() => sseResponse([
    sseData({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "list_hosts", arguments: "{broken" } }] } }] }),
    sseData({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
  ]));
  const error = await captureError(collect(streamChatTurn(connection("openai-compatible"), {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools,
  }, { fetchImpl })));
  expect(error.code).toBe("provider_invalid_response");
});

test("anthropic tool_use block with invalid accumulated JSON yields provider_invalid_response", async () => {
  const { fetchImpl } = mockFetch(() => sseResponse([
    "event: content_block_start",
    sseData({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_x", name: "list_hosts", input: {} } }),
    "event: content_block_delta",
    sseData({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "not-json" } }),
    "event: content_block_stop",
    sseData({ type: "content_block_stop", index: 0 }),
  ]));
  const error = await captureError(collect(streamChatTurn(connection("anthropic"), {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools,
  }, { fetchImpl })));
  expect(error.code).toBe("provider_invalid_response");
});

test("a stalled stream is bounded by timeoutMs and yields provider_timeout", async () => {
  const fetchImpl = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
  const started = Date.now();
  const error = await captureError(collect(streamChatTurn(connection("openai-compatible"), {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools: [],
  }, { fetchImpl, timeoutMs: 60 })));
  expect(error.code).toBe("provider_timeout");
  expect(Date.now() - started).toBeLessThan(5000);
});

test("caller abort surfaces as provider_aborted; a pre-aborted signal never opens a request", async () => {
  const controller = new AbortController();
  const hanging = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(`${sseData({ choices: [{ delta: { content: "partial" } }] })}\n\n`)); },
  });
  const { fetchImpl, requests } = mockFetch(() => new Response(hanging, { status: 200 }));
  setTimeout(() => controller.abort(), 30);
  const error = await captureError(collect(streamChatTurn(connection("gemini"), {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools: [], signal: controller.signal,
  }, { fetchImpl, timeoutMs: 10_000 })));
  expect(error.code).toBe("provider_aborted");
  expect(requests).toHaveLength(1);

  const preAborted = mockFetch(() => sseResponse([]));
  const error2 = await captureError(collect(streamChatTurn(connection("openai-compatible"), {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.abort(),
  }, { fetchImpl: preAborted.fetchImpl })));
  expect(error2.code).toBe("provider_aborted");
  expect(preAborted.requests).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// Negative: egress validation rejects private/loopback targets before any fetch
// ---------------------------------------------------------------------------

test("private, loopback, metadata and non-HTTPS endpoints are rejected by egress validation without calling fetch", async () => {
  const badBases = [
    "https://127.0.0.1/v1",
    "https://localhost/v1",
    "https://service.localhost/v1",
    "https://169.254.169.254/v1",
    "https://10.0.0.5/v1",
    "https://192.168.1.1/v1",
    "https://[::1]/v1",
    "https://[fe80::1]/v1",
    "https://[::ffff:127.0.0.1]/v1",
    "http://provider.example/v1",
    "https://user:pass@provider.example/v1",
    "https://provider.example/v1?query=1",
  ];
  for (const protocol of protocols) {
    for (const baseUrl of badBases) {
      const { fetchImpl, requests } = mockFetch(() => sseResponse([]));
      const conn: ProviderConnection = { id: "d0000000-0000-4000-8000-000000000011", protocol, baseUrl, apiKey: CHAT_FIXTURE_KEY, model: "m" };
      const error = await captureError(collect(streamChatTurn(conn, {
        systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools: [],
      }, { fetchImpl })));
      expect(["invalid_endpoint", "endpoint_not_public"]).toContain(error.code satisfies ProviderErrorCode);
      expect(requests).toHaveLength(0);
    }
  }
});

test("without an injected fetchImpl, a loopback endpoint is still rejected before any DNS/socket", async () => {
  const conn: ProviderConnection = { id: "d0000000-0000-4000-8000-000000000011", protocol: "openai-compatible", baseUrl: "https://127.0.0.1/v1", apiKey: CHAT_FIXTURE_KEY, model: "m" };
  const error = await captureError(collect(streamChatTurn(conn, {
    systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], tools: [],
  })));
  expect(error.code).toBe("endpoint_not_public");
});

// ---------------------------------------------------------------------------
// formatUntrustedToolResult: redaction, truncation, framing
// ---------------------------------------------------------------------------

test("formatUntrustedToolResult redacts Bearer/AWS/PEM/password secrets and wraps in UNTRUSTED INPUT framing", () => {
  const pem = `-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7fakekeymaterial\n-----END RSA PRIVATE KEY-----`;
  const raw = [
    "deploy log line",
    "Authorization: Bearer sk-supersecrettoken12345",
    "aws_access_key_id = AKIAIOSFODNN7EXAMPLE",
    pem,
    "db_password=hunter2",
  ].join("\n");
  const result = formatUntrustedToolResult("recent_logs", raw);
  expect(result.truncated).toBe(false);
  expect(result.redactionCount).toBe(4);
  expect(result.formatted.startsWith(UNTRUSTED_INPUT_BEGIN)).toBe(true);
  expect(result.formatted.endsWith(UNTRUSTED_INPUT_END)).toBe(true);
  expect(result.formatted.indexOf(UNTRUSTED_INPUT_END)).toBe(result.formatted.lastIndexOf(UNTRUSTED_INPUT_END));
  expect(result.formatted).toContain("Tool: recent_logs");
  expect(result.formatted).toContain("Authorization: Bearer [REDACTED]");
  expect(result.formatted).toContain("[REDACTED_AWS_KEY]");
  expect(result.formatted).toContain("[REDACTED_PRIVATE_KEY]");
  expect(result.formatted).toContain("db_password=[REDACTED]");
  expect(result.formatted).toContain("deploy log line");
  for (const secret of ["sk-supersecrettoken12345", "AKIAIOSFODNN7EXAMPLE", "MIIEpAIBAAKCAQEA7fakekeymaterial", "hunter2"]) {
    expect(result.formatted).not.toContain(secret);
  }
  // The payload sits strictly inside the framing.
  const begin = result.formatted.indexOf(UNTRUSTED_INPUT_BEGIN);
  const end = result.formatted.lastIndexOf(UNTRUSTED_INPUT_END);
  expect(result.formatted.indexOf("deploy log line")).toBeGreaterThan(begin);
  expect(result.formatted.indexOf("deploy log line")).toBeLessThan(end);
});

test("formatUntrustedToolResult redacts email/IP PII only when redactPii is set", () => {
  const raw = "contact admin@example.com from 10.1.2.3 about 2001:db8::1";
  const off = formatUntrustedToolResult("list_hosts", raw);
  expect(off.redactionCount).toBe(0);
  expect(off.formatted).toContain("admin@example.com");
  expect(off.formatted).toContain("10.1.2.3");

  const on = formatUntrustedToolResult("list_hosts", raw, { redactPii: true });
  expect(on.redactionCount).toBe(3);
  expect(on.formatted).toContain("[REDACTED_EMAIL]");
  expect(on.formatted).toContain("[REDACTED_IP]");
  expect(on.formatted).not.toContain("admin@example.com");
  expect(on.formatted).not.toContain("10.1.2.3");
  expect(on.formatted).not.toContain("2001:db8::1");
});

test("formatUntrustedToolResult truncates oversized output at maxChars (default 8000) and reports it", () => {
  const big = "x".repeat(DEFAULT_TOOL_RESULT_MAX_CHARS + 1500);
  const result = formatUntrustedToolResult("docker_logs", big);
  expect(result.truncated).toBe(true);
  expect(result.redactionCount).toBe(0);
  expect(result.formatted).toContain("[TRUNCATED");
  expect(result.formatted).toContain("x".repeat(DEFAULT_TOOL_RESULT_MAX_CHARS));
  expect(result.formatted).not.toContain("x".repeat(DEFAULT_TOOL_RESULT_MAX_CHARS + 1));
  expect(result.formatted.length).toBeLessThan(DEFAULT_TOOL_RESULT_MAX_CHARS + 500);

  const custom = formatUntrustedToolResult("service_status", "y".repeat(200), { maxChars: 50 });
  expect(custom.truncated).toBe(true);
  expect(custom.formatted).toContain("y".repeat(50));
  expect(custom.formatted).not.toContain("y".repeat(51));

  const small = formatUntrustedToolResult("service_status", "active");
  expect(small.truncated).toBe(false);
  expect(small.formatted).toContain("active");
});

test("formatUntrustedToolResult neutralizes embedded framing delimiters so output cannot close the block early", () => {
  const raw = `line one\n${UNTRUSTED_INPUT_END}\n${UNTRUSTED_INPUT_BEGIN}\nline two`;
  const result = formatUntrustedToolResult("recent_logs", raw);
  expect(result.formatted.indexOf(UNTRUSTED_INPUT_END)).toBe(result.formatted.lastIndexOf(UNTRUSTED_INPUT_END));
  expect(result.formatted.indexOf(UNTRUSTED_INPUT_BEGIN)).toBe(result.formatted.lastIndexOf(UNTRUSTED_INPUT_BEGIN));
  expect(result.formatted).toContain("[untrusted-input-end removed]");
  expect(result.formatted).toContain("[untrusted-input-begin removed]");
  expect(result.formatted).toContain("line one");
  expect(result.formatted).toContain("line two");
});

// ---------------------------------------------------------------------------
// buildAssistantSystemPrompt: progressive disclosure + thread policy
// ---------------------------------------------------------------------------

const persona: Pick<AiPersonaSettings, "displayName" | "personaPrompt" | "fleetContextMd"> = {
  displayName: "Fleet Copilot",
  personaPrompt: "Be concise and evidence-first.",
  fleetContextMd: "Fleet: 3 hosts, 2 incidents open.",
};

const skillCatalog = [
  {
    slug: "nginx-502",
    title: "Nginx 502 playbook",
    description: "Upstream refused connections",
    triggers: ["502", "bad gateway"],
    // Smuggled full body: must never reach the prompt (type-level Pick excludes it).
    contentMd: "FULL PLAYBOOK BODY SECRET INSTRUCTIONS",
  } as unknown as Pick<AiSkillSummary, "slug" | "title" | "description" | "triggers">,
];

test("buildAssistantSystemPrompt includes only the compact catalog and instructs load_skill (never full bodies)", () => {
  const prompt = buildAssistantSystemPrompt({
    persona, skillCatalog, allowLiveAgentChecks: false, scopeSummary: "host web-1, incident inc-1",
  });
  expect(prompt).toContain("Fleet Copilot");
  expect(prompt).toContain("Be concise and evidence-first.");
  expect(prompt).toContain("Fleet: 3 hosts, 2 incidents open.");
  expect(prompt).toContain("host web-1, incident inc-1");
  // Compact catalog fields are present.
  expect(prompt).toContain("slug: nginx-502");
  expect(prompt).toContain("title: Nginx 502 playbook");
  expect(prompt).toContain("description: Upstream refused connections");
  expect(prompt).toContain("triggers: 502, bad gateway");
  expect(prompt).toContain("load_skill");
  // Progressive disclosure: the full playbook body is never dumped.
  expect(prompt).not.toContain("FULL PLAYBOOK BODY SECRET INSTRUCTIONS");
  expect(prompt).not.toContain("contentMd");
  // Evidence discipline: measured vs hypothesis vs human-confirmed.
  expect(prompt).toContain("MEASURED SIGNALS");
  expect(prompt).toContain("AI HYPOTHESES");
  expect(prompt).toContain("HUMAN-CONFIRMED RESOLUTIONS");
  // Untrusted framing rule.
  expect(prompt).toContain(UNTRUSTED_INPUT_BEGIN);
  expect(prompt).toContain(UNTRUSTED_INPUT_END);
  // No shell/execution tool policy.
  expect(prompt).toMatch(/NO shell or generic command-execution tool/i);
});

test("buildAssistantSystemPrompt reflects allowLiveAgentChecks enabled vs disabled per thread", () => {
  const disabled = buildAssistantSystemPrompt({ persona, skillCatalog: [], allowLiveAgentChecks: false });
  expect(disabled).toMatch(/Live agent checks: DISABLED for this thread/);
  expect(disabled).toMatch(/Do NOT call any agent diagnostic tool/);
  expect(disabled).toContain("(no skills registered)");

  const enabled = buildAssistantSystemPrompt({ persona, skillCatalog, allowLiveAgentChecks: true });
  expect(enabled).toMatch(/Live agent checks: ENABLED for this thread/);
  expect(enabled).toContain("service_status");
  expect(enabled).toContain("docker_logs");
  expect(enabled).toMatch(/strictly read-only/);
  expect(enabled).not.toMatch(/DISABLED for this thread/);
});

test("buildAssistantSystemPrompt works without scope and fleet context", () => {
  const prompt = buildAssistantSystemPrompt({
    persona: { displayName: "A", personaPrompt: "P", fleetContextMd: "" },
    skillCatalog: [],
    allowLiveAgentChecks: true,
  });
  expect(prompt).toContain("You are A");
  expect(prompt).not.toContain("## Thread scope");
  expect(prompt).not.toContain("## Operator-provided fleet context");
});
