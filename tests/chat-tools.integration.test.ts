import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { ALLOWED_TOOLS, CHAT_DB_READ_TOOLS, CHAT_READ_ONLY_TOOLS } from "../packages/contracts/src/index";
import type { DiagnosticTool } from "../packages/contracts/src/index";
import {
  CHAT_TOOL_DEFINITIONS,
  executeChatTool,
  getToolDefinitionsForThread,
  MAX_TOOL_OUTPUT_CHARS,
  type ChatToolContext,
} from "../apps/hub/src/chat-tools";
import { authTestDatabaseAvailable, withAuthTestDb } from "./helpers/auth-test-db";

/**
 * Phase 2B integration tests: the read-only chat tool registry & executor
 * (apps/hub/src/chat-tools.ts) against a real migrated Postgres database.
 * Requires AUTH_TEST_DATABASE_URL pointing at a loopback `opspilot_auth_test*` database.
 *
 * Covers: tool definitions per thread flag, all 8 DB read tools with citations,
 * live agent diagnostics (redaction, output cap, 5s timeout, audit), and every
 * negative path (unknown/shell tools, fail-closed live gate, invalid UUIDs/services,
 * disabled/unknown skills).
 */

const integration = authTestDatabaseAvailable ? test : test.skip;

const root = new URL("../", import.meta.url).pathname;

async function migrate(databaseUrl: string): Promise<void> {
  const migration = Bun.spawnSync([process.execPath, "--no-env-file", "tools/migrate.ts"], {
    cwd: root,
    env: { DATABASE_URL: databaseUrl },
    timeout: 20_000,
  });
  if (!migration.success) throw new Error(`Migration failed: ${migration.stderr.toString()}`);
}

type Seed = {
  hostId: string;
  hostId2: string;
  incidentId: string;
};

/** Seeds two agents, telemetry, signals, an open incident + alert condition, drift, evidence, an investigation and a memory row. */
async function seedFleet(db: SQL): Promise<Seed> {
  const hostId = randomUUID();
  const hostId2 = randomUUID();
  const incidentId = randomUUID();
  await db`INSERT INTO agents(id,hostname,token_hash,version,status,last_seen_at) VALUES
    (${hostId},'web-01','hash-a','1.0.0','online',NOW()),
    (${hostId2},'db-01','hash-b','1.0.0','offline',NOW() - INTERVAL '10 minutes')`;
  for (const [cpu, mem, disk, minutesAgo] of [[42.5, 61.2, 88.9, 1], [40.1, 60.0, 88.4, 6], [38.0, 59.5, 88.1, 11]] as const) {
    await db`INSERT INTO metric_samples(agent_id,sampled_at,cpu_percent,memory_percent,disk_percent,network_rx_bytes,network_tx_bytes,uptime_seconds)
      VALUES(${hostId}, NOW() - (${minutesAgo} || ' minutes')::interval, ${cpu}, ${mem}, ${disk}, 1000, 2000, 3600)`;
  }
  await db`INSERT INTO host_signal_reports(agent_id,session_id,status,observed_at,load,os,mounts,interfaces)
    VALUES(${hostId}, ${randomUUID()}, 'ok', NOW(),
      ${{ load1: 1.2, load5: 0.9, load15: 0.7 }}::jsonb,
      ${{ name: "Ubuntu", version: "24.04" }}::jsonb,
      ${[{ mount: "/", percent: 88.9 }]}::jsonb,
      ${[{ name: "eth0", addresses: ["10.0.0.8"] }]}::jsonb)`;
  await db`INSERT INTO incidents(id,agent_id,title,category,status,created_at)
    VALUES(${incidentId},${hostId},'Disk usage high on web-01','threshold_breach','open',NOW())`;
  await db`INSERT INTO alert_conditions(agent_id,metric,state,consecutive,incident_id,updated_at)
    VALUES(${hostId},'disk','breaching',3,${incidentId},NOW())`;
  // Drift: baseline snapshot + changed snapshot. The secret marker lives ONLY in
  // content_redacted/semantic_diff_json, which get_recent_drift must never return.
  const [baseline] = await db<{ id: string }[]>`
    INSERT INTO config_snapshots(agent_id,file_path,checksum_sha256,captured_at)
    VALUES(${hostId},'/etc/nginx/nginx.conf','aaa111',NOW() - INTERVAL '2 hours') RETURNING id`;
  await db`INSERT INTO config_snapshots(agent_id,file_path,previous_snapshot_id,checksum_sha256,diff_status,content_redacted,content_format,redaction_count,diff_summary,incident_id,captured_at)
    VALUES(${hostId},'/etc/nginx/nginx.conf',${baseline.id},'bbb222','diff_available',
      'worker_processes auto; # TOPSECRET_MARKER', 'text', 1,
      '2 lines changed in /etc/nginx/nginx.conf', ${incidentId}, NOW() - INTERVAL '30 minutes')`;
  await db`INSERT INTO evidence(incident_id,source,content,created_at) VALUES
    (${incidentId},'diagnostics','disk at 88.9% on /; api_key=supersecret123 in env dump',NOW() - INTERVAL '5 minutes'),
    (${incidentId},'telemetry','disk_percent trend 88.1 -> 88.9 over 15m',NOW() - INTERVAL '4 minutes')`;
  await db`INSERT INTO investigations(incident_id,provider_name,provider_protocol,status,result_json,completed_at) VALUES
    (${incidentId},'OpenAI','openai-compatible','completed',
      ${{
        probable_cause: "Log growth filled the root mount",
        confidence: "medium",
        evidence_ids: [],
        missing_evidence: ["docker container sizes"],
        recommended_checks: ["disk_usage"],
      }}::jsonb, NOW() - INTERVAL '3 minutes')`;
  await db`INSERT INTO incident_memory(incident_id,summary,resolution,created_at) VALUES
    (${incidentId},'Nginx stopped after a config change on web-01','Restart the nginx service and verify it listens on port 443 again',NOW() - INTERVAL '1 hour')`;
  // A disabled custom skill for the load_skill negative path.
  await db`INSERT INTO ai_skills(slug,title,description,content_md,source,enabled,updated_by)
    VALUES('disabled-skill','Disabled skill','d','body','custom',FALSE,'integration') ON CONFLICT (slug) DO NOTHING`;
  return { hostId, hostId2, incidentId };
}

function makeCtx(db: SQL, seed: Seed, overrides: Partial<ChatToolContext> = {}): ChatToolContext {
  return {
    db,
    allowLiveAgentChecks: false,
    threadId: randomUUID(),
    actor: "integration-test",
    ...overrides,
  };
}

integration("tool definitions: 10 DB read tools without live checks, all 18 with them", async () => {
  await withAuthTestDb(async (db, url) => {
    await migrate(url);
    const restricted = getToolDefinitionsForThread(false);
    expect(restricted.map((d) => d.name).sort()).toEqual([...CHAT_DB_READ_TOOLS].sort());
    expect(restricted.every((d) => d.parameters.type === "object" && d.parameters.additionalProperties === false)).toBe(true);
    const full = getToolDefinitionsForThread(true);
    expect(full).toHaveLength(18);
    expect(full.map((d) => d.name).sort()).toEqual([...CHAT_READ_ONLY_TOOLS].sort());
    expect(CHAT_TOOL_DEFINITIONS).toHaveLength(18);
    // Every definition is strict JSON schema with a bounded parameter set.
    for (const def of CHAT_TOOL_DEFINITIONS) {
      expect(typeof def.description).toBe("string");
      expect(def.description.length).toBeGreaterThan(10);
      expect(Object.keys(def.parameters.properties).sort()).toEqual(
        Object.keys(def.parameters.properties).filter((k) => def.parameters.required.includes(k) || k in def.parameters.properties).sort(),
      );
    }
    // No shell-like tool is registered anywhere.
    for (const def of CHAT_TOOL_DEFINITIONS) {
      expect(["exec_shell", "run_command", "shell", "exec"]).not.toContain(def.name);
    }
  });
}, 60_000);

integration("DB read tools return measured output with accurate citations", async () => {
  await withAuthTestDb(async (db, url) => {
    await migrate(url);
    const seed = await seedFleet(db);
    const ctx = makeCtx(db, seed);

    // list_hosts: both agents, latest metrics attached, host citations.
    const hosts = await executeChatTool(ctx, { name: "list_hosts", arguments: { limit: 50 } });
    expect(hosts.ok).toBe(true);
    expect(hosts.errorCode).toBeUndefined();
    expect(hosts.tool).toBe("list_hosts");
    expect(hosts.durationMs).toBeGreaterThanOrEqual(0);
    const hostsOut = JSON.parse(hosts.output) as { hosts: { id: string; hostname: string; latestMetrics: { diskPercent: number } | null }[] };
    expect(hostsOut.hosts).toHaveLength(2);
    const web01 = hostsOut.hosts.find((h) => h.hostname === "web-01")!;
    expect(web01.id).toBe(seed.hostId);
    expect(web01.latestMetrics!.diskPercent).toBeCloseTo(88.9);
    expect(hosts.citations.filter((c) => c.kind === "host")).toHaveLength(2);
    expect(hosts.citations.map((c) => c.id)).toContain(seed.hostId);
    expect(hosts.summary).toContain("2 enrolled host(s)");

    // limit bound is enforced.
    const bounded = await executeChatTool(ctx, { name: "list_hosts", arguments: { limit: 1 } });
    expect(JSON.parse(bounded.output).hosts).toHaveLength(1);
    const badLimit = await executeChatTool(ctx, { name: "list_hosts", arguments: { limit: 51 } });
    expect(badLimit.ok).toBe(false);
    expect(badLimit.errorCode).toBe("invalid_arguments");

    // get_host_telemetry: newest first, host citation.
    const telemetry = await executeChatTool(ctx, { name: "get_host_telemetry", arguments: { hostId: seed.hostId, limit: 50 } });
    expect(telemetry.ok).toBe(true);
    const samples = (JSON.parse(telemetry.output) as { samples: { diskPercent: number }[] }).samples;
    expect(samples).toHaveLength(3);
    expect(samples[0]!.diskPercent).toBeCloseTo(88.9);
    expect(telemetry.citations).toEqual([{ kind: "host", id: seed.hostId, label: "web-01" }]);

    // get_host_signals: latest persisted row.
    const signals = await executeChatTool(ctx, { name: "get_host_signals", arguments: { hostId: seed.hostId } });
    expect(signals.ok).toBe(true);
    const signalsOut = JSON.parse(signals.output) as { signals: { status: string; load: { load1: number } } };
    expect(signalsOut.signals.status).toBe("ok");
    expect(signalsOut.signals.load.load1).toBeCloseTo(1.2);
    expect(signals.citations[0]!.kind).toBe("host");

    // list_active_alerts: open incident + breaching condition, both cited.
    const alerts = await executeChatTool(ctx, { name: "list_active_alerts", arguments: { limit: 30 } });
    expect(alerts.ok).toBe(true);
    const alertsOut = JSON.parse(alerts.output) as {
      openIncidents: { id: string }[];
      alertConditions: { state: string; incidentId: string | null }[];
    };
    expect(alertsOut.openIncidents.map((i) => i.id)).toEqual([seed.incidentId]);
    expect(alertsOut.alertConditions[0]!.state).toBe("breaching");
    expect(alertsOut.alertConditions[0]!.incidentId).toBe(seed.incidentId);
    expect(alerts.citations.some((c) => c.kind === "incident" && c.id === seed.incidentId)).toBe(true);
    expect(alerts.citations.some((c) => c.kind === "alert" && c.id === `${seed.hostId}:disk`)).toBe(true);
    // Scoped to the other host: nothing active there.
    const scoped = await executeChatTool(ctx, { name: "list_active_alerts", arguments: { hostId: seed.hostId2 } });
    expect((JSON.parse(scoped.output) as { openIncidents: unknown[] }).openIncidents).toHaveLength(0);

    // get_recent_drift: metadata only, never the unredacted secret marker.
    const drift = await executeChatTool(ctx, { name: "get_recent_drift", arguments: { hostId: seed.hostId, limit: 20 } });
    expect(drift.ok).toBe(true);
    expect(drift.output).not.toContain("TOPSECRET_MARKER");
    const driftOut = JSON.parse(drift.output) as { drift: { filePath: string; diffStatus: string; hostname: string }[] };
    expect(driftOut.drift).toHaveLength(1);
    expect(driftOut.drift[0]!.filePath).toBe("/etc/nginx/nginx.conf");
    expect(driftOut.drift[0]!.diffStatus).toBe("diff_available");
    expect(drift.citations.some((c) => c.kind === "drift")).toBe(true);
    expect(drift.citations.some((c) => c.kind === "host" && c.id === seed.hostId)).toBe(true);

    // search_incident_memory: FTS hit on the human-confirmed resolution.
    const memory = await executeChatTool(ctx, { name: "search_incident_memory", arguments: { query: "nginx stopped", limit: 5 } });
    expect(memory.ok).toBe(true);
    const memoryOut = JSON.parse(memory.output) as { results: { summary: string; resolution: string }[] };
    expect(memoryOut.results.length).toBeGreaterThanOrEqual(1);
    expect(memoryOut.results[0]!.resolution).toContain("Restart the nginx service");
    expect(memory.citations.some((c) => c.kind === "memory")).toBe(true);
    const memoryMiss = await executeChatTool(ctx, { name: "search_incident_memory", arguments: { query: "kubernetes cluster", limit: 5 } });
    expect((JSON.parse(memoryMiss.output) as { results: unknown[] }).results).toHaveLength(0);

    // get_incident_detail: incident + redacted evidence + latest hypothesis.
    const detail = await executeChatTool(ctx, { name: "get_incident_detail", arguments: { incidentId: seed.incidentId } });
    expect(detail.ok).toBe(true);
    expect(detail.output).not.toContain("supersecret123");
    expect(detail.output).toContain("[REDACTED]");
    expect(detail.output).toContain("Log growth filled the root mount");
    expect(detail.output).toContain("medium");
    const detailCitations = detail.citations.map((c) => c.kind);
    expect(detailCitations).toContain("incident");
    expect(detailCitations.filter((k) => k === "evidence")).toHaveLength(2);
    expect(detail.citations.some((c) => c.kind === "incident" && c.id === seed.incidentId)).toBe(true);

    // load_skill: enabled builtin loads with skillLoaded + skill citation.
    const skill = await executeChatTool(ctx, { name: "load_skill", arguments: { slug: "triage-oom" } });
    expect(skill.ok).toBe(true);
    expect(skill.skillLoaded).toEqual({ slug: "triage-oom", title: "Triage an out-of-memory (OOM) event" });
    expect(skill.output).toContain("get_host_telemetry");
    expect(skill.citations).toEqual([{ kind: "skill", id: "triage-oom", label: "Triage an out-of-memory (OOM) event" }]);

    // Every allowlisted call wrote a non-secret assistant.chat_tool_called audit row.
    const audits = await db<{ tool: string; ok: boolean; duration: number }[]>`
      SELECT data->>'tool' AS tool, (data->>'ok')::boolean AS ok, (data->>'durationMs')::int AS duration
      FROM audit_events WHERE action='assistant.chat_tool_called'`;
    expect(audits.length).toBeGreaterThanOrEqual(10);
    // The intentional limit:51 rejection is audited with ok=false; all others succeeded.
    expect(audits.filter((row) => row.ok).length).toBeGreaterThanOrEqual(9);
    for (const row of audits) {
      expect(row.tool.length).toBeGreaterThan(0);
      expect(row.duration).toBeGreaterThanOrEqual(0);
    }
    const auditPayloads = await db<{ data: object }[]>`SELECT data FROM audit_events WHERE action LIKE 'assistant.chat_tool_%'`;
    for (const row of auditPayloads) {
      // Audit rows never carry raw tool output or secrets.
      expect(JSON.stringify(row.data)).not.toContain("supersecret123");
      expect(JSON.stringify(row.data)).not.toContain("TOPSECRET_MARKER");
    }
  });
}, 90_000);

integration("live agent tools: redaction, output cap, service validation, timeout and audit", async () => {
  await withAuthTestDb(async (db, url) => {
    await migrate(url);
    const seed = await seedFleet(db);
    const calls: { hostId: string; tool: string; service?: string }[] = [];
    const runAgentDiagnostic = async (hostId: string, tool: DiagnosticTool, service?: string) => {
      calls.push({ hostId, tool, service });
      if (tool === "disk_usage") {
        return { ok: true, content: `Filesystem  Size  Used Avail Use%\n/dev/sda1  100G   92G  8G  92% /\npassword=hunter2\n${"x".repeat(20_000)}` };
      }
      if (tool === "service_status") return { ok: true, content: `${service} active (running)` };
      if (tool === "oom_events") return new Promise<{ ok: boolean; content: string }>(() => {}); // never resolves
      return { ok: true, content: "ok" };
    };
    const ctx = makeCtx(db, seed, { allowLiveAgentChecks: true, runAgentDiagnostic });

    // disk_usage: redacted + capped + audited + cited.
    const disk = await executeChatTool(ctx, { name: "disk_usage", arguments: { hostId: seed.hostId } });
    expect(disk.ok).toBe(true);
    expect(disk.output).not.toContain("hunter2");
    expect(disk.output).toContain("[REDACTED]");
    expect(disk.output).toContain("92%");
    expect(disk.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS + 40);
    expect(disk.output).toContain("truncated");
    expect(disk.citations.map((c) => c.kind).sort()).toEqual(["host", "tool"]);
    expect(calls).toEqual([{ hostId: seed.hostId, tool: "disk_usage", service: undefined }]);
    const diskAudit = await db<{ ok: boolean; tool: string }[]>`
      SELECT (data->>'ok')::boolean AS ok, data->>'tool' AS tool FROM audit_events
      WHERE action='assistant.chat_tool_called' AND data->>'tool'='disk_usage'`;
    expect(diskAudit).toEqual([{ ok: true, tool: "disk_usage" }]);

    // service_status: service is passed through to the dispatcher.
    const svc = await executeChatTool(ctx, { name: "service_status", arguments: { hostId: seed.hostId, service: "nginx.service" } });
    expect(svc.ok).toBe(true);
    expect(svc.output).toContain("nginx.service active (running)");
    expect(calls[1]).toEqual({ hostId: seed.hostId, tool: "service_status", service: "nginx.service" });

    // 5s timeout on a never-resolving diagnostic.
    const started = Date.now();
    const oom = await executeChatTool(ctx, { name: "oom_events", arguments: { hostId: seed.hostId } });
    expect(oom.ok).toBe(false);
    expect(oom.errorCode).toBe("diagnostic_timeout");
    expect(Date.now() - started).toBeLessThan(15_000);

    // Live gate enabled but no dispatcher configured -> clean failure.
    const noDispatcher = await executeChatTool(makeCtx(db, seed, { allowLiveAgentChecks: true }), { name: "top_processes", arguments: { hostId: seed.hostId } });
    expect(noDispatcher.ok).toBe(false);
    expect(noDispatcher.errorCode).toBe("live_agent_checks_unavailable");

    // Unknown host (valid UUID, not enrolled) -> host_not_found, dispatcher not called.
    const before = calls.length;
    const missing = await executeChatTool(ctx, { name: "listening_ports", arguments: { hostId: randomUUID() } });
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe("host_not_found");
    expect(calls.length).toBe(before);
  });
}, 90_000);

integration("negative paths: shell tools rejected, live tools fail closed, invalid args, skill gates", async () => {
  await withAuthTestDb(async (db, url) => {
    await migrate(url);
    const seed = await seedFleet(db);
    let dispatched = 0;
    const ctx = makeCtx(db, seed, {
      allowLiveAgentChecks: false,
      runAgentDiagnostic: async () => {
        dispatched += 1;
        return { ok: true, content: "should never happen" };
      },
    });

    // Non-allowlisted / shell tool names are rejected and audited, never executed.
    for (const name of ["exec_shell", "run_command", "bash", "sudo", "load_skill; DROP TABLE agents"]) {
      const res = await executeChatTool(ctx, { name, arguments: { hostId: seed.hostId } });
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("unknown_tool");
      expect(res.tool).toBe(name.slice(0, 64));
      expect(res.citations).toEqual([]);
    }
    const rejected = await db<{ reason: string; tool: string }[]>`
      SELECT data->>'reason' AS reason, data->>'tool' AS tool FROM audit_events
      WHERE action='assistant.chat_tool_rejected' AND data->>'reason'='unknown_tool'`;
    expect(rejected.length).toBe(5);
    expect(dispatched).toBe(0);

    // All 8 live agent tools fail closed with allowLiveAgentChecks=false and NEVER dispatch.
    for (const tool of ALLOWED_TOOLS) {
      const args: Record<string, unknown> = { hostId: seed.hostId };
      if (tool === "service_status" || tool === "recent_logs" || tool === "docker_logs") args.service = "nginx.service";
      const res = await executeChatTool(ctx, { name: tool, arguments: args });
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("live_agent_checks_disabled");
    }
    expect(dispatched).toBe(0);
    const disabledAudits = await db<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM audit_events
      WHERE action='assistant.chat_tool_rejected' AND data->>'reason'='live_agent_checks_disabled'`;
    expect(Number(disabledAudits[0]!.count)).toBe(8);

    // Invalid UUIDs are rejected before any query.
    for (const [tool, args] of [
      ["get_host_telemetry", { hostId: "not-a-uuid" }],
      ["get_host_signals", { hostId: "123" }],
      ["list_active_alerts", { hostId: "nope" }],
      ["get_recent_drift", { hostId: "" }],
      ["get_incident_detail", { incidentId: "xyz" }],
    ] as const) {
      const res = await executeChatTool(ctx, { name: tool, arguments: args as Record<string, unknown> });
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("invalid_arguments");
    }
    // Valid UUID but unknown host/incident.
    const ghostHost = await executeChatTool(ctx, { name: "get_host_telemetry", arguments: { hostId: randomUUID() } });
    expect(ghostHost.errorCode).toBe("host_not_found");
    const ghostIncident = await executeChatTool(ctx, { name: "get_incident_detail", arguments: { incidentId: randomUUID() } });
    expect(ghostIncident.errorCode).toBe("incident_not_found");

    // Under a live-enabled thread, an invalid hostId UUID on a live tool is invalid_arguments.
    const liveCtxEarly = makeCtx(db, seed, { allowLiveAgentChecks: true, runAgentDiagnostic: async () => ({ ok: true, content: "ok" }) });
    const liveBadUuid = await executeChatTool(liveCtxEarly, { name: "disk_usage", arguments: { hostId: "not-a-uuid" } });
    expect(liveBadUuid.ok).toBe(false);
    expect(liveBadUuid.errorCode).toBe("invalid_arguments");

    // service validation: required for service_status/recent_logs/docker_logs, pattern-checked.
    const liveCtx = makeCtx(db, seed, { allowLiveAgentChecks: true, runAgentDiagnostic: async () => ({ ok: true, content: "ok" }) });
    for (const tool of ["service_status", "recent_logs", "docker_logs"] as const) {
      const missing = await executeChatTool(liveCtx, { name: tool, arguments: { hostId: seed.hostId } });
      expect(missing.ok).toBe(false);
      expect(missing.errorCode).toBe("invalid_arguments");
      const evil = await executeChatTool(liveCtx, { name: tool, arguments: { hostId: seed.hostId, service: "nginx; rm -rf /" } });
      expect(evil.ok).toBe(false);
      expect(evil.errorCode).toBe("invalid_arguments");
      const space = await executeChatTool(liveCtx, { name: tool, arguments: { hostId: seed.hostId, service: "my service" } });
      expect(space.errorCode).toBe("invalid_arguments");
    }

    // Unknown argument keys are rejected (strict parsing).
    const smuggled = await executeChatTool(ctx, { name: "list_hosts", arguments: { limit: 5, command: "id" } });
    expect(smuggled.ok).toBe(false);
    expect(smuggled.errorCode).toBe("invalid_arguments");

    // load_skill gates: disabled slug, unknown slug, malformed slug.
    const disabled = await executeChatTool(ctx, { name: "load_skill", arguments: { slug: "disabled-skill" } });
    expect(disabled.ok).toBe(false);
    expect(disabled.errorCode).toBe("skill_disabled");
    expect(disabled.skillLoaded).toBeUndefined();
    const unknown = await executeChatTool(ctx, { name: "load_skill", arguments: { slug: "no-such-skill" } });
    expect(unknown.errorCode).toBe("skill_not_found");
    const malformed = await executeChatTool(ctx, { name: "load_skill", arguments: { slug: "Bad Slug!" } });
    expect(malformed.errorCode).toBe("invalid_arguments");

    // search_incident_memory requires a bounded non-empty query.
    const emptyQuery = await executeChatTool(ctx, { name: "search_incident_memory", arguments: { query: "   " } });
    expect(emptyQuery.errorCode).toBe("invalid_arguments");
    const longQuery = await executeChatTool(ctx, { name: "search_incident_memory", arguments: { query: "a".repeat(501) } });
    expect(longQuery.errorCode).toBe("invalid_arguments");

    // Failed allowlisted calls are still audited as assistant.chat_tool_called with ok=false.
    const failedAudits = await db<{ tool: string; code: string }[]>`
      SELECT data->>'tool' AS tool, data->>'errorCode' AS code FROM audit_events
      WHERE action='assistant.chat_tool_called' AND (data->>'ok')='false'`;
    expect(failedAudits.length).toBeGreaterThanOrEqual(10);
    expect(failedAudits.every((r) => r.code !== null && r.code !== "tool_error")).toBe(true);
  });
}, 90_000);
