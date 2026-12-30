import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  AGENT_CAPABILITIES,
  HOST_SIGNALS_STALE_AFTER_SECONDS,
  negotiateCapabilities,
  parseAgentHello,
  parseHostSignals,
  type HostSignalsSnapshot,
} from "../packages/contracts/src/index";
import { hostSignalsCurrent, hostSignalsObservedCurrent } from "../apps/web/components/host-signals";

const root = new URL("../", import.meta.url).pathname;
const now = Date.parse("2026-12-07T12:00:00.000Z");
const observedAt = "2026-12-07T12:00:00.000Z";

const ok = {
  type: "host_signals",
  version: 1,
  observedAt,
  status: "ok",
  load: { load1: 0.5, load5: 0.25, load15: 0.1 },
  os: { sysname: "Linux", release: "6.8.0", machine: "x86_64", distro: "Ubuntu 24.04" },
  mounts: [{ mountpoint: "/", fstype: "ext4", totalBytes: 1000, usedBytes: 250, usedPercent: 25 }],
  interfaces: [{ name: "eth0", rxBytes: 1100, txBytes: 2050, rxBytesPerSec: 100, txBytesPerSec: 50, rateStatus: "ok" }],
};

test("host_signals is appended after config_diffs and is not workloads", () => {
  expect(AGENT_CAPABILITIES).toEqual(["telemetry", "systemd_status", "diagnostics", "workloads", "config_diffs", "host_signals", "security_events"]);
  expect(parseAgentHello({
    type: "hello",
    protocolVersion: 2,
    agentVersion: "0.1.0",
    capabilities: ["shell", "host_signals", "host_signals", "telemetry"],
  })?.capabilities).toEqual(["host_signals", "telemetry"]);
  expect(negotiateCapabilities(["host_signals", "telemetry"])).toEqual(["telemetry", "host_signals"]);
});

test("parseHostSignals accepts an exact ok frame and an unavailable frame", () => {
  expect(parseHostSignals(ok, now)).toEqual(ok);
  expect(parseHostSignals({
    type: "host_signals", version: 1, observedAt, status: "ok",
    load: null, os: null, mounts: [], interfaces: null,
  }, now)?.status).toBe("ok");
  expect(parseHostSignals({
    type: "host_signals", version: 1, observedAt, status: "unavailable", reason: "probe_failed",
  }, now)).toEqual({ type: "host_signals", version: 1, observedAt, status: "unavailable", reason: "probe_failed" });
  expect(parseHostSignals({
    ...ok,
    mounts: [{ mountpoint: "/empty", fstype: "ext4", totalBytes: 0, usedBytes: 0, usedPercent: null }],
    interfaces: [{ name: "eth0", rxBytes: 4000, txBytes: 8000, rxBytesPerSec: null, txBytesPerSec: null, rateStatus: "unavailable" }],
  }, now)?.status).toBe("ok");
});

test("parseHostSignals drops extra keys, a zero usedPercent, and a zero rate on reset", () => {
  expect(parseHostSignals({ ...ok, extra: true }, now)).toBeNull();
  expect(parseHostSignals({
    ...ok,
    mounts: [{ mountpoint: "/empty", fstype: "ext4", totalBytes: 0, usedBytes: 0, usedPercent: 0 }],
  }, now)).toBeNull();
  expect(parseHostSignals({
    ...ok,
    interfaces: [{ name: "eth0", rxBytes: 4000, txBytes: 8000, rxBytesPerSec: 0, txBytesPerSec: 0, rateStatus: "unavailable" }],
  }, now)).toBeNull();
  expect(parseHostSignals({
    type: "host_signals", version: 1, observedAt, status: "ok",
    load: null, os: null, mounts: null, interfaces: null,
  }, now)).toBeNull();
  expect(parseHostSignals({ ...ok, status: "observed" }, now)).toBeNull();
  expect(parseHostSignals({ ...ok, observedAt: "2026-12-07T12:00:00Z" }, now)).toBeNull();
  expect(parseHostSignals({ type: "host_signals", version: 1, observedAt, status: "unavailable", reason: "command_failed" }, now)).toBeNull();
});

test("hostSignalsCurrent enforces !failed and client-side staleness against HOST_SIGNALS_STALE_AFTER_SECONDS", () => {
  const freshAt = new Date(now - 10_000).toISOString();
  const expiredAt = new Date(now - HOST_SIGNALS_STALE_AFTER_SECONDS * 1000).toISOString();
  const snapshot: HostSignalsSnapshot = {
    agent_id: "d0000000-0000-4000-8000-000000000001",
    online: true,
    checked_at: observedAt,
    current: true,
    stale_after_seconds: HOST_SIGNALS_STALE_AFTER_SECONDS,
    report: {
      status: "ok",
      reason: null,
      observed_at: freshAt,
      load: { load1: 0.5, load5: 0.25, load15: 0.1 },
      os: null,
      mounts: [],
      interfaces: [],
    },
  };

  expect(hostSignalsObservedCurrent(freshAt, now)).toBe(true);
  expect(hostSignalsObservedCurrent(expiredAt, now)).toBe(false);
  expect(hostSignalsObservedCurrent("not-a-date", now)).toBe(false);

  expect(hostSignalsCurrent(snapshot, now, false)).toBe(true);
  expect(hostSignalsCurrent(snapshot, now, true)).toBe(false);
  expect(hostSignalsCurrent({ ...snapshot, current: false }, now, false)).toBe(false);
  expect(hostSignalsCurrent({ ...snapshot, report: null }, now, false)).toBe(false);
  expect(hostSignalsCurrent(snapshot, Date.parse(freshAt) + HOST_SIGNALS_STALE_AFTER_SECONDS * 1000, false)).toBe(false);
});

test("027_security_event_triage.sql is the last listed migration and 019/020/021/022/023/024/025/026/027 do not touch metric samples", async () => {
  const names = (await readdir(join(root, "infra/db"))).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  expect(names.at(-1)).toBe("027_security_event_triage.sql");
  expect(names).not.toContain("018_host_signals.sql");
  const source = await Bun.file(join(root, "tests/ai-provider-migrations.integration.test.ts")).text();
  const list = source.match(/const migrationNames = \[([\s\S]*?)\];/)?.[1] ?? "";
  const listed = [...list.matchAll(/"(\d+_[^"]+\.sql)"/g)].map((match) => match[1]);
  expect(listed.at(-1)).toBe("027_security_event_triage.sql");
  expect(listed).toEqual(names);
  const sql019 = await Bun.file(join(root, "infra/db/019_host_signals.sql")).text();
  expect(sql019).toContain("host_signal_reports");
  expect(sql019.toLowerCase()).not.toContain("metric_samples");
  const sql020 = await Bun.file(join(root, "infra/db/020_alert_notifications.sql")).text();
  expect(sql020).toContain("notification_channels");
  expect(sql020).toContain("notification_deliveries");
  expect(sql020.toLowerCase()).not.toContain("metric_samples");
  expect(sql020.toLowerCase()).not.toContain("host_signal_reports");
  const sql021 = await Bun.file(join(root, "infra/db/021_shared_ratelimit_and_replay.sql")).text();
  expect(sql021).toContain("rate_limit_windows");
  expect(sql021).toContain("agent_replay_seen");
  expect(sql021).toContain("agent_transport_sessions");
  expect(sql021.toLowerCase()).not.toContain("metric_samples");
  const sql022 = await Bun.file(join(root, "infra/db/022_evidence_retention_guard.sql")).text();
  expect(sql022).toContain("sanitization_summary");
  expect(sql022).toContain("idx_incidents_unresolved");
  expect(sql022.toLowerCase()).not.toContain("metric_samples");
  expect(sql022.toLowerCase()).not.toContain("host_signal_reports");
  const sql023 = await Bun.file(join(root, "infra/db/023_ai_assistant_skills_chat.sql")).text();
  expect(sql023).toContain("ai_persona_settings");
  expect(sql023).toContain("ai_skills");
  expect(sql023).toContain("ai_chat_threads");
  expect(sql023).toContain("ai_chat_messages");
  expect(sql023.toLowerCase()).not.toContain("metric_samples");
  expect(sql023.toLowerCase()).not.toContain("host_signal_reports");
  const sql024 = await Bun.file(join(root, "infra/db/024_ai_chat_messages_desc_index.sql")).text();
  expect(sql024).toContain("idx_ai_chat_messages_thread_created_desc");
  expect(sql024).toContain("ai_chat_messages(thread_id, created_at DESC, id DESC)");
  expect(sql024.toLowerCase()).not.toContain("metric_samples");
  expect(sql024.toLowerCase()).not.toContain("host_signal_reports");
  const sql025 = await Bun.file(join(root, "infra/db/025_security_events.sql")).text();
  expect(sql025).toContain("security_events");
  expect(sql025.toLowerCase()).not.toContain("metric_samples");
  expect(sql025.toLowerCase()).not.toContain("host_signal_reports");
  const sql026 = await Bun.file(join(root, "infra/db/026_security_notifications_and_skill.sql")).text();
  expect(sql026).toContain("security_alert");
  expect(sql026).toContain("notification_deliveries");
  expect(sql026).toContain("incident_created");
  expect(sql026).toContain("array_append(event_types, 'security_alert')");
  expect(sql026).toContain("security-triage");
  expect(sql026).toContain("ai_skills");
  expect(sql026.toLowerCase()).not.toContain("metric_samples");
  expect(sql026.toLowerCase()).not.toContain("host_signal_reports");
  const sql027 = await Bun.file(join(root, "infra/db/027_security_event_triage.sql")).text();
  expect(sql027).toContain("security_events");
  expect(sql027).toContain("triage_status");
  expect(sql027).toContain("idx_security_events_triage_observed");
  expect(sql027.toLowerCase()).not.toContain("metric_samples");
  expect(sql027.toLowerCase()).not.toContain("host_signal_reports");
});

test("unauthenticated GET /api/hosts/:id/signals is 401", async () => {
  const hub = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    const serve = Bun.serve;
    Bun.serve = options => serve({ ...options, hostname: "127.0.0.1" });
    await import("./apps/hub/src/index.ts");
  `], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      DATABASE_URL: "postgres://127.0.0.1:1/opspilot_host_signals_unused",
      PORT: "0",
      NODE_ENV: "development",
      SESSION_SECRET: "disposable-host-signals-route-test-secret",
      COOKIE_SECURE: "false",
    },
  });
  let stderr = "";
  const stderrTask = new Response(hub.stderr).text().then((text) => { stderr = text; });
  try {
    const reader = hub.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let port = "";
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !port) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value?: undefined }>((resolve) => setTimeout(() => resolve({ done: true }), 200)),
      ]);
      if (next.value) buf += decoder.decode(next.value);
      port = buf.match(/localhost:(\d+)/)?.[1] ?? "";
      if (next.done && !port) break;
    }
    await reader.cancel().catch(() => {});
    if (!port) {
      hub.kill(9);
      await hub.exited;
      await stderrTask;
      throw new Error(`Hub did not listen. ${stderr}`);
    }
    const response = await fetch(`http://127.0.0.1:${port}/api/hosts/d0000000-0000-4000-8000-000000000001/signals`);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  } finally {
    hub.kill(9);
    await hub.exited;
    await stderrTask;
  }
}, 20_000);
