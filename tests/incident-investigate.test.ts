import { expect, test } from "bun:test";

const root = new URL("../", import.meta.url).pathname;

async function runInvestigateScenario(observedServices: { name: string; runtime: string }[], reportedUnit: string | null) {
  const script = `
    import { mock } from "bun:test";
    import { encryptProviderKey, readProviderMasterKey } from "./packages/ai/src/credentials.ts";

    const HUB = new URL("./apps/hub/src/", import.meta.url).pathname;
    const INCIDENT_ID = "a0000000-0000-4000-8000-000000000001";
    const AGENT_ID = "b0000000-0000-4000-8000-000000000002";
    const PROVIDER_ID = "c0000000-0000-4000-8000-000000000003";
    const INV_ID = "d0000000-0000-4000-8000-000000000004";
    const masterKey = readProviderMasterKey(process.env);
    const ciphertext = encryptProviderKey(PROVIDER_ID, "sk-test-investigate-key", masterKey);
    const diagnosticsCalls = [];
    const observedServices = ${JSON.stringify(observedServices)};
    const reportedUnit = ${JSON.stringify(reportedUnit)};

    const fakeDb = Object.assign(
      (strings) => {
        const sql = strings.join("?");
        if (sql.includes("FROM privacy_settings")) {
          return Promise.resolve([{
            ai_egress_consent_granted: true,
            consent_version: "2026-04-01",
            consented_at: new Date(),
            consented_by: "admin",
            redact_pii: true,
            updated_at: new Date(),
          }]);
        }
        if (sql.includes("FROM ai_providers")) {
          return Promise.resolve([{
            id: PROVIDER_ID,
            enabled: true,
            revision: 1,
            api_key_ciphertext: ciphertext,
            name: "test-provider",
            protocol: "openai-compatible",
            base_url: "https://api.example.test/v1",
          }]);
        }
        if (sql.includes("FROM incidents")) {
          return Promise.resolve([{ agent_id: AGENT_ID, category: "cpu", status: "open" }]);
        }
        if (sql.includes("FROM investigations")) {
          return Promise.resolve([]);
        }
        if (sql.includes("FROM host_services")) {
          return Promise.resolve(observedServices.map(s => ({ ...s })));
        }
        if (sql.includes("FROM host_systemd_reports")) {
          return Promise.resolve(reportedUnit ? [{ unit: reportedUnit }] : []);
        }
        if (sql.includes("INSERT INTO investigations")) {
          return Promise.resolve([{ id: INV_ID }]);
        }
        return Promise.resolve([]);
      },
      { close: async () => {}, begin: async (fn) => fn(fakeDb) },
    );

    mock.module(HUB + "db.ts", () => ({
      db: fakeDb,
      audit: async () => {},
      hashSecret: (v) => v,
    }));
    mock.module(HUB + "agents.ts", () => ({
      agentOnline: () => true,
      requestDiagnostics: async (agentId, incidentId, tool, service) => {
        diagnosticsCalls.push({ agentId, incidentId, tool, service: service ?? null });
      },
    }));

    const { incidentRoutes } = await import(HUB + "incidents.ts");
    const res = await incidentRoutes(
      new Request("http://hub.test/api/incidents/" + INCIDENT_ID + "/investigate", {
        method: "POST",
        headers: {
          origin: process.env.ALLOWED_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ providerId: PROVIDER_ID, providerRevision: 1, model: "gpt-test" }),
      }),
      "/api/incidents/" + INCIDENT_ID + "/investigate",
      "POST",
    );
    console.log(JSON.stringify({ status: res?.status, diagnosticsCalls }));
  `;

  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "test",
      DATABASE_URL: "postgres://opspilot:opspilot@127.0.0.1:5433/opspilot",
      SESSION_SECRET: "opspilot-incident-investigate-unit-secret",
      ALLOWED_ORIGIN: "https://ops.example.test",
      AI_PROVIDER_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    },
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(`Investigate scenario failed (${exit}): ${stderr || stdout}`);
  return JSON.parse(stdout) as {
    status: number;
    diagnosticsCalls: { agentId: string; incidentId: string; tool: string; service: string | null }[];
  };
}

test("investigateIncident probes service_status for opted-in systemd unit even when a non-systemd workload shares its name", async () => {
  const { status, diagnosticsCalls } = await runInvestigateScenario(
    [{ name: "api.service", runtime: "docker" }],
    "api.service",
  );
  expect(status).toBe(202);
  expect(diagnosticsCalls.map((call) => [call.tool, call.service])).toEqual([
    ["disk_usage", null],
    ["listening_ports", null],
    ["top_processes", null],
    ["oom_events", null],
    ["service_status", "api.service"],
    ["recent_logs", "api.service"],
    ["docker_status", null],
    ["docker_logs", "api.service"],
  ]);
});

test("investigateIncident does not duplicate service_status when the systemd unit is already in host_services", async () => {
  const { status, diagnosticsCalls } = await runInvestigateScenario(
    [
      { name: "api.service", runtime: "docker" },
      { name: "api.service", runtime: "systemd" },
    ],
    "api.service",
  );
  expect(status).toBe(202);
  expect(diagnosticsCalls.map((call) => [call.tool, call.service])).toEqual([
    ["disk_usage", null],
    ["listening_ports", null],
    ["top_processes", null],
    ["oom_events", null],
    ["service_status", "api.service"],
    ["recent_logs", "api.service"],
    ["docker_status", null],
    ["docker_logs", "api.service"],
  ]);
});
