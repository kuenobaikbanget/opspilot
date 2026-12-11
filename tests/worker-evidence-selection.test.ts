import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { encryptProviderKey, readProviderMasterKey } from "../packages/ai/src/credentials";
import { MAX_DIAGNOSIS_EVIDENCE_ITEMS, type generateDiagnosis } from "../packages/ai/src/index";
import { planInvestigationTools } from "../packages/contracts/src/host-lifecycle";
import { runOneInvestigation } from "../apps/worker/src/jobs";

const JOB_ID = "a0000000-0000-4000-8000-000000000101";
const INCIDENT_ID = "b0000000-0000-4000-8000-000000000102";
const PROVIDER_ID = "c0000000-0000-4000-8000-000000000103";
const masterKey = readProviderMasterKey({ AI_PROVIDER_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" })!;
const ciphertext = encryptProviderKey(PROVIDER_ID, "sk-test-worker-evidence-key", masterKey);

type EvidenceRow = { id: string; source: string; content: string; created_at: Date };

function makeFakeDb(evidenceRows: EvidenceRow[]) {
  const captured: { evidenceLimit?: number; completed?: boolean } = {};
  const fakeDb = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes("UPDATE investigations SET") && sql.includes("status='completed'")) {
        captured.completed = true;
        return Promise.resolve([{ id: JOB_ID }]);
      }
      if (sql.includes("UPDATE investigations SET") && sql.includes("status='running'")) {
        return Promise.resolve([{
          id: JOB_ID,
          incident_id: INCIDENT_ID,
          provider_id: PROVIDER_ID,
          provider_revision: 1,
          provider_model: "gpt-test",
          attempts: 1,
          max_attempts: 3,
        }]);
      }
      if (sql.includes("FROM investigations") && sql.includes("status='running'")) return Promise.resolve([]);
      if (sql.includes("FROM investigations") && sql.includes("status='queued'")) {
        return Promise.resolve([{ id: JOB_ID, provider_id: PROVIDER_ID }]);
      }
      if (sql.includes("FROM ai_providers")) {
        return Promise.resolve([{
          id: PROVIDER_ID,
          protocol: "openai-compatible",
          base_url: "https://api.example.test/v1",
          enabled: true,
          revision: 1,
          api_key_ciphertext: ciphertext,
        }]);
      }
      if (sql.includes("FROM privacy_settings")) {
        return Promise.resolve([{
          ai_egress_consent_granted: true,
          consent_version: "2026-04-01",
          consented_at: new Date(),
          consented_by: "admin",
          redact_pii: false,
          updated_at: new Date(),
        }]);
      }
      if (sql.includes("FROM incidents")) {
        return Promise.resolve([{ title: "Service outage on web-01", category: "service" }]);
      }
      if (sql.includes("FROM evidence")) {
        const limitMatch = sql.match(/LIMIT\s+(\d+)/i);
        const limit = limitMatch ? Number(limitMatch[1]) : (typeof values[1] === "number" ? values[1] : evidenceRows.length);
        captured.evidenceLimit = limit;
        const sorted = [...evidenceRows].sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
        return Promise.resolve(sorted.slice(0, limit));
      }
      if (sql.includes("FROM incident_memories")) return Promise.resolve([]);
      return Promise.resolve([]);
    },
    { close: async () => {}, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeDb) },
  ) as unknown as SQL;

  return { fakeDb, captured };
}

test("runOneInvestigation delivers all 13 planned probes plus initial trigger evidence to the model", async () => {
  const plan = planInvestigationTools("service", [
    { name: "nginx.service", runtime: "systemd" },
    { name: "postgres.service", runtime: "systemd" },
    { name: "redis.service", runtime: "systemd" },
    { name: "storefront", runtime: "docker" },
    { name: "worker", runtime: "docker" },
  ]);
  expect(plan).toHaveLength(13);

  const baseMs = Date.parse("2026-06-01T12:00:00.000Z");
  const rows: EvidenceRow[] = [
    {
      id: "ev-initial-trigger",
      source: "metrics",
      content: "service=nginx error: threshold exceeded",
      created_at: new Date(baseMs),
    },
    ...plan.map(([tool, svc], i) => ({
      id: `ev-probe-${i}`,
      source: `tool:${tool}`,
      content: svc ? `success=true; output=${svc} ok` : `success=true; output=${tool} ok`,
      created_at: new Date(baseMs + (i + 1) * 1000),
    })),
  ];

  const { fakeDb, captured } = makeFakeDb(rows);
  let sentEvidence: { id: string; source: string; content: string }[] = [];
  const captureGenerate: typeof generateDiagnosis = async (_conn, _inc, evidence) => {
    sentEvidence = evidence;
    return {
      probable_cause: "service issue",
      confidence: "medium",
      evidence_ids: [evidence[0]!.id],
      missing_evidence: [],
      recommended_checks: [],
    };
  };

  const ran = await runOneInvestigation(fakeDb, masterKey, captureGenerate, { workerId: "w-test", retryBackoffMs: 0 });
  expect(ran).toBe(true);
  expect(captured.completed).toBe(true);
  expect(captured.evidenceLimit).toBe(50);
  expect(sentEvidence).toHaveLength(14);
  expect(sentEvidence.map((item) => item.id)).toContain("ev-initial-trigger");
  for (let i = 0; i < plan.length; i++) {
    expect(sentEvidence.map((item) => item.id)).toContain(`ev-probe-${i}`);
  }
});

test("runOneInvestigation prioritizes high-signal tool:-prefixed evidence over older noise when rows exceed MAX_DIAGNOSIS_EVIDENCE_ITEMS", async () => {
  const baseMs = Date.parse("2026-06-01T12:00:00.000Z");
  const rows: EvidenceRow[] = [];
  // Older high-signal tool:docker_logs evidence that would have been dropped by created_at DESC LIMIT 12.
  rows.push({
    id: "ev-older-high-signal",
    source: "tool:docker_logs",
    content: "error: service crashed with OOM killed exit",
    created_at: new Date(baseMs),
  });
  // Many newer low-signal noise rows.
  for (let i = 0; i < MAX_DIAGNOSIS_EVIDENCE_ITEMS + 5; i++) {
    rows.push({
      id: `ev-noise-${i}`,
      source: "manual",
      content: "routine check complete",
      created_at: new Date(baseMs + (i + 1) * 1000),
    });
  }

  const { fakeDb } = makeFakeDb(rows);
  let sentEvidence: { id: string; source: string; content: string }[] = [];
  const captureGenerate: typeof generateDiagnosis = async (_conn, _inc, evidence) => {
    sentEvidence = evidence;
    return {
      probable_cause: "oom",
      confidence: "medium",
      evidence_ids: [evidence[0]!.id],
      missing_evidence: [],
      recommended_checks: [],
    };
  };

  const ran = await runOneInvestigation(fakeDb, masterKey, captureGenerate, { workerId: "w-test", retryBackoffMs: 0 });
  expect(ran).toBe(true);
  expect(sentEvidence).toHaveLength(MAX_DIAGNOSIS_EVIDENCE_ITEMS);
  expect(sentEvidence[0]!.id).toBe("ev-older-high-signal");
});
