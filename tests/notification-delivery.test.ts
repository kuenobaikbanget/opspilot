import { expect, test } from "bun:test";
import type { IncomingMessage, ClientRequest } from "node:http";
import type { RequestOptions } from "node:https";
import { EventEmitter } from "node:events";
import {
  createNotificationDelivery,
  isRetryableNotificationError,
  NotificationDeliveryError,
  type NotificationEvent,
} from "../packages/ai/src/notifications";

const PUBLIC = "93.184.216.34";
const event: NotificationEvent = {
  eventType: "incident_created",
  title: "CPU threshold exceeded",
  summary: "cpu=97% >= 95%",
  incidentId: "11111111-1111-4111-8111-111111111111",
  hostname: "web-01",
  occurredAt: "2026-01-02T03:04:05.000Z",
};

type FakeCall = { url: URL; options: RequestOptions; body: string };

/** Fake https.request that captures the call and lets the test script the response. */
function fakeRequest(script: (call: FakeCall, respond: (res: FakeResponse) => void) => void) {
  const calls: FakeCall[] = [];
  const request = ((url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
    const req = new EventEmitter() as ClientRequest & { end: (body?: string) => void; destroy: () => void };
    let body = "";
    req.destroy = () => {};
    req.end = (chunk?: string) => {
      body += chunk ?? "";
      const call: FakeCall = { url, options, body };
      calls.push(call);
      // Simulate the socket event so the connect timer starts.
      const socket = new EventEmitter() as EventEmitter & { once: (e: string, cb: () => void) => void };
      req.emit("socket", socket);
      queueMicrotask(() => socket.emit("secureConnect"));
      queueMicrotask(() => script(call, (res) => {
        const response = new EventEmitter() as IncomingMessage & { statusCode: number; headers: Record<string, string>; destroy: () => void };
        response.statusCode = res.status;
        response.headers = res.headers ?? {};
        response.destroy = () => {};
        callback(response);
        for (const chunk of res.chunks ?? []) response.emit("data", Buffer.from(chunk));
        if (res.hang) return; // never ends: drives the total timeout
        response.emit("end");
      }));
    };
    return req;
  }) as unknown as typeof import("node:https").request;
  return { request, calls };
}

type FakeResponse = { status: number; headers?: Record<string, string>; chunks?: string[]; hang?: boolean };

const resolvePublic = (async (hostname: string, options: unknown) => {
  expect(hostname).toBe("hooks.example.com");
  expect(options).toEqual({ all: true, verbatim: true });
  return [{ address: PUBLIC, family: 4 }];
}) as unknown as typeof import("node:dns/promises").lookup;

const deliver = (request: ReturnType<typeof fakeRequest>["request"], resolve = resolvePublic) =>
  createNotificationDelivery({ request, resolve, totalTimeoutMs: 200, connectTimeoutMs: 100 });

test("successful delivery POSTs the formatted JSON to the pinned address with TLS verification on", async () => {
  const fake = fakeRequest((_call, respond) => respond({ status: 200, chunks: ["ok"] }));
  const result = await deliver(fake.request)("https://hooks.example.com/services/T/B/X", "slack", event);
  expect(result).toEqual({ httpStatus: 200 });
  expect(fake.calls.length).toBe(1);
  const call = fake.calls[0];
  expect(call.url.hostname).toBe("hooks.example.com");
  expect(call.options.rejectUnauthorized).toBe(true);
  expect(call.options.agent).toBe(false);
  expect(call.options.family).toBe(4);
  expect(call.options.autoSelectFamily).toBe(false);
  expect(call.options.servername).toBe("hooks.example.com");
  expect(call.options.maxHeaderSize).toBe(16 * 1024);
  expect((call.options.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  expect((call.options.headers as Record<string, string>)["Accept-Encoding"]).toBe("identity");
  // The socket lookup callback always returns the pinned, validated address.
  const lookup = call.options.lookup as (host: string, opts: unknown, cb: (e: null, a: unknown, f?: number) => void) => void;
  lookup("hooks.example.com", { all: true }, (_e, answers) => {
    expect(answers).toEqual([{ address: PUBLIC, family: 4 }]);
  });
  lookup("hooks.example.com", {}, (_e, address, family) => {
    expect(address).toBe(PUBLIC);
    expect(family).toBe(4);
  });
  const body = JSON.parse(call.body);
  expect(body.text).toContain("incident_created");
  expect(body.blocks.length).toBeGreaterThan(0);
});

test("a DNS answer that includes any non-public address rejects the whole target", async () => {
  const evilResolve = (async () => [{ address: PUBLIC, family: 4 }, { address: "10.0.0.8", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;
  const fake = fakeRequest((_call, respond) => respond({ status: 200 }));
  await expect(deliver(fake.request, evilResolve)("https://hooks.example.com/x", "webhook", event)).rejects.toMatchObject({ code: "dns_failed" });
  expect(fake.calls.length).toBe(0);
});

test("DNS failure rejects before any socket is opened", async () => {
  const failing = (async () => { throw new Error("NXDOMAIN"); }) as unknown as typeof import("node:dns/promises").lookup;
  const fake = fakeRequest((_call, respond) => respond({ status: 200 }));
  await expect(deliver(fake.request, failing)("https://hooks.example.com/x", "webhook", event)).rejects.toMatchObject({ code: "dns_failed" });
  expect(fake.calls.length).toBe(0);
});

test("redirects are never followed; 3xx is a policy failure", async () => {
  const fake = fakeRequest((_call, respond) => respond({ status: 302, headers: { location: "https://evil.example.com/" } }));
  await expect(deliver(fake.request)("https://hooks.example.com/x", "webhook", event)).rejects.toMatchObject({ code: "redirect_not_allowed", httpStatus: 302 });
  expect(isRetryableNotificationError(new NotificationDeliveryError("redirect_not_allowed", 302))).toBe(false);
});

test("HTTP 4xx is terminal, 429/5xx are retryable, timeouts and network errors are retryable", async () => {
  for (const [status, retryable] of [[400, false], [401, false], [403, false], [404, false], [429, true], [500, true], [503, true]] as const) {
    const fake = fakeRequest((_call, respond) => respond({ status }));
    const error = await deliver(fake.request)("https://hooks.example.com/x", "webhook", event).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotificationDeliveryError);
    expect((error as NotificationDeliveryError).code).toBe("http_error");
    expect((error as NotificationDeliveryError).httpStatus).toBe(status);
    expect(isRetryableNotificationError(error)).toBe(retryable);
  }
  expect(isRetryableNotificationError(new NotificationDeliveryError("timeout"))).toBe(true);
  expect(isRetryableNotificationError(new NotificationDeliveryError("network"))).toBe(true);
  expect(isRetryableNotificationError(new NotificationDeliveryError("dns_failed"))).toBe(true);
  expect(isRetryableNotificationError(new NotificationDeliveryError("invalid_endpoint"))).toBe(false);
  expect(isRetryableNotificationError(new NotificationDeliveryError("tls_verification_disabled"))).toBe(false);
  expect(isRetryableNotificationError(new Error("other"))).toBe(false);
});

test("total timeout and oversized responses fail closed with bounded codes", async () => {
  const hanging = fakeRequest((_call, respond) => respond({ status: 200, hang: true }));
  await expect(deliver(hanging.request)("https://hooks.example.com/x", "webhook", event)).rejects.toMatchObject({ code: "timeout" });

  const huge = fakeRequest((_call, respond) => respond({ status: 200, chunks: ["x".repeat(100 * 1024)] }));
  await expect(deliver(huge.request)("https://hooks.example.com/x", "webhook", event)).rejects.toMatchObject({ code: "response_too_large" });
});

test("NODE_TLS_REJECT_UNAUTHORIZED=0 fails closed before any network activity", async () => {
  const fake = fakeRequest((_call, respond) => respond({ status: 200 }));
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try {
    await expect(deliver(fake.request)("https://hooks.example.com/x", "webhook", event)).rejects.toMatchObject({ code: "tls_verification_disabled" });
    expect(fake.calls.length).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
});

test("non-HTTPS and private-literal targets are rejected before DNS or sockets", async () => {
  const fake = fakeRequest((_call, respond) => respond({ status: 200 }));
  const d = deliver(fake.request);
  await expect(d("http://hooks.example.com/x", "webhook", event)).rejects.toMatchObject({ code: "invalid_endpoint" });
  await expect(d("https://127.0.0.1/x", "webhook", event)).rejects.toMatchObject({ code: "invalid_endpoint" });
  await expect(d("https://169.254.169.254/latest", "webhook", event)).rejects.toMatchObject({ code: "invalid_endpoint" });
  await expect(d("https://[::ffff:10.0.0.1]/x", "webhook", event)).rejects.toMatchObject({ code: "invalid_endpoint" });
  expect(fake.calls.length).toBe(0);
});

test("the default production deliverer rejects a loopback URL without any network I/O", async () => {
  const { deliverNotification } = await import("../packages/ai/src/notifications");
  await expect(deliverNotification("https://127.0.0.1:9/hook", "webhook", event)).rejects.toMatchObject({ code: "invalid_endpoint" });
});
