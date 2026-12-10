import { expect, test } from "bun:test";
import { join } from "node:path";
import { providerTestDatabaseAvailable, withProviderTestDb } from "./helpers/provider-test-db";
import { MemoryRateLimitStore, PostgresRateLimitStore, sharedRateLimitStore, type RateLimitBucket } from "../apps/hub/src/ratelimit";

/**
 * Shared rate-limit stores (migration 021): the in-memory store keeps unit-testable
 * sliding-window semantics without a DB; the PostgreSQL store lets multiple Hub
 * replicas enforce one shared quota (429 + Retry-After semantics).
 */

const root = new URL("../", import.meta.url).pathname;
const integration = providerTestDatabaseAvailable ? test : test.skip;

async function migrate(databaseUrl: string) {
  const migration = Bun.spawnSync([process.execPath, "--no-env-file", "tools/migrate.ts"], {
    cwd: root, env: { DATABASE_URL: databaseUrl }, timeout: 20_000,
  });
  if (!migration.success) throw new Error(`Migration failed: ${migration.stderr.toString()}`);
}

const bucket: RateLimitBucket = { windowMs: 60_000, max: 3 };

test("MemoryRateLimitStore: sliding window allows max hits then rejects with retryAfter, keys independent", async () => {
  let now = 1_000_000;
  const store = new MemoryRateLimitStore(() => now);
  expect((await store.hit("login:1.2.3.4", bucket)).allowed).toBe(true);
  expect((await store.hit("login:1.2.3.4", bucket)).allowed).toBe(true);
  const third = await store.hit("login:1.2.3.4", bucket);
  expect(third.allowed).toBe(true);
  expect(third.remaining).toBe(0);
  const fourth = await store.hit("login:1.2.3.4", bucket);
  expect(fourth.allowed).toBe(false);
  expect(fourth.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  expect(fourth.retryAfterSeconds).toBeLessThanOrEqual(60);
  expect(fourth.remaining).toBe(0);
  // Other keys (other clients / scopes) are unaffected.
  expect((await store.hit("login:5.6.7.8", bucket)).allowed).toBe(true);
  expect((await store.hit("enroll:1.2.3.4", bucket)).allowed).toBe(true);
  // After the window slides, the key recovers.
  now += 61_000;
  expect((await store.hit("login:1.2.3.4", bucket)).allowed).toBe(true);
});

test("MemoryRateLimitStore: separate bucket configs get separate limiters", async () => {
  const store = new MemoryRateLimitStore();
  const strict = { windowMs: 1_000, max: 1 };
  const loose = { windowMs: 1_000, max: 5 };
  expect((await store.hit("k", strict)).allowed).toBe(true);
  expect((await store.hit("k", strict)).allowed).toBe(false);
  expect((await store.hit("k", loose)).allowed).toBe(true);
});

test("sharedRateLimitStore selects memory when RATE_LIMIT_STORE=memory", async () => {
  process.env.DATABASE_URL ??= "postgres://127.0.0.1:1/unused";
  const { SQL } = await import("bun");
  process.env.RATE_LIMIT_STORE = "memory";
  try {
    const store = sharedRateLimitStore(new SQL(process.env.DATABASE_URL));
    expect(store).toBeInstanceOf(MemoryRateLimitStore);
    // Works without any database behind it.
    expect((await store.hit("k", bucket)).allowed).toBe(true);
  } finally {
    delete process.env.RATE_LIMIT_STORE;
  }
});

integration("PostgresRateLimitStore: two hub replicas share one quota and reject with Retry-After", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    // Two store instances over the same database simulate two Hub replicas.
    const hubA = new PostgresRateLimitStore(db);
    const hubB = new PostgresRateLimitStore(db);
    const key = "login:203.0.113.9";
    expect((await hubA.hit(key, bucket)).allowed).toBe(true);
    expect((await hubA.hit(key, bucket)).allowed).toBe(true);
    // Replica B sees replica A's hits: the quota is shared, not per-process.
    const third = await hubB.hit(key, bucket);
    expect(third.allowed).toBe(true);
    expect(third.remaining).toBe(0);
    const fourth = await hubB.hit(key, bucket);
    expect(fourth.allowed).toBe(false);
    expect(fourth.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(fourth.retryAfterSeconds).toBeLessThanOrEqual(60);
    // A different client key is independent.
    expect((await hubA.hit("login:198.51.100.7", bucket)).allowed).toBe(true);
    // The window rows are visible to both replicas, and the rejected 4th hit did NOT increment hits.
    const rows = await db<{ bucket_key: string; hits: number }[]>`
      SELECT bucket_key, hits FROM rate_limit_windows WHERE bucket_key=${key} ORDER BY window_start`;
    expect(rows.length).toBe(1);
    expect(rows[0].hits).toBe(3);
  });
});

integration("PostgresRateLimitStore: window rolls over and the key recovers; pruneExpired removes old rows", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    // Align the clock to a window boundary so prev/cur windows are deterministic.
    const windowStart = Math.floor(Date.now() / 60_000) * 60_000;
    let now = windowStart + 10_000;
    const store = new PostgresRateLimitStore(db, () => now);
    const key = "admin-write:192.0.2.10";
    for (let i = 0; i < 3; i++) expect((await store.hit(key, bucket)).allowed).toBe(true);
    expect((await store.hit(key, bucket)).allowed).toBe(false);
    // Move into the next window, 45s in: the previous window (3 hits) still weighs
    // 0.25, so effective = 1 + 0.75 = 1.75 <= 3 and the key has recovered.
    now = windowStart + 60_000 + 45_000;
    const after = await store.hit(key, bucket);
    expect(after.allowed).toBe(true);
    expect(after.remaining).toBe(1);
    // Expired rows are pruned in bounded batches.
    await db`INSERT INTO rate_limit_windows (bucket_key, window_start, hits)
      VALUES ('stale:key', NOW() - INTERVAL '3 days', 1)`;
    const pruned = await store.pruneExpired(2 * 86_400_000);
    expect(pruned).toBe(1);
    expect((await db`SELECT COUNT(*)::int AS n FROM rate_limit_windows WHERE bucket_key='stale:key'`)[0].n).toBe(0);
  });
});

integration("PostgresRateLimitStore: sliding estimate weighs the previous window", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    let now = Date.now();
    // Align to a window boundary so prev/cur windows are deterministic.
    const windowStart = Math.floor(now / 60_000) * 60_000;
    now = windowStart + 30_000; // halfway through the window
    const store = new PostgresRateLimitStore(db, () => now);
    const key = "login:203.0.113.77";
    // Fill the previous window completely (simulate hits just before the boundary).
    await db`INSERT INTO rate_limit_windows (bucket_key, window_start, hits)
      VALUES (${key}, ${new Date(windowStart - 60_000).toISOString()}, 3)`;
    // Halfway into the current window the sliding estimate is 3*0.5 = 1.5, so one
    // more hit (cur=1 -> 2.5) is allowed but a third (3.5) crosses max=3.
    expect((await store.hit(key, bucket)).allowed).toBe(true);
    expect((await store.hit(key, bucket)).allowed).toBe(false);
  });
});

integration("PostgresRateLimitStore: rejected 429 flood does not increment hits or block past Retry-After", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    const windowStart = Math.floor(Date.now() / 60_000) * 60_000;
    let now = windowStart + 10_000;
    const store = new PostgresRateLimitStore(db, () => now);
    const key = "login:198.51.100.42";

    for (let i = 0; i < 3; i++) {
      expect((await store.hit(key, bucket)).allowed).toBe(true);
    }
    // Flood 50 rejected requests: none may increment hits.
    for (let i = 0; i < 50; i++) {
      const res = await store.hit(key, bucket);
      expect(res.allowed).toBe(false);
      expect(res.remaining).toBe(0);
      expect(res.retryAfterSeconds).toBe(50);
    }
    const rows = await db<{ hits: number }[]>`
      SELECT hits FROM rate_limit_windows WHERE bucket_key=${key}`;
    expect(rows.length).toBe(1);
    expect(rows[0].hits).toBe(3);

    // Move into the next window, 30s in: prev=3 weighs 0.5 -> 1 + 1.5 = 2.5 <= 3 -> allowed!
    // (Before the fix, prev would have been 53 and blocked legitimate traffic for almost the entire next window.)
    now = windowStart + 60_000 + 30_000;
    const recovered = await store.hit(key, bucket);
    expect(recovered.allowed).toBe(true);
  });
});

integration("PostgresRateLimitStore: concurrent hits enforce bucket max and never increment on 429", async () => {
  await withProviderTestDb(async (db, url) => {
    await migrate(url);
    const windowStart = Math.floor(Date.now() / 60_000) * 60_000;
    const now = windowStart + 5_000;
    const storeA = new PostgresRateLimitStore(db, () => now);
    const storeB = new PostgresRateLimitStore(db, () => now);
    const key = "enroll:203.0.113.88";

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? storeA : storeB).hit(key, bucket)),
    );
    const allowed = results.filter((r) => r.allowed).length;
    const rejected = results.filter((r) => !r.allowed).length;
    expect(allowed).toBe(3);
    expect(rejected).toBe(17);

    const rows = await db<{ hits: number }[]>`
      SELECT hits FROM rate_limit_windows WHERE bucket_key=${key}`;
    expect(rows.length).toBe(1);
    expect(rows[0].hits).toBe(3);
  });
});
