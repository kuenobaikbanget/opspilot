/**
 * Phase 3 assistant chat streaming client.
 *
 * `POST /api/chat/threads/:id/messages` is an SSE endpoint that ALSO requires the
 * `x-opspilot-csrf` header and the session cookies. `EventSource` cannot send
 * custom headers, so this module uses `fetch()` with `credentials: "include"`,
 * echoes the CSRF double-submit cookie, and parses the `ReadableStream` manually.
 *
 * Wire format (see packages/contracts/src/assistant.ts): every frame is
 * `event: <type>\ndata: <json>\n\n` and decodes to a `ChatSseEvent`.
 *
 * Fail-closed: non-200 responses (including `403 privacy_consent_required`) are
 * parsed as JSON and rethrown as `ApiError` with the hub's `code` preserved, so
 * the UI can show a clean consent banner instead of a generic failure.
 */

import type { ChatSseEvent } from "@opspilot/contracts";
import { ApiError, csrfTokenFromCookie } from "./api";

/** One raw SSE frame: the `event:` field plus the accumulated `data:` payload. */
export type RawSseFrame = { event: string; data: string };

export type SseParseResult = { frames: RawSseFrame[]; rest: string };

/** Splits a line ending run into the line break and its length. Handles \n, \r\n and \r. */
function lineBreakAt(text: string, index: number): number {
  if (text[index] === "\r" && text[index + 1] === "\n") return 2;
  return 1;
}

/** Finds the end of the first complete frame (a blank line) in `buffer`, or -1. */
function frameEnd(buffer: string): { end: number; next: number } | null {
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] !== "\n" && buffer[i] !== "\r") continue;
    const width = lineBreakAt(buffer, i);
    const next = i + width;
    if (next >= buffer.length) return null; // possible partial break at the very end; wait for more data
    if (buffer[next] === "\n" || buffer[next] === "\r") {
      const second = lineBreakAt(buffer, next);
      return { end: i, next: next + second };
    }
  }
  return null;
}

/** Parses one frame body (without the trailing blank line) into event/data fields. */
function parseFrameBody(raw: string): RawSseFrame | null {
  let event = "message";
  const dataLines: string[] = [];
  let start = 0;
  while (start <= raw.length) {
    let end = raw.indexOf("\n", start);
    let lineEnd = end;
    if (end === -1) { end = raw.length; lineEnd = raw.length; }
    let line = raw.slice(start, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.length) {
      if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "data") dataLines.push(value);
        // other fields (id:, retry:) are ignored
      }
    }
    if (end >= raw.length) break;
    start = end + 1;
  }
  if (!dataLines.length) return null;
  return { event, data: dataLines.join("\n") };
}

/**
 * Incremental SSE chunk parser. Feed the accumulated buffer; returns every
 * complete `event:`/`data:` frame and the unparsed remainder (`rest`) to carry
 * over to the next chunk. Multi-line `data:` fields and comment lines (`:`)
 * follow the SSE spec; a frame without data is dropped.
 */
export function parseSseChunk(buffer: string): SseParseResult {
  const frames: RawSseFrame[] = [];
  let rest = buffer;
  for (;;) {
    const found = frameEnd(rest);
    if (!found) break;
    const frame = parseFrameBody(rest.slice(0, found.end));
    if (frame) frames.push(frame);
    rest = rest.slice(found.next);
  }
  return { frames, rest };
}

/** Decodes a raw frame's JSON payload into a typed `ChatSseEvent`; null when malformed. */
export function decodeSseEvent(frame: RawSseFrame): ChatSseEvent | null {
  if (frame.event && !/^[a-z_]{1,40}$/.test(frame.event)) return null;
  try {
    const parsed: unknown = JSON.parse(frame.data);
    if (typeof parsed === "object" && parsed !== null && typeof (parsed as { type?: unknown }).type === "string") {
      return parsed as ChatSseEvent;
    }
  } catch {
    // fall through
  }
  return null;
}

export type StreamChatMessageOptions = {
  /** Called for every decoded `ChatSseEvent` in stream order (`status`, `tool_start`, `tool_result`, `delta`, `citations`, `done`, `error`). */
  onEvent?: (event: ChatSseEvent) => void;
  /** AbortSignal to cancel the in-flight turn (Stop button). */
  signal?: AbortSignal;
};

/**
 * Posts a user message to `/api/chat/threads/:id/messages` and consumes the SSE
 * stream, invoking `onEvent` for each `ChatSseEvent` until the stream closes.
 *
 * Throws `ApiError` (with `code`, e.g. `privacy_consent_required` on 403) for
 * non-200 responses, and rethrows abort errors when `signal` fires.
 */
export async function streamChatMessage(threadId: string, content: string, options: StreamChatMessageOptions = {}): Promise<void> {
  const { onEvent, signal } = options;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  // State-changing request: echo the session-bound CSRF double-submit cookie.
  const csrf = csrfTokenFromCookie();
  if (csrf) headers["x-opspilot-csrf"] = csrf;
  const response = await fetch(`/api/chat/threads/${encodeURIComponent(threadId)}/messages`, {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify({ content }),
    cache: "no-store",
    signal,
  });
  signal?.throwIfAborted();
  if (response.status === 401) {
    if (typeof window !== "undefined") window.dispatchEvent(new Event("opspilot-unauthorized"));
    throw new ApiError("Unauthorized", null, 401);
  }
  if (!response.ok) {
    // Fail closed with the hub's machine-readable code (e.g. privacy_consent_required).
    let message = `HTTP ${response.status}`;
    let code: string | null = null;
    try {
      const data: unknown = await response.json();
      if (typeof data === "object" && data !== null) {
        if (typeof (data as { error?: unknown }).error === "string") message = (data as { error: string }).error;
        const rawCode = (data as { code?: unknown }).code;
        if (typeof rawCode === "string" && /^[a-z_]{1,80}$/.test(rawCode)) code = rawCode;
      }
    } catch {
      // non-JSON error body: keep the HTTP status message
    }
    throw new ApiError(message, code, response.status);
  }
  if (!response.body) throw new ApiError("Chat stream is unavailable", "stream_unavailable", response.status);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseChunk(buffer);
      buffer = parsed.rest;
      for (const frame of parsed.frames) {
        const event = decodeSseEvent(frame);
        if (event) onEvent?.(event);
      }
    }
    buffer += decoder.decode();
    // Tolerate a final frame the server closed without a trailing blank line.
    if (buffer.trim()) {
      const tail = parseSseChunk(`${buffer}\n\n`);
      for (const frame of tail.frames) {
        const event = decodeSseEvent(frame);
        if (event) onEvent?.(event);
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
    reader.releaseLock();
  }
}
