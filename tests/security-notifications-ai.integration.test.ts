import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { executeChatTool, MAX_TOOL_OUTPUT_CHARS, type ChatToolContext } from "../apps/hub/src/chat-tools";
import { providerTestDatabaseAvailable, withProviderTestDb } from "./helpers/provider-test-db";

/**
 * Stage 2 security alert notifications & AI assistant integration tests
 * (gated on AI_PROVIDER_TEST_DATABASE_URL, loopback opspilot_byok_test* database):
 * migration 026 (security_alert event type + builtin security-triage skill), Hub-level
 * high/critical & burst-promoted hub_auth notification enqueue with cooldown dedup and
 * fail-safe behavior, and the list_security_events / get_security_summary chat tools
 * (valid queries, citations, output bounding, strict negative validation, audit events).
 */

const integration = providerTestDatabaseAvailable ? test : test.skip;
const root = new URL("../", import.meta.url).pathname;

// apps/hub/src/security.ts imports the Hub DB singleton, which requires DATABASE_URL at
// import time. The pool is lazy and never used here (every call passes an explicit
// executor), so a dummy URL satisfies the import guard without opening a connection.
process.env.DATABASE_URL ??= "postgres://127.0.0.1:1/opspilot_security_notifications_import_guard";
const security = await import("../apps/hub/src/security.ts");

async function migrate(databaseUrl: string): Promise<void> {
  const migration = Bun.spawnSync([process.execPath, "--no-env-file", "tools/migrate.ts"], {
    cwd: root,
    env: { DATABASE_URL: databaseUrl },
    timeout: 30_000,
  });
  if (!migration.success) throw new Error(`Migration failed: ${migration.stderr.toString()}`);
}

async function seedChannel(db: SQL, eventTypes: string[] = ["security_alert"]): Promise<string> {
  const id = randomUUID();
  // Dummy ciphertext: the Worker (which decrypts) never runs in these tests.
  await db`INSERT INTO notification_channels(id,name,kind,target_ciphertext,target_host,event_types)
    VALUES(${id},${"sec-channel"},${"webhook"},${"v1.dummy.nonce.ciphertext.tag"},${"hooks.example.com"},${`{${eventTypes.join(",")}}`}::text[])`;
  return id;
}

integration("migration 026 allows security_alert deliveries, rejects unknown types and seeds the security-triage skill", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    const channelId = await seedChannel(db);

    // security_alert is accepted by the altered CHECK constraint.
    await db`INSERT INTO notification_deliveries(channel_id,event_type,dedup_key,payload_summary)
      VALUES(${channelId},${"security_alert"},${"security_alert:test:1"},${"Security alert (high) test"})`;
    // Unknown event types are still rejected.
    let rejected = false;
    try {
      await db`INSERT INTO notification_deliveries(channel_id,event_type,dedup_key,payload_summary)
        VALUES(${channelId},${"bogus_type"},${"security_alert:test:2"},${"nope"})`;
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    // The pre-existing event types still work.
    await db`INSERT INTO notification_deliveries(channel_id,event_type,dedup_key,payload_summary)
      VALUES(${channelId},${"incident_created"},${"incident_created:test:3"},${"Incident"})`;

    const skills = await db<{ slug: string; source: string; enabled: boolean; allowed_tools: string[] }[]>`
      SELECT slug,source,enabled,allowed_tools FROM ai_skills WHERE slug=${"security-triage"}`;
    expect(skills).toHaveLength(1);
    expect(skills[0]!.source).toBe("builtin");
    expect(skills[0]!.enabled).toBe(true);
    expect([...skills[0]!.allowed_tools].sort()).toEqual([
      "get_incident_detail",
      "get_recent_drift",
      "get_security_summary",
      "list_active_alerts",
      "list_hosts",
      "list_security_events",
    ]);
    // Every allowed tool is on the read-only allowlist (no shell).
    const { CHAT_READ_ONLY_TOOLS } = await import("../packages/contracts/src/index");
    for (const tool of skills[0]!.allowed_tools) {
      expect(CHAT_READ_ONLY_TOOLS as readonly string[]).toContain(tool);
    }
  });
}, 60_000);

integration("Hub-level high/critical and burst-promoted hub_auth events enqueue deduplicated security_alert notifications fail-safely", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    await seedChannel(db);
    const deliveries = async () => await db<{ event_type: string; dedup_key: string; payload_summary: string }[]>`
      SELECT event_type,dedup_key,payload_summary FROM notification_deliveries ORDER BY created_at`;

    // 1) A direct critical Hub-level event notifies subscribed channels.
    const criticalId = await security.recordHubAuthEvent({
      category: "auth_failure",
      severity: "critical",
      ruleName: "admin_login_rate_limited",
      srcIp: "203.0.113.9",
      summary: "Admin login rate limit triggered",
    }, db);
    expect(criticalId).toBeTruthy();
    let rows = await deliveries();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.event_type).toBe("security_alert");
    expect(rows[0]!.dedup_key.startsWith("security_alert:hub_auth:auth_failure:admin_login_rate_limited:203.0.113.9:")).toBe(true);
    expect(rows[0]!.payload_summary).toContain("Security alert (critical)");
    expect(rows[0]!.payload_summary).toContain("admin_login_rate_limited");
    expect(rows[0]!.payload_summary).toContain(criticalId!);

    // 2) Cooldown dedup: the same tuple inside the same bucket does not re-notify.
    const dupId = await security.recordHubAuthEvent({
      category: "auth_failure",
      severity: "critical",
      ruleName: "admin_login_rate_limited",
      srcIp: "203.0.113.9",
      summary: "Admin login rate limit triggered",
    }, db);
    expect(dupId).toBeTruthy();
    expect(await deliveries()).toHaveLength(1);

    // 3) A different rule name is a different logical alert and notifies again.
    await security.recordHubAuthEvent({
      category: "auth_failure",
      severity: "high",
      ruleName: "enrollment_token_invalid",
      srcIp: "203.0.113.9",
      summary: "Invalid or expired enrollment token attempted",
    }, db);
    rows = await deliveries();
    expect(rows).toHaveLength(2);
    expect(rows[1]!.dedup_key).toContain("enrollment_token_invalid");

    // 4) Low/medium Hub-level events never notify.
    await security.recordHubAuthEvent({
      category: "auth_failure",
      severity: "medium",
      ruleName: "admin_login_failed",
      srcIp: "198.51.100.7",
      summary: "Admin login failed",
    }, db);
    expect(await deliveries()).toHaveLength(2);

    // 5) Burst promotion: the 10th auth failure within the window from one src_ip is
    //    treated as high severity and notifies (default SECURITY_AUTH_FAIL_BURST_THRESHOLD=10).
    for (let i = 0; i < 9; i += 1) {
      await db`INSERT INTO security_events(agent_id,source,category,severity,rule_name,src_ip,summary,details,observed_at)
        VALUES(${null},${"hub_auth"},${"auth_failure"},${"medium"},${"admin_login_failed"},${"192.0.2.55"},${"Admin login failed"},${"{}"}::jsonb,NOW())`;
    }
    const burstId = await security.recordHubAuthEvent({
      category: "auth_failure",
      severity: "medium",
      ruleName: "admin_login_failed",
      srcIp: "192.0.2.55",
      summary: "Admin login failed",
    }, db);
    expect(burstId).toBeTruthy();
    rows = await deliveries();
    expect(rows).toHaveLength(3);
    expect(rows[2]!.payload_summary).toContain("Security alert (high)");
    expect(rows[2]!.dedup_key.startsWith("security_alert:hub_auth:auth_failure:admin_login_failed:192.0.2.55:")).toBe(true);
    const burstStored = await db<{ severity: string }[]>`SELECT severity FROM security_events WHERE id=${burstId}`;
    expect(burstStored[0]!.severity).toBe("high");

    // 5b) A critical auth-failure burst stays critical (never downgraded to high).
    for (let i = 0; i < 9; i += 1) {
      await db`INSERT INTO security_events(agent_id,source,category,severity,rule_name,src_ip,summary,details,observed_at)
        VALUES(${null},${"hub_auth"},${"auth_failure"},${"critical"},${"admin_login_failed"},${"192.0.2.77"},${"Admin login failed"},${"{}"}::jsonb,NOW())`;
    }
    const criticalBurstId = await security.recordHubAuthEvent({
      category: "auth_failure",
      severity: "critical",
      ruleName: "admin_login_failed",
      srcIp: "192.0.2.77",
      summary: "Admin login failed",
    }, db);
    expect(criticalBurstId).toBeTruthy();
    const criticalStored = await db<{ severity: string }[]>`SELECT severity FROM security_events WHERE id=${criticalBurstId}`;
    expect(criticalStored[0]!.severity).toBe("critical");
    rows = await deliveries();
    expect(rows.at(-1)!.payload_summary).toContain("Security alert (critical)");

    // 5c) When redact_pii is on, the outbound payload redacts src_ip but dedup still uses the raw IP.
    await db`UPDATE privacy_settings SET redact_pii=TRUE WHERE id=1`;
    const piiId = await security.recordHubAuthEvent({
      category: "auth_failure",
      severity: "critical",
      ruleName: "admin_login_rate_limited",
      srcIp: "203.0.113.88",
      summary: "Admin login rate limit triggered",
    }, db);
    expect(piiId).toBeTruthy();
    rows = await deliveries();
    const piiDelivery = rows.at(-1)!;
    expect(piiDelivery.payload_summary).toContain("src=[REDACTED_IP]");
    expect(piiDelivery.payload_summary).not.toContain("203.0.113.88");
    expect(piiDelivery.dedup_key).toContain("203.0.113.88");
    await db`UPDATE privacy_settings SET redact_pii=FALSE WHERE id=1`;

    // 6) Fail-safe: even with the deliveries table gone, recording the security event
    //    itself succeeds and never throws (the auth path must not break).
    await db.unsafe("DROP TABLE notification_deliveries");
    const failSafeId = await security.recordHubAuthEvent({
      category: "auth_failure",
      severity: "critical",
      ruleName: "admin_login_rate_limited",
      srcIp: "203.0.113.77",
      summary: "Admin login rate limit triggered",
    }, db);
    expect(failSafeId).toBeTruthy();
    const stored = await db<{ id: string }[]>`SELECT id FROM security_events WHERE id=${failSafeId}`;
    expect(stored).toHaveLength(1);
  });
}, 60_000);

integration("list_security_events and get_security_summary return bounded measured output with citations and strict validation", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    const hostId = randomUUID();
    const hostId2 = randomUUID();
    const incidentId = randomUUID();
    await db`INSERT INTO agents(id,hostname,token_hash) VALUES(${hostId},${"web-01"},${"hash-a"}),(${hostId2},${"db-01"},${"hash-b"})`;
    await db`INSERT INTO incidents(id,agent_id,title,category) VALUES(${incidentId},${hostId},${"Security: sshd_bruteforce"},${"security_ssh_bruteforce"})`;

    const secretMarker = "TOPSECRET_DETAIL_MARKER";
    const insertEvent = async (input: {
      agentId: string | null; source: string; category: string; severity: string; ruleName: string;
      srcIp: string | null; summary: string; minutesAgo: number; incidentId?: string | null; details?: string;
    }) => {
      const id = randomUUID();
      await db`INSERT INTO security_events(id,agent_id,source,category,severity,rule_name,src_ip,target_service,event_count,window_seconds,summary,details,incident_id,observed_at)
        VALUES(${id},${input.agentId},${input.source},${input.category},${input.severity},${input.ruleName},${input.srcIp},${"sshd"},${3},${60},${input.summary},${input.details ?? "{}"}::jsonb,${input.incidentId ?? null},NOW() - (${input.minutesAgo} || ' minutes')::interval)`;
      return id;
    };

    const e1 = await insertEvent({ agentId: hostId, source: "ids_fail2ban", category: "ssh_bruteforce", severity: "high", ruleName: "sshd_bruteforce", srcIp: "198.51.100.23", summary: "5 failed SSH logins", minutesAgo: 5, incidentId, details: `{"note":"${secretMarker}"}` });
    const e2 = await insertEvent({ agentId: null, source: "hub_auth", category: "auth_failure", severity: "critical", ruleName: "admin_login_rate_limited", srcIp: "203.0.113.9", summary: "Admin login rate limit triggered", minutesAgo: 2 });
    const e3 = await insertEvent({ agentId: hostId2, source: "agent_fim", category: "config_tamper", severity: "medium", ruleName: "fim_etc_passwd", srcIp: null, summary: "File integrity mismatch", minutesAgo: 1 });
    const e4 = await insertEvent({ agentId: hostId, source: "ids_crowdsec", category: "web_scan", severity: "low", ruleName: "crowdsec_scan", srcIp: "192.0.2.8", summary: "HTTP scan detected", minutesAgo: 3 });

    const ctx: ChatToolContext = { db, allowLiveAgentChecks: false, threadId: randomUUID(), actor: "integration-test" };

    // --- list_security_events: unfiltered, newest first, default limit 10 ---
    const list = await executeChatTool(ctx, { name: "list_security_events", arguments: {} });
    expect(list.ok).toBe(true);
    expect(list.citations).toHaveLength(4);
    expect(list.citations.every((c) => c.kind === "security_event")).toBe(true);
    expect(list.citations.map((c) => c.id).sort()).toEqual([e1, e2, e3, e4].sort());
    const payload = JSON.parse(list.output) as { events: { id: string; severity: string; summary: string }[] };
    expect(payload.events).toHaveLength(4);
    expect(payload.events[0]!.id).toBe(e3); // newest first (1 minute ago)
    // The details JSONB (with the secret marker) is never selected by the tool.
    expect(list.output).not.toContain(secretMarker);
    // Output is bounded by MAX_TOOL_OUTPUT_CHARS.
    expect(list.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS + 64);

    // --- filters: severity, source, hostId, limit ---
    const highOnly = await executeChatTool(ctx, { name: "list_security_events", arguments: { severity: "high" } });
    expect(highOnly.ok).toBe(true);
    expect(highOnly.citations.map((c) => c.id)).toEqual([e1]);
    const hubOnly = await executeChatTool(ctx, { name: "list_security_events", arguments: { source: "hub_auth" } });
    expect(hubOnly.citations.map((c) => c.id)).toEqual([e2]);
    const hostScoped = await executeChatTool(ctx, { name: "list_security_events", arguments: { hostId } });
    expect(hostScoped.citations.map((c) => c.id).sort()).toEqual([e1, e4].sort());
    const oneRow = await executeChatTool(ctx, { name: "list_security_events", arguments: { limit: 1 } });
    expect(oneRow.citations).toHaveLength(1);
    expect(oneRow.citations[0]!.id).toBe(e3);

    // --- get_security_summary: counts over the trailing window ---
    const summary = await executeChatTool(ctx, { name: "get_security_summary", arguments: {} });
    expect(summary.ok).toBe(true);
    const summaryPayload = JSON.parse(summary.output) as {
      windowHours: number; total: number; escalated: number;
      bySeverity: Record<string, number>; bySource: Record<string, number>;
      topCategories: { category: string; count: number }[];
    };
    expect(summaryPayload.windowHours).toBe(24);
    expect(summaryPayload.total).toBe(4);
    expect(summaryPayload.escalated).toBe(1);
    expect(summaryPayload.bySeverity).toEqual({ low: 1, medium: 1, high: 1, critical: 1 });
    expect(summaryPayload.bySource.hub_auth).toBe(1);
    expect(summaryPayload.bySource.ids_fail2ban).toBe(1);
    expect(summaryPayload.topCategories[0]!.count).toBe(1);
    const customWindow = await executeChatTool(ctx, { name: "get_security_summary", arguments: { hours: 1 } });
    expect(customWindow.ok).toBe(true);
    expect((JSON.parse(customWindow.output) as { windowHours: number }).windowHours).toBe(1);

    // --- negative validation: every bad argument set is rejected and audited ---
    const badCalls: [string, Record<string, unknown>][] = [
      ["list_security_events", { hostId: "not-a-uuid" }],
      ["list_security_events", { hostId: 123 }],
      ["list_security_events", { severity: "nope" }],
      ["list_security_events", { severity: "HIGH" }],
      ["list_security_events", { source: "nope" }],
      ["list_security_events", { source: "shell" }],
      ["list_security_events", { limit: 0 }],
      ["list_security_events", { limit: 31 }],
      ["list_security_events", { limit: 1.5 }],
      ["list_security_events", { limit: "10" }],
      ["list_security_events", { unknown: true }],
      ["list_security_events", { hostId, severity: "high", extra: 1 }],
      ["get_security_summary", { hours: 0 }],
      ["get_security_summary", { hours: 721 }],
      ["get_security_summary", { hours: 1.5 }],
      ["get_security_summary", { hours: "24" }],
      ["get_security_summary", { hours: 24, extra: true }],
    ];
    for (const [name, args] of badCalls) {
      const res = await executeChatTool(ctx, { name, arguments: args });
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("invalid_arguments");
    }
    // Unknown (non-allowlisted) tool names are rejected outright.
    const shell = await executeChatTool(ctx, { name: "shell", arguments: { cmd: "id" } });
    expect(shell.ok).toBe(false);
    expect(shell.errorCode).toBe("unknown_tool");

    // --- audit events: calls (ok and rejected-argument) and rejections are recorded ---
    const audits = await db<{ action: string; data: Record<string, unknown> }[]>`
      SELECT action,data FROM audit_events
      WHERE action IN ('assistant.chat_tool_called','assistant.chat_tool_rejected')
        AND data->>'tool' IN ('list_security_events','get_security_summary','shell')`;
    const calledSecList = audits.filter((a) => a.action === "assistant.chat_tool_called" && a.data.tool === "list_security_events");
    expect(calledSecList.some((a) => a.data.ok === true)).toBe(true);
    expect(calledSecList.filter((a) => a.data.ok === false && a.data.errorCode === "invalid_arguments").length).toBe(12);
    const calledSummary = audits.filter((a) => a.action === "assistant.chat_tool_called" && a.data.tool === "get_security_summary");
    expect(calledSummary.some((a) => a.data.ok === true)).toBe(true);
    expect(calledSummary.filter((a) => a.data.ok === false).length).toBe(5);
    const rejectedShell = audits.filter((a) => a.action === "assistant.chat_tool_rejected" && a.data.tool === "shell");
    expect(rejectedShell).toHaveLength(1);
    expect(rejectedShell[0]!.data.reason).toBe("unknown_tool");
    // Audit payloads never carry raw argument values beyond validated ids.
    for (const audit of audits) {
      expect(JSON.stringify(audit.data)).not.toContain(secretMarker);
    }
  });
}, 60_000);

integration("list_security_events output is redacted and hard-capped under MAX_TOOL_OUTPUT_CHARS", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    const hostId = randomUUID();
    await db`INSERT INTO agents(id,hostname,token_hash) VALUES(${hostId},${"web-01"},${"hash-a"})`;
    // 30 rows with maximum-length summaries force the output cap.
    for (let i = 0; i < 30; i += 1) {
      await db`INSERT INTO security_events(agent_id,source,category,severity,rule_name,src_ip,summary,details,observed_at)
        VALUES(${hostId},${"ids_fail2ban"},${"ssh_bruteforce"},${"high"},${"sshd_bruteforce"},${"198.51.100.23"},${`summary ${i} `.repeat(90).slice(0, 1000)},${"{}"}::jsonb,NOW() - (${i} || ' seconds')::interval)`;
    }
    const ctx: ChatToolContext = { db, allowLiveAgentChecks: false };
    const res = await executeChatTool(ctx, { name: "list_security_events", arguments: { limit: 30 } });
    expect(res.ok).toBe(true);
    expect(res.citations).toHaveLength(30);
    expect(res.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS + 64);
    expect(res.output).toContain("[truncated");
  });
}, 60_000);

async function applySqlFiles(databaseUrl: string, names: string[]): Promise<void> {
  const { SQL } = await import("bun");
  const sql = new SQL(databaseUrl);
  try {
    for (const name of names) {
      const raw = await Bun.file(new URL(`../infra/db/${name}`, import.meta.url)).text();
      const statements = raw.split("-- statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
      for (const statement of statements) await sql.unsafe(statement);
    }
  } finally {
    await sql.close();
  }
}

integration("migration 026 backfills security_alert onto channels that already subscribe to incident_created", async () => {
  await withProviderTestDb(async (db, url) => {
    const names = (await Array.fromAsync(new Bun.Glob("*.sql").scan({ cwd: new URL("../infra/db", import.meta.url).pathname })))
      .filter((name) => /^\d+_.+\.sql$/.test(name))
      .sort();
    const before = names.filter((name) => name < "026_");
    await applySqlFiles(url, before);

    const subscribedId = randomUUID();
    const unrelatedId = randomUUID();
    await db`INSERT INTO notification_channels(id,name,kind,target_ciphertext,target_host,event_types)
      VALUES(${subscribedId},${"incidents"},${"webhook"},${"v1.dummy.nonce.ciphertext.tag"},${"hooks.example.com"},${"{incident_created}"}::text[])`;
    await db`INSERT INTO notification_channels(id,name,kind,target_ciphertext,target_host,event_types)
      VALUES(${unrelatedId},${"thresholds"},${"webhook"},${"v1.dummy.nonce.ciphertext.tag"},${"hooks.example.com"},${"{threshold_breach}"}::text[])`;

    await applySqlFiles(url, ["026_security_notifications_and_skill.sql"]);

    const subscribed = await db<{ event_types: string[] }[]>`SELECT event_types FROM notification_channels WHERE id=${subscribedId}`;
    expect(subscribed[0]!.event_types).toContain("incident_created");
    expect(subscribed[0]!.event_types).toContain("security_alert");
    const unrelated = await db<{ event_types: string[] }[]>`SELECT event_types FROM notification_channels WHERE id=${unrelatedId}`;
    expect(unrelated[0]!.event_types).toEqual(["threshold_breach"]);
  });
}, 60_000);

integration("host-scoped security incidents notify security_alert channels and skip incident_created-only channels", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    const securityChannel = await seedChannel(db, ["security_alert"]);
    const incidentChannel = await seedChannel(db, ["incident_created"]);
    const hostId = randomUUID();
    await db`INSERT INTO agents(id,hostname,token_hash) VALUES(${hostId},${"web-01"},${"hash-a"})`;

    await security.recordAgentSecurityEvents(hostId, [{
      source: "ids_fail2ban",
      category: "ssh_bruteforce",
      severity: "high",
      ruleName: "sshd_bruteforce",
      srcIp: "198.51.100.23",
      targetService: "sshd",
      eventCount: 5,
      windowSeconds: 60,
      summary: "5 failed SSH logins",
      details: {},
      observedAt: new Date().toISOString(),
    }], db);

    const deliveries = await db<{ channel_id: string; event_type: string }[]>`
      SELECT channel_id,event_type FROM notification_deliveries ORDER BY created_at`;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.channel_id).toBe(securityChannel);
    expect(deliveries[0]!.event_type).toBe("security_alert");
    expect(deliveries.some((row) => row.channel_id === incidentChannel)).toBe(false);
  });
}, 60_000);
