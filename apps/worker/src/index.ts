import { SQL } from "bun";
import { readProviderMasterKey } from "@opspilot/ai/credentials";
import { runDueEndpointChecks } from "./endpoint-scheduler";
import { runMetricRetention, runOperationalRetention, runOneInvestigation, runOneProviderTest, type WorkerReliabilityOptions } from "./jobs";
import { indexPendingMemoryEmbeddings } from "./memory-embeddings";
import { runNotificationDispatch } from "./notification-dispatcher";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL missing");
}

const db = new SQL({
  url: process.env.DATABASE_URL,
  max: 4,
  idleTimeout: 30,
});

const interval = Math.max(
  1000,
  Number(process.env.INVESTIGATION_POLL_MS || 3000),
);

const masterKey = readProviderMasterKey(process.env);

// Stable per-process identity plus bounded lease/retry knobs; invalid values fall back to defaults.
const envNumber = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
};
const reliability: WorkerReliabilityOptions = {
  workerId: process.env.WORKER_ID || undefined,
  leaseMs: envNumber("WORKER_LEASE_MS"),
  retryBackoffMs: envNumber("WORKER_RETRY_BACKOFF_MS"),
};

console.log("OpsPilot worker started");
if (!masterKey) {
  console.error("AI provider encryption is unavailable; AI jobs are paused. Configure AI_PROVIDER_ENCRYPTION_KEY.");
}

// Graceful shutdown: on SIGINT/SIGTERM finish the current ticks cleanly, close the DB
// pool and exit 0 instead of being killed mid-write.
let shuttingDown = false;
const waiters = new Set<() => void>();
const sleepUntilNextTick = () => {
  let resolveWait: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => {
    resolveWait = resolve;
    waiters.add(resolve);
  });
  return Promise.race([Bun.sleep(interval), waiting]).finally(() => {
    if (resolveWait) waiters.delete(resolveWait);
  });
};
const requestShutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Worker received ${signal}; finishing current tick and shutting down`);
  for (const resolve of waiters) resolve();
  waiters.clear();
};
process.on("SIGINT", () => requestShutdown("SIGINT"));
process.on("SIGTERM", () => requestShutdown("SIGTERM"));

// Investigations, provider tests, and embeddings stay in one series so two writers
// do not update the same row. Endpoint probes and retention run on their own ticks
// so they do not sit behind a provider call. SKIP LOCKED still separates workers.
const tick = async (label: string, work: () => Promise<unknown>) => {
  while (!shuttingDown) {
    try {
      await work();
    } catch {
      console.error(label);
    }
    if (shuttingDown) break;
    await sleepUntilNextTick();
  }
};
await Promise.all([
  tick("Worker poll failed", async () => {
    await runOneInvestigation(db, masterKey, undefined, reliability);
    await runOneProviderTest(db, masterKey);
    // Opt-in embedding indexer: no-op unless OPSPILOT_MEMORY_EMBEDDINGS_ENABLED=true,
    // a master key exists and an embedding-capable provider is configured.
    await indexPendingMemoryEmbeddings(db, masterKey);
  }),
  tick("Endpoint probe tick failed", () => runDueEndpointChecks(db)),
  tick("Notification dispatch tick failed", () => runNotificationDispatch(db, masterKey, reliability)),
  tick("Retention tick failed", async () => {
    await runMetricRetention(db);
    await runOperationalRetention(db);
  }),
]);
await db.close();
console.log("Worker stopped cleanly");
process.exit(0);
