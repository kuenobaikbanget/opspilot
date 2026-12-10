import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { randomUUID } from "node:crypto";
import type { NotificationChannel, NotificationDelivery } from "../packages/contracts/src/index";
import { decryptEnvelope, encryptEnvelope, readProviderMasterKey } from "../packages/ai/src/credentials";
import { notificationChannelAad } from "../packages/ai/src/notifications";
import { runNotificationDispatch, recoverExpiredNotificationLeases } from "../apps/worker/src/notification-dispatcher";
import { enqueueNotificationDeliveries, enqueueIncidentNotifications } from "../apps/hub/src/notification-enqueue";
import { providerTestDatabaseAvailable, withProviderTestDb } from "./helpers/provider-test-db";
import { csrfFromLogin, withCsrf } from "./helpers/csrf";

const integration = providerTestDatabaseAvailable ? test : test.skip;
const root = new URL("../", import.meta.url).pathname;
const master = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const masterKey = readProviderMasterKey({ AI_PROVIDER_ENCRYPTION_KEY: master })!;
const origin = "http://localhost:3100";
const password = "opspilot-notifications-integration-only-password";
const webhookUrl = "https://hooks.example.com/services/T00/B00/SECRETSECRETSECRET";
const channelPath = "/api/notifications/channels";
const deliveriesPath = "/api/notifications/deliveries";

type ApiError = { error: string; code?: string };
type RequestOptions = {
  authenticated?: boolean;
  origin?: string | null;
  omitCsrf?: boolean;
  contentType?: string | null;
};
type Hub = {
  request(path: string, method?: string, data?: unknown, overrides?: RequestOptions): Promise<Response>;
  responses: string[];
  stop(): Promise<string>;
};

function childEnv(databaseUrl: string): Record<string, string> {
  return {
    NODE_ENV: "development",
    DATABASE_URL: databaseUrl,
    ADMIN_PASSWORD: password,
    SESSION_SECRET: "opspilot-disposable-notifications-integration-session-secret",
    COOKIE_SECURE: "false",
    ALLOWED_ORIGIN: origin,
    AI_PROVIDER_ENCRYPTION_KEY: master,
  };
}

async function bounded<T>(work: Promise<T>, milliseconds: number, label: string): Promise<T> {
  const timeout = Promise.withResolvers<T>();
  const timer = setTimeout(() => timeout.reject(new Error(`Timed out waiting for ${label}`)), milliseconds);
  try { return await Promise.race([work, timeout.promise]); }
  finally { clearTimeout(timer); }
}

async function eventually<T>(read: () => Promise<T | undefined>, label: string, milliseconds = 15_000): Promise<T> {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(30);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function spawn(script: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "--no-env-file", script], {
    cwd: root, env, stdout: "pipe", stderr: "pipe",
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  let stopping: Promise<string> | undefined;
  return {
    child,
    stop(): Promise<string> {
      return stopping ??= (async () => {
        if (child.exitCode === null) child.kill("SIGTERM");
        try { await bounded(child.exited, 2_000, "child shutdown"); }
        catch { child.kill("SIGKILL"); await child.exited; }
        return `${await stdout}\n${await stderr}`;
      })();
    },
    async finish(): Promise<{ code: number; output: string }> {
      const code = await bounded(child.exited, 20_000, "child command").catch((error: unknown) => {
        child.kill("SIGKILL");
        throw error;
      });
      return { code, output: `${await stdout}\n${await stderr}` };
    },
  };
}

async function migrate(databaseUrl: string): Promise<void> {
  const migration = spawn("tools/migrate.ts", childEnv(databaseUrl));
  try {
    const result = await migration.finish();
    expect(result.code).toBe(0);
  } finally {
    await migration.stop();
  }
}

async function startHub(databaseUrl: string): Promise<Hub> {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port!;
  reservation.stop(true);
  const process = spawn("apps/hub/src/index.ts", { ...childEnv(databaseUrl), PORT: String(port) });
  const baseUrl = `http://127.0.0.1:${port}`;
  const responses: string[] = [];
  let cookie = "";
  let csrf = "";
  async function request(path: string, method = "GET", data?: unknown, overrides: RequestOptions = {}): Promise<Response> {
    const headers = new Headers();
    if (overrides.authenticated !== false && cookie) headers.set("cookie", cookie);
    if (method !== "GET") {
      if (overrides.origin !== null) headers.set("origin", overrides.origin ?? origin);
      if (overrides.contentType !== null) headers.set("content-type", overrides.contentType ?? "application/json");
      if (!overrides.omitCsrf) withCsrf(headers, method, csrf);
    }
    const response = await fetch(`${baseUrl}${path}`, {
      method, headers, body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(5_000),
    });
    responses.push(await response.clone().text());
    return response;
  }
  try {
    await eventually(async () => {
      if (process.child.exitCode !== null) throw new Error(`Hub exited before startup: ${await process.stop()}`);
      try { return (await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(500) })).ok ? true : undefined; }
      catch { return undefined; }
    }, "Hub readiness");
    const login = await request("/api/auth/login", "POST", { password });
    expect(login.status).toBe(200);
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    csrf = csrfFromLogin(login);
    return { request, responses, stop: process.stop };
  } catch (error) {
    await process.stop();
    throw error;
  }
}

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return await response.json() as T;
}

async function seedAgent(db: SQL): Promise<string> {
  const [host] = await db`INSERT INTO agents(hostname,token_hash) VALUES('notifications-fixture','not-an-agent-token') RETURNING id`;
  return host.id as string;
}

function validChannel(overrides: Record<string, unknown> = {}) {
  return {
    name: "Ops alerts",
    kind: "slack",
    targetUrl: webhookUrl,
    eventTypes: ["threshold_breach", "config_drift", "endpoint_down", "incident_created"],
    enabled: true,
    ...overrides,
  };
}

async function createChannel(hub: Hub, overrides: Record<string, unknown> = {}): Promise<NotificationChannel> {
  return (await json<{ channel: NotificationChannel }>(await hub.request(channelPath, "POST", validChannel(overrides)), 201)).channel;
}

integration("channel admin API enforces auth, origin, CSRF, SSRF policy and never leaks the webhook URL", async () => {
  await withProviderTestDb(async (db, databaseUrl) => {
    await migrate(databaseUrl);
    const hub = await startHub(databaseUrl);
    try {
      // 401 unauthenticated on every route family.
      expect((await hub.request(channelPath, "GET", undefined, { authenticated: false })).status).toBe(401);
      expect((await hub.request(deliveriesPath, "GET", undefined, { authenticated: false })).status).toBe(401);
      expect((await hub.request(channelPath, "POST", validChannel(), { authenticated: false })).status).toBe(401);

      // 403 wrong Origin on state-changing requests.
      const wrongOrigin = await hub.request(channelPath, "POST", validChannel(), { origin: "https://evil.example" });
      expect(wrongOrigin.status).toBe(403);
      expect((await json<ApiError>(wrongOrigin, 403)).code).toBe("forbidden_origin");

      // 403 missing CSRF header on state-changing requests.
      const noCsrf = await hub.request(channelPath, "POST", validChannel(), { omitCsrf: true });
      expect(noCsrf.status).toBe(403);
      expect((await json<ApiError>(noCsrf, 403)).code).toBe("csrf_required");

      // 400 invalid bodies.
      expect((await hub.request(channelPath, "POST", { name: "x" })).status).toBe(400);
      expect((await hub.request(channelPath, "POST", validChannel({ eventTypes: ["nope"] }))).status).toBe(400);
      expect((await hub.request(channelPath, "POST", validChannel({ kind: "sms" }))).status).toBe(400);
      expect((await hub.request(channelPath, "POST", validChannel(), { contentType: "text/plain" })).status).toBe(415);

      // SSRF rejection matrix on create: non-HTTPS, loopback, private, metadata, IPv6 specials.
      const ssrfTargets = [
        "http://hooks.example.com/x",
        "https://127.0.0.1/x",
        "https://localhost/x",
        "https://10.1.2.3/x",
        "https://172.16.5.4/x",
        "https://192.168.0.10/x",
        "https://169.254.169.254/latest/meta-data",
        "https://100.64.0.9/x",
        "https://[::1]/x",
        "https://[fc00::1]/x",
        "https://[fe80::1]/x",
        "https://[::ffff:10.0.0.1]/x",
        "https://[64:ff9b::169.254.169.254]/x",
        "https://user:pass@hooks.example.com/x",
        "https://hooks.example.com/x#frag",
      ];
      for (const targetUrl of ssrfTargets) {
        const response = await hub.request(channelPath, "POST", validChannel({ targetUrl }));
        expect(response.status).toBe(400);
        expect((await json<ApiError>(response, 400)).code).toBe("invalid_target");
      }

      // Valid create: 201, DTO carries only the host — never the URL or ciphertext.
      const channel = await createChannel(hub);
      expect(channel.targetHost).toBe("hooks.example.com");
      expect(channel.kind).toBe("slack");
      expect(channel.eventTypes).toContain("threshold_breach");
      const channelJson = JSON.stringify(channel);
      expect(channelJson).not.toContain(webhookUrl);
      expect(channelJson).not.toContain("hooks.example.com/services");
      expect(channelJson).not.toMatch(/target_ciphertext|targetCiphertext/);

      // Stored encrypted: ciphertext differs from plaintext and decrypts only under the channel AAD.
      const [row] = await db<{ target_ciphertext: string; target_host: string }[]>`SELECT target_ciphertext,target_host FROM notification_channels WHERE id=${channel.id}`;
      expect(row.target_host).toBe("hooks.example.com");
      expect(row.target_ciphertext).not.toContain(webhookUrl);
      expect(row.target_ciphertext).not.toContain("hooks.example.com");
      expect(row.target_ciphertext).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
      expect(decryptEnvelope(notificationChannelAad(channel.id), row.target_ciphertext, masterKey)).toBe(webhookUrl);

      // GET list never exposes secrets either.
      const list = await json<{ channels: NotificationChannel[]; encryptionConfigured: boolean }>(await hub.request(channelPath));
      expect(list.encryptionConfigured).toBe(true);
      expect(list.channels.length).toBe(1);
      const listJson = JSON.stringify(list);
      expect(listJson).not.toContain(webhookUrl);
      expect(listJson).not.toMatch(/v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}/);

      // Audit events for channel create carry no URL/ciphertext.
      const audits = await db<{ action: string; data: unknown }[]>`SELECT action,data FROM audit_events WHERE action LIKE 'notification.%' ORDER BY id`;
      expect(audits.some(a => a.action === "notification.channel.created")).toBe(true);
      const auditJson = JSON.stringify(audits);
      expect(auditJson).not.toContain(webhookUrl);
      expect(auditJson).not.toContain("services/T00");
      expect(auditJson).toContain("hooks.example.com");

      // PATCH: rename + disable; unknown id 404; invalid target rejected.
      const patched = await json<{ channel: NotificationChannel }>(await hub.request(`${channelPath}/${channel.id}`, "PATCH", { name: "Ops alerts EU", enabled: false }));
      expect(patched.channel.name).toBe("Ops alerts EU");
      expect(patched.channel.enabled).toBe(false);
      expect((await hub.request(`${channelPath}/${randomUUID()}`, "PATCH", { name: "x" })).status).toBe(404);
      expect((await hub.request(`${channelPath}/${channel.id}`, "PATCH", { targetUrl: "https://169.254.169.254/x" })).status).toBe(400);
      expect((await hub.request(`${channelPath}/not-a-uuid`, "PATCH", { name: "x" })).status).toBe(400);

      // Test endpoint: disabled channel 409; enabled channel queues a channel_test delivery;
      // concurrent active (pending/running) tests return 409 test_in_progress, and a finished test allows another.
      expect((await hub.request(`${channelPath}/${channel.id}/test`, "POST", {})).status).toBe(409);
      await hub.request(`${channelPath}/${channel.id}`, "PATCH", { enabled: true });
      const testQueued = await json<{ id: string; channelId: string; status: string }>(await hub.request(`${channelPath}/${channel.id}/test`, "POST", {}), 202);
      expect(testQueued.channelId).toBe(channel.id);
      expect(testQueued.status).toBe("queued");
      const [delivery] = await db<{ event_type: string; status: string }[]>`SELECT event_type,status FROM notification_deliveries WHERE id=${testQueued.id}`;
      expect(delivery.event_type).toBe("channel_test");
      expect(delivery.status).toBe("pending");
      const [channelRow] = await db<{ last_test_status: string }[]>`SELECT last_test_status FROM notification_channels WHERE id=${channel.id}`;
      expect(channelRow.last_test_status).toBe("queued");
      expect((await json<ApiError>(await hub.request(`${channelPath}/${channel.id}/test`, "POST", {}), 409)).code).toBe("test_in_progress");
      await db`UPDATE notification_deliveries SET status='running' WHERE id=${testQueued.id}`;
      expect((await json<ApiError>(await hub.request(`${channelPath}/${channel.id}/test`, "POST", {}), 409)).code).toBe("test_in_progress");
      await db`UPDATE notification_deliveries SET status='sent',sent_at=NOW() WHERE id=${testQueued.id}`;
      const retestQueued = await json<{ id: string; channelId: string; status: string }>(await hub.request(`${channelPath}/${channel.id}/test`, "POST", {}), 202);
      expect(retestQueued.id).not.toBe(testQueued.id);
      expect(retestQueued.status).toBe("queued");
      await db`DELETE FROM notification_deliveries WHERE id=${testQueued.id}`;

      // Deliveries list: filters + shape, no secrets.
      const deliveries = await json<{ deliveries: NotificationDelivery[] }>(await hub.request(deliveriesPath));
      expect(deliveries.deliveries.length).toBe(1);
      expect(deliveries.deliveries[0].eventType).toBe("channel_test");
      expect(JSON.stringify(deliveries)).not.toContain(webhookUrl);
      expect((await hub.request(`${deliveriesPath}?status=bogus`)).status).toBe(400);
      expect((await hub.request(`${deliveriesPath}?channelId=not-a-uuid`)).status).toBe(400);
      expect((await hub.request(`${deliveriesPath}?status=pending`)).status).toBe(200);
      const filtered = await json<{ deliveries: NotificationDelivery[] }>(await hub.request(`${deliveriesPath}?channelId=${channel.id}`));
      expect(filtered.deliveries.length).toBe(1);

      // Incident creation enqueues a deduplicated delivery for subscribed channels.
      const agentId = await seedAgent(db);
      const incident = await json<{ id: string }>(await hub.request("/api/incidents", "POST", { agentId, title: "AKIAIOSFODNN7EXAMPLE leaked in title" }), 201);
      const rows = await db<{ event_type: string; dedup_key: string; payload_summary: string }[]>`SELECT event_type,dedup_key,payload_summary FROM notification_deliveries WHERE incident_id=${incident.id}`;
      expect(rows.length).toBe(1);
      expect(rows[0].event_type).toBe("incident_created"); // manual category
      expect(rows[0].dedup_key).toBe(`incident_created:${incident.id}`);
      expect(rows[0].payload_summary).not.toContain("AKIAIOSFODNN7EXAMPLE"); // redacted at enqueue
      expect(rows[0].payload_summary).toContain("[REDACTED");
      // A second incident for the same category on the same host gets its own dedup key.
      const incident2 = await json<{ id: string }>(await hub.request("/api/incidents", "POST", { agentId, title: "Second manual incident" }), 201);
      const rows2 = await db`SELECT id FROM notification_deliveries WHERE incident_id=${incident2.id}`;
      expect(rows2.length).toBe(1);

      // DELETE removes the channel and cascades its deliveries.
      expect((await hub.request(`${channelPath}/${channel.id}`, "DELETE")).status).toBe(200);
      expect((await hub.request(`${channelPath}/${channel.id}`, "DELETE")).status).toBe(404);
      const remaining = await db`SELECT id FROM notification_deliveries`;
      expect(remaining.length).toBe(0); // ON DELETE CASCADE removes every delivery of the channel
    } finally {
      const logs = await hub.stop();
      expect(logs).not.toContain(webhookUrl);
      expect(logs).not.toContain("SECRETSECRETSECRET");
      expect(hub.responses.join("\n")).not.toContain(webhookUrl);
      expect(hub.responses.join("\n")).not.toContain("SECRETSECRETSECRET");
      expect(hub.responses.join("\n")).not.toMatch(/v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}/);
    }
  });
});

integration("enqueue is deduplicated by (channel, dedup_key) while a delivery is outstanding", async () => {
  await withProviderTestDb(async (db) => {
    await migrateDbOnly(db);
    const channelId = await seedChannel(db, ["incident_created"]);
    const incidentId = await seedIncident(db);

    const first = await enqueueIncidentNotifications(db, incidentId, "manual", "Manual incident one");
    expect(first).toBe(1);
    // Same logical alert again: deduped while pending.
    const second = await enqueueIncidentNotifications(db, incidentId, "manual", "Manual incident one");
    expect(second).toBe(0);
    const rows = await db`SELECT id FROM notification_deliveries WHERE channel_id=${channelId}`;
    expect(rows.length).toBe(1);

    // A channel not subscribed to the event type gets nothing.
    const other = await enqueueNotificationDeliveries(db, { eventType: "endpoint_down", dedupKey: "endpoint_down:m1:2026-01-01", payloadSummary: "down" });
    expect(other).toBe(0);

    // Once the delivery fails terminally, the same key can be enqueued again (bounded retry of the alert).
    await db`UPDATE notification_deliveries SET status='failed' WHERE channel_id=${channelId}`;
    const third = await enqueueIncidentNotifications(db, incidentId, "manual", "Manual incident one");
    expect(third).toBe(1);

    // Disabled channels receive nothing.
    await db`UPDATE notification_channels SET enabled=false WHERE id=${channelId}`;
    const fourth = await enqueueNotificationDeliveries(db, { eventType: "incident_created", incidentId, dedupKey: `incident_created:${incidentId}:again`, payloadSummary: "x" });
    expect(fourth).toBe(0);
  });
});

integration("worker dispatcher: SKIP LOCKED leases, backoff retries, terminal failure, redaction, test status, audits", async () => {
  await withProviderTestDb(async (db) => {
    await migrateDbOnly(db);
    const channelId = await seedChannel(db, ["threshold_breach", "incident_created", "channel_test"]);
    const incidentId = await seedIncident(db, "Disk full; aws key AKIAIOSFODNN7EXAMPLE visible");
    const keyRetry = `incident_created:${incidentId}:retry`;
    const key404 = `incident_created:${incidentId}:404`;
    const keyLocked = `incident_created:${incidentId}:locked`;
    const keyDisabled = `incident_created:${incidentId}:disabled2`;
    const keyNoKey = `incident_created:${incidentId}:nokey`;

    // --- sent path with a capturing stub deliverer ---
    const sent: { url: string; kind: string; body: string }[] = [];
    const deliverOk = async (url: string, kind: "webhook" | "slack" | "discord", event: { title: string; summary: string }) => {
      const { buildNotificationPayload, serializeNotificationPayload } = await import("../packages/ai/src/notifications");
      sent.push({ url, kind, body: serializeNotificationPayload(buildNotificationPayload(kind, event)) });
      return { httpStatus: 200 };
    };
    await enqueueIncidentNotifications(db, incidentId, "disk", "Disk full; aws key AKIAIOSFODNN7EXAMPLE visible");
    const processed = await runNotificationDispatch(db, masterKey, { workerId: "worker-a", leaseMs: 60_000, retryBackoffMs: 0, deliver: deliverOk });
    expect(processed).toBe(1);
    expect(sent.length).toBe(1);
    expect(sent[0].url).toBe(webhookUrl); // decrypted in memory only, for the send
    expect(sent[0].body).not.toContain("AKIAIOSFODNN7EXAMPLE"); // redacted before egress
    expect(sent[0].body).toContain("[REDACTED");
    const [done] = await db<{ status: string; sent_at: Date | null; last_http_status: number; attempts: number; lease_owner: string | null }[]>`SELECT status,sent_at,last_http_status,attempts,lease_owner FROM notification_deliveries`;
    expect(done.status).toBe("sent");
    expect(done.sent_at).not.toBeNull();
    expect(done.last_http_status).toBe(200);
    expect(done.attempts).toBe(1);
    expect(done.lease_owner).toBeNull();
    const sentAudits = await db<{ action: string; data: unknown }[]>`SELECT action,data FROM audit_events WHERE action='notification.sent'`;
    expect(sentAudits.length).toBe(1);
    const sentAuditJson = JSON.stringify(sentAudits);
    expect(sentAuditJson).not.toContain(webhookUrl);
    expect(sentAuditJson).toContain("threshold_breach");

    // --- retryable failure requeues with backoff; terminal failure after budget ---
    let calls = 0;
    const deliverFail = async () => {
      calls += 1;
      const { NotificationDeliveryError } = await import("../packages/ai/src/notifications");
      throw new NotificationDeliveryError("http_error", 500);
    };
    await enqueueNotificationDeliveries(db, { eventType: "incident_created", incidentId, dedupKey: keyRetry, payloadSummary: "retry me" });
    await db`UPDATE notification_deliveries SET max_attempts=2 WHERE dedup_key=${keyRetry}`;
    await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 60_000, deliver: deliverFail });
    expect(calls).toBe(1);
    let [row] = await db<{ status: string; attempts: number; next_attempt_at: Date | null; last_error_code: string; last_http_status: number }[]>`SELECT status,attempts,next_attempt_at,last_error_code,last_http_status FROM notification_deliveries WHERE dedup_key=${keyRetry}`;
    expect(row.status).toBe("pending"); // requeued, not terminal
    expect(row.attempts).toBe(1);
    expect(row.last_error_code).toBe("http_error");
    expect(row.last_http_status).toBe(500);
    expect(row.next_attempt_at).not.toBeNull();
    expect(row.next_attempt_at!.getTime()).toBeGreaterThan(Date.now() + 30_000); // 60s backoff

    // Not due yet: a second tick claims nothing.
    const skipped = await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 0, deliver: deliverFail });
    expect(skipped).toBe(0);
    expect(calls).toBe(1);

    // Force due, exhaust the budget (attempts 1 -> 2 = max): terminal failed.
    await db`UPDATE notification_deliveries SET next_attempt_at=NOW()-INTERVAL '1 second' WHERE dedup_key=${keyRetry}`;
    await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 0, deliver: deliverFail });
    expect(calls).toBe(2);
    [row] = await db`SELECT status,attempts,next_attempt_at,last_error_code FROM notification_deliveries WHERE dedup_key=${keyRetry}`;
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(2);
    expect(row.next_attempt_at).toBeNull();
    expect(row.last_error_code).toBe("http_error");
    const failAudits = await db<{ action: string }[]>`SELECT action FROM audit_events WHERE action IN ('notification.requeued','notification.failed') ORDER BY id`;
    expect(failAudits.map(a => a.action)).toEqual(["notification.requeued", "notification.failed"]);

    // --- terminal 4xx fails immediately without consuming the retry budget ---
    const deliver404 = async () => {
      const { NotificationDeliveryError } = await import("../packages/ai/src/notifications");
      throw new NotificationDeliveryError("http_error", 404);
    };
    await enqueueNotificationDeliveries(db, { eventType: "incident_created", incidentId, dedupKey: key404, payloadSummary: "gone" });
    await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 0, deliver: deliver404 });
    const [gone] = await db<{ status: string; attempts: number }[]>`SELECT status,attempts FROM notification_deliveries WHERE dedup_key=${key404}`;
    expect(gone.status).toBe("failed");
    expect(gone.attempts).toBe(1);

    // --- SKIP LOCKED: a row leased by another worker is untouched ---
    await enqueueNotificationDeliveries(db, { eventType: "incident_created", incidentId, dedupKey: keyLocked, payloadSummary: "locked" });
    await db`UPDATE notification_deliveries SET status='running',attempts=1,lease_owner='worker-b',lease_expires_at=NOW()+INTERVAL '10 minutes' WHERE dedup_key=${keyLocked}`;
    const untouched = await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 0, deliver: deliverOk });
    expect(untouched).toBe(0);
    const [locked] = await db<{ status: string; lease_owner: string }[]>`SELECT status,lease_owner FROM notification_deliveries WHERE dedup_key=${keyLocked}`;
    expect(locked.status).toBe("running");
    expect(locked.lease_owner).toBe("worker-b");

    // --- expired lease is recovered: requeued inside budget ---
    await db`UPDATE notification_deliveries SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE dedup_key=${keyLocked}`;
    const recovered = await recoverExpiredNotificationLeases(db, { workerId: "worker-a", retryBackoffMs: 0 });
    expect(recovered).toBe(1);
    const [requeued] = await db<{ status: string; lease_owner: string | null; next_attempt_at: Date | null }[]>`SELECT status,lease_owner,next_attempt_at FROM notification_deliveries WHERE dedup_key=${keyLocked}`;
    expect(requeued.status).toBe("pending");
    expect(requeued.lease_owner).toBeNull();
    expect(requeued.next_attempt_at).not.toBeNull();

    // --- channel_test delivery works without channel_test in event_types (UI-created channels) ---
    const uiChannelId = await seedChannel(db, ["threshold_breach"]);
    const uiTestId = randomUUID();
    await db`INSERT INTO notification_deliveries(id,channel_id,event_type,dedup_key,payload_summary) VALUES(${uiTestId},${uiChannelId},'channel_test',${`channel_test:${uiChannelId}:t1`},'synthetic test')`;
    await db`UPDATE notification_channels SET last_test_status='queued' WHERE id=${uiChannelId}`;
    await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 0, deliver: deliverOk });
    const [uiTestDelivery] = await db<{ status: string; last_error_code: string | null }[]>`SELECT status,last_error_code FROM notification_deliveries WHERE id=${uiTestId}`;
    expect(uiTestDelivery.status).toBe("sent");
    expect(uiTestDelivery.last_error_code).toBeNull();
    const [testChannel] = await db<{ last_test_status: string; last_test_at: Date | null; last_test_error_code: string | null }[]>`SELECT last_test_status,last_test_at,last_test_error_code FROM notification_channels WHERE id=${uiChannelId}`;
    expect(testChannel.last_test_status).toBe("sent");
    expect(testChannel.last_test_at).not.toBeNull();
    expect(testChannel.last_test_error_code).toBeNull();

    // Unsubscribed non-test event still terminalizes as event_not_subscribed.
    const unsubKey = `endpoint_down:${uiChannelId}:unsub`;
    await db`INSERT INTO notification_deliveries(channel_id,event_type,dedup_key,payload_summary) VALUES(${uiChannelId},'endpoint_down',${unsubKey},'down')`;
    await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 0, deliver: deliverOk });
    const [unsubRow] = await db<{ status: string; last_error_code: string }[]>`SELECT status,last_error_code FROM notification_deliveries WHERE dedup_key=${unsubKey}`;
    expect(unsubRow.status).toBe("failed");
    expect(unsubRow.last_error_code).toBe("event_not_subscribed");

    // --- retryable channel_test failure keeps last_test_status='running' until terminal ---
    const retryTestId = randomUUID();
    await db`INSERT INTO notification_deliveries(id,channel_id,event_type,dedup_key,payload_summary,max_attempts) VALUES(${retryTestId},${uiChannelId},'channel_test',${`channel_test:${uiChannelId}:retry`},'synthetic retry test',2)`;
    await db`UPDATE notification_channels SET last_test_status='queued',last_test_error_code=NULL WHERE id=${uiChannelId}`;
    await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 60_000, deliver: deliverFail });
    const [requeuedTestDelivery] = await db<{ status: string; attempts: number }[]>`SELECT status,attempts FROM notification_deliveries WHERE id=${retryTestId}`;
    expect(requeuedTestDelivery.status).toBe("pending");
    expect(requeuedTestDelivery.attempts).toBe(1);
    const [runningTestChannel] = await db<{ last_test_status: string; last_test_error_code: string | null }[]>`SELECT last_test_status,last_test_error_code FROM notification_channels WHERE id=${uiChannelId}`;
    expect(runningTestChannel.last_test_status).toBe("running");
    expect(runningTestChannel.last_test_error_code).toBeNull();
    await db`UPDATE notification_deliveries SET next_attempt_at=NOW()-INTERVAL '1 second' WHERE id=${retryTestId}`;
    await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 0, deliver: deliverFail });
    const [failedTestDelivery] = await db<{ status: string; attempts: number }[]>`SELECT status,attempts FROM notification_deliveries WHERE id=${retryTestId}`;
    expect(failedTestDelivery.status).toBe("failed");
    expect(failedTestDelivery.attempts).toBe(2);
    const [failedTestChannel] = await db<{ last_test_status: string; last_test_error_code: string | null }[]>`SELECT last_test_status,last_test_error_code FROM notification_channels WHERE id=${uiChannelId}`;
    expect(failedTestChannel.last_test_status).toBe("failed");
    expect(failedTestChannel.last_test_error_code).toBe("http_error");

    // --- disabled channel: delivery terminalizes as channel_disabled ---
    await db`UPDATE notification_channels SET enabled=false WHERE id=${channelId}`;
    await enqueueNotificationDeliveries(db, { eventType: "incident_created", incidentId, dedupKey: `incident_created:${incidentId}:disabled`, payloadSummary: "x" });
    // bypass the enqueue filter by inserting directly (channel was enabled at enqueue time in real flows)
    await db`INSERT INTO notification_deliveries(channel_id,event_type,dedup_key,payload_summary) VALUES(${channelId},'incident_created',${keyDisabled},'x') ON CONFLICT DO NOTHING`;
    await runNotificationDispatch(db, masterKey, { workerId: "worker-a", retryBackoffMs: 0, deliver: deliverOk });
    const [disabledRow] = await db<{ status: string; last_error_code: string }[]>`SELECT status,last_error_code FROM notification_deliveries WHERE dedup_key=${keyDisabled}`;
    expect(disabledRow.status).toBe("failed");
    expect(disabledRow.last_error_code).toBe("channel_disabled");

    // --- no master key: fail closed, nothing claimed ---
    await db`UPDATE notification_channels SET enabled=true WHERE id=${channelId}`;
    await enqueueNotificationDeliveries(db, { eventType: "incident_created", incidentId, dedupKey: keyNoKey, payloadSummary: "x" });
    const noKey = await runNotificationDispatch(db, null, { workerId: "worker-a", deliver: deliverOk });
    expect(noKey).toBe(0);
    const [pendingRow] = await db<{ status: string }[]>`SELECT status FROM notification_deliveries WHERE dedup_key=${keyNoKey}`;
    expect(pendingRow.status).toBe("pending");

    // No audit event ever contains the webhook URL.
    const allAudits = await db`SELECT action,data FROM audit_events WHERE action LIKE 'notification.%'`;
    expect(JSON.stringify(allAudits)).not.toContain(webhookUrl);
    expect(JSON.stringify(allAudits)).not.toContain("SECRETSECRETSECRET");
  });
});

/** Runs the migration SQL files in-process against an already-connected test DB. */
async function migrateDbOnly(db: SQL): Promise<void> {
  const { readdir } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const directory = new URL("../infra/db/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => /^\d+_[^/]+\.sql$/.test(name)).sort();
  for (const name of names) {
    const raw = await Bun.file(new URL(name, directory)).text();
    const checksum = createHash("sha256").update(raw).digest("hex");
    await db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(73460712)`;
      await tx`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
      const [existing] = await tx`SELECT checksum FROM schema_migrations WHERE name=${name}`;
      if (existing) return;
      for (const statement of raw.split("-- statement-breakpoint").map((s) => s.trim()).filter(Boolean)) {
        await tx.unsafe(statement);
      }
      await tx`INSERT INTO schema_migrations (name, checksum) VALUES (${name}, ${checksum})`;
    });
  }
}

async function seedChannel(db: SQL, eventTypes: string[]): Promise<string> {
  const id = randomUUID();
  const ciphertext = encryptEnvelope(notificationChannelAad(id), webhookUrl, masterKey);
  await db`INSERT INTO notification_channels(id,name,kind,enabled,target_ciphertext,target_host,event_types)
    VALUES(${id},'Integration alerts','webhook',true,${ciphertext},'hooks.example.com',${`{${eventTypes.join(",")}}`}::text[])`;
  return id;
}

async function seedIncident(db: SQL, title = "Synthetic incident"): Promise<string> {
  const agentId = await seedAgent(db);
  const [incident] = await db`INSERT INTO incidents(agent_id,title,category) VALUES(${agentId},${title},'disk') RETURNING id`;
  return incident.id as string;
}
