import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { ASSISTANT_MAX_JSON_BYTES, parseJsonBody } from "../apps/hub/src/http";
import { assistantRoutes } from "../apps/hub/src/skills";
import type { AiPersonaSettings, AiSkill, AiSkillSummary } from "../packages/contracts/src/index";
import { authTestDatabaseAvailable, withAuthTestDb } from "./helpers/auth-test-db";
import { csrfFromLogin, withCsrf } from "./helpers/csrf";

/**
 * Phase 1 AI Assistant integration tests: migration 023 (persona + skills + chat
 * tables), the `/api/assistant/persona` and `/api/skills` Hub routes, audit events,
 * FTS ranking and the auth/CSRF/Origin negative paths. Requires
 * AUTH_TEST_DATABASE_URL pointing at a loopback `opspilot_auth_test*` database.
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

const HUB_ORIGIN = "http://localhost:3100";
const HUB_PASSWORD = "opspilot-skills-integration-only-password";

type Hub = {
  request(path: string, method?: string, data?: unknown, opts?: { origin?: boolean; csrf?: boolean }): Promise<Response>;
  /** Request without any session cookie (unauthenticated negative path). */
  anonymous(path: string, method?: string, data?: unknown): Promise<Response>;
  stop(): Promise<string>;
};

async function startHub(databaseUrl: string): Promise<Hub> {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port!;
  reservation.stop(true);
  const child = Bun.spawn([process.execPath, "--no-env-file", "apps/hub/src/index.ts"], {
    cwd: root,
    env: {
      NODE_ENV: "development",
      DATABASE_URL: databaseUrl,
      ADMIN_PASSWORD: HUB_PASSWORD,
      SESSION_SECRET: "opspilot-disposable-skills-integration-session-secret",
      COOKIE_SECURE: "false",
      ALLOWED_ORIGIN: HUB_ORIGIN,
      AI_PROVIDER_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      PORT: String(port),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let cookie = "";
  let csrf = "";
  async function request(
    path: string,
    method = "GET",
    data?: unknown,
    opts: { origin?: boolean; csrf?: boolean; raw?: string; contentType?: string | null } = {},
  ): Promise<Response> {
    const headers = new Headers();
    if (cookie) headers.set("cookie", cookie);
    if (method !== "GET") {
      if (opts.origin !== false) headers.set("origin", HUB_ORIGIN);
      withCsrf(headers, method, opts.csrf === false ? "" : csrf);
      if (opts.contentType !== null) headers.set("content-type", opts.contentType ?? "application/json");
    }
    const body = opts.raw !== undefined ? opts.raw : data === undefined ? undefined : JSON.stringify(data);
    return fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(5_000),
    });
  }
  async function anonymous(path: string, method = "GET", data?: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(5_000),
    });
  }
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Hub exited before startup");
    try {
      if ((await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(500) })).ok) break;
    } catch { /* not ready yet */ }
    await Bun.sleep(50);
  }
  const login = await request("/api/auth/login", "POST", { password: HUB_PASSWORD }, { origin: false });
  expect(login.status).toBe(200);
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  csrf = csrfFromLogin(login);
  return {
    request,
    anonymous,
    stop: async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      try { await Promise.race([child.exited, Bun.sleep(2_000)]); } catch { child.kill("SIGKILL"); }
      const out = await new Response(child.stdout).text();
      const err = await new Response(child.stderr).text();
      return `${out}\n${err}`;
    },
  };
}

type SkillRow = {
  id: string;
  slug: string;
  source: string;
  enabled: boolean;
  revision: number;
  search_tsv: unknown;
};

integration("migration 023 seeds the persona singleton and builtin skills (026 adds security-triage)", async () => {
  await withAuthTestDb(async (db, url) => {
    await migrate(url);

    const persona = await db<{ id: number; display_name: string; max_tool_steps: number; revision: number; persona_prompt: string }[]>`
      SELECT id,display_name,max_tool_steps,revision,persona_prompt FROM ai_persona_settings`;
    expect(persona).toHaveLength(1);
    expect(persona[0]!.id).toBe(1);
    expect(persona[0]!.display_name).toBe("OpsPilot Assistant");
    expect(persona[0]!.max_tool_steps).toBe(4);
    expect(persona[0]!.revision).toBe(1);
    expect(persona[0]!.persona_prompt.length).toBeGreaterThan(50);

    const skills = await db<SkillRow[]>`SELECT id,slug,source,enabled,revision,search_tsv FROM ai_skills ORDER BY slug`;
    expect(skills.map((s) => s.slug)).toEqual([
      "generate-rca",
      "review-config-drift",
      "security-triage",
      "triage-high-disk",
      "triage-oom",
      "triage-service-down",
    ]);
    for (const skill of skills) {
      expect(skill.source).toBe("builtin");
      expect(skill.enabled).toBe(true);
      expect(skill.revision).toBe(1);
      expect(skill.search_tsv).not.toBeNull();
    }

    // Chat foundation tables exist and reference the right parents.
    const [thread] = await db<{ id: string }[]>`
      INSERT INTO ai_chat_threads(title,created_by) VALUES('seed check','integration') RETURNING id`;
    const [message] = await db<{ id: string; thread_id: string }[]>`
      INSERT INTO ai_chat_messages(thread_id,role,content) VALUES(${thread.id},'user','hi') RETURNING id,thread_id`;
    expect(message.thread_id).toBe(thread.id);
    await db`DELETE FROM ai_chat_threads WHERE id=${thread.id}`; // cascades the message
    expect(await db`SELECT id FROM ai_chat_messages WHERE id=${message.id}`).toHaveLength(0);

    // Re-running the migration file is idempotent (seeds use ON CONFLICT DO NOTHING).
    await migrate(url);
    expect(await db`SELECT COUNT(*)::integer AS count FROM ai_skills`).toEqual([{ count: 6 }]);
    expect(await db`SELECT COUNT(*)::integer AS count FROM ai_persona_settings`).toEqual([{ count: 1 }]);
  });
}, 60_000);

integration("Hub API: persona, skills CRUD, FTS ranking, audits and auth/CSRF/Origin negatives", async () => {
  await withAuthTestDb(async (db, url) => {
    await migrate(url);
    const hub = await startHub(url);
    try {
      // --- auth negatives: no session -> 401 on every assistant route.
      expect((await hub.anonymous("/api/skills")).status).toBe(401);
      expect((await hub.anonymous("/api/assistant/persona")).status).toBe(401);
      expect((await hub.anonymous("/api/skills", "POST", { slug: "x", title: "t", description: "d", contentMd: "c" })).status).toBe(401);

      // --- CSRF negative: valid session + origin, but no CSRF header -> 403 csrf_required.
      const noCsrf = await hub.request("/api/skills", "POST", { slug: "x-skill", title: "t", description: "d", contentMd: "c" }, { csrf: false });
      expect(noCsrf.status).toBe(403);
      expect((await noCsrf.json() as { code: string }).code).toBe("csrf_required");

      // --- Origin negative: valid session + CSRF, wrong origin -> 403 forbidden_origin.
      const badOrigin = await hub.request("/api/skills", "POST", { slug: "x-skill", title: "t", description: "d", contentMd: "c" }, { origin: false });
      expect(badOrigin.status).toBe(403);
      expect((await badOrigin.json() as { code: string }).code).toBe("forbidden_origin");

      // --- persona: default read, invalid update 400, valid update bumps revision + audits.
      const initial = await hub.request("/api/assistant/persona");
      expect(initial.status).toBe(200);
      const initialBody = await initial.json() as { persona: AiPersonaSettings };
      expect(initialBody.persona.displayName).toBe("OpsPilot Assistant");
      expect(initialBody.persona.maxToolSteps).toBe(4);
      expect(initialBody.persona.revision).toBe(1);

      for (const bad of [{}, { maxToolSteps: 0 }, { maxToolSteps: 7 }, { maxToolSteps: 2.5 }, { displayName: "" }, { personaPrompt: "p".repeat(4001) }, { fleetContextMd: "x".repeat(16001) }, { nope: true }]) {
        const res = await hub.request("/api/assistant/persona", "PUT", bad);
        expect(res.status).toBe(400);
        expect((await res.json() as { code: string }).code).toBe("invalid_request");
      }

      const updated = await hub.request("/api/assistant/persona", "PUT", {
        displayName: "Fleet Copilot",
        maxToolSteps: 6,
        fleetContextMd: "# Fleet\n3 hosts, 1 endpoint monitor.",
      });
      expect(updated.status).toBe(200);
      const updatedBody = await updated.json() as { persona: AiPersonaSettings };
      expect(updatedBody.persona.displayName).toBe("Fleet Copilot");
      expect(updatedBody.persona.maxToolSteps).toBe(6);
      expect(updatedBody.persona.revision).toBe(2);
      expect(updatedBody.persona.fleetContextMd).toContain("3 hosts");

      const personaAudits = await db<{ action: string; data: { changedFields: string[]; revision: number } }[]>`
        SELECT action,data FROM audit_events WHERE action='assistant.persona_updated' ORDER BY id`;
      expect(personaAudits).toHaveLength(1);
      expect(personaAudits[0]!.data.revision).toBe(2);
      expect(personaAudits[0]!.data.changedFields.sort()).toEqual(["displayName", "fleetContextMd", "maxToolSteps"]);
      // Audit rows never carry the prompt text itself.
      expect(JSON.stringify(personaAudits[0]!.data)).not.toContain("Fleet Copilot");

      // --- skills list: six builtins (023 seeds five, 026 adds security-triage), enabled filter, slug and id lookup, 404.
      const list = await hub.request("/api/skills");
      expect(list.status).toBe(200);
      const listBody = await list.json() as { skills: AiSkillSummary[] };
      expect(listBody.skills).toHaveLength(6);
      expect(listBody.skills.every((s) => s.source === "builtin")).toBe(true);
      expect(listBody.skills.every((s) => !("contentMd" in s))).toBe(true);

      const disabled = await hub.request("/api/skills?enabled=false");
      expect((await disabled.json() as { skills: unknown[] }).skills).toHaveLength(0);
      const badEnabled = await hub.request("/api/skills?enabled=maybe");
      expect(badEnabled.status).toBe(400);

      const bySlug = await hub.request("/api/skills/triage-oom");
      expect(bySlug.status).toBe(200);
      const bySlugBody = await bySlug.json() as { skill: AiSkill };
      expect(bySlugBody.skill.slug).toBe("triage-oom");
      expect(bySlugBody.skill.contentMd.length).toBeGreaterThan(100);
      expect(bySlugBody.skill.allowedTools.length).toBeGreaterThan(0);
      const byId = await hub.request(`/api/skills/${bySlugBody.skill.id}`);
      expect(byId.status).toBe(200);
      expect(((await byId.json() as { skill: AiSkill }).skill.id)).toBe(bySlugBody.skill.id);
      const missing = await hub.request("/api/skills/does-not-exist");
      expect(missing.status).toBe(404);
      expect((await missing.json() as { code: string }).code).toBe("skill_not_found");

      // --- FTS search ranked by ts_rank_cd: a dense two-term match in a short doc
      // outranks the same terms scattered in a long body (cover density).
      const searchOom = await hub.request("/api/skills?q=oom");
      const oomBody = await searchOom.json() as { skills: AiSkillSummary[] };
      expect(oomBody.skills[0]!.slug).toBe("triage-oom");

      const createdA = await hub.request("/api/skills", "POST", {
        slug: "alpha-beta-dense",
        title: "Alpha beta checklist",
        description: "Short description.",
        contentMd: "Short body.",
      });
      expect(createdA.status).toBe(201);
      const createdB = await hub.request("/api/skills", "POST", {
        slug: "alpha-beta-sparse",
        title: "Alpha",
        description: "Ordinary description.",
        contentMd: `beta ${"filler ".repeat(400)} alpha`,
      });
      expect(createdB.status).toBe(201);
      const search = await hub.request("/api/skills?q=alpha%20beta");
      const searchBody = await search.json() as { skills: AiSkillSummary[] };
      expect(searchBody.skills.map((s) => s.slug)).toEqual(["alpha-beta-dense", "alpha-beta-sparse"]);
      const ranks = await db<{ slug: string; rank: number }[]>`
        SELECT slug, ts_rank_cd(search_tsv, plainto_tsquery('simple','alpha beta')) AS rank
        FROM ai_skills WHERE slug IN ('alpha-beta-dense','alpha-beta-sparse') ORDER BY rank DESC`;
      expect(ranks[0]!.slug).toBe("alpha-beta-dense");
      expect(ranks[0]!.rank).toBeGreaterThan(ranks[1]!.rank);

      // --- custom skill CRUD.
      const created = await hub.request("/api/skills", "POST", {
        slug: "log-rotation-review",
        title: "Log rotation review",
        description: "Review log rotation config for a host.",
        triggers: ["log rotation", "logs"],
        contentMd: "# Steps\n1. get_recent_drift",
        allowedTools: ["get_recent_drift", "list_hosts"],
      });
      expect(created.status).toBe(201);
      const createdBody = await created.json() as { skill: AiSkill };
      expect(createdBody.skill.source).toBe("custom");
      expect(createdBody.skill.revision).toBe(1);
      expect(createdBody.skill.allowedTools).toEqual(["get_recent_drift", "list_hosts"]);

      // Duplicate slug -> 409 skill_slug_exists.
      const dup = await hub.request("/api/skills", "POST", {
        slug: "log-rotation-review",
        title: "Dup",
        description: "dup",
        contentMd: "x",
      });
      expect(dup.status).toBe(409);
      expect((await dup.json() as { code: string }).code).toBe("skill_slug_exists");

      // Non-allowlisted tool -> 400 invalid_request.
      const badTool = await hub.request("/api/skills", "POST", {
        slug: "evil-skill",
        title: "Evil",
        description: "tries to run a shell",
        contentMd: "x",
        allowedTools: ["execute_shell"],
      });
      expect(badTool.status).toBe(400);
      expect((await badTool.json() as { code: string }).code).toBe("invalid_request");
      const badSlug = await hub.request("/api/skills", "POST", {
        slug: "Bad Slug!",
        title: "t",
        description: "d",
        contentMd: "x",
      });
      expect(badSlug.status).toBe(400);

      // PATCH custom skill: fields update + revision bump + audit.
      const patched = await hub.request(`/api/skills/${createdBody.skill.id}`, "PATCH", {
        title: "Log rotation review v2",
        enabled: false,
      });
      expect(patched.status).toBe(200);
      const patchedBody = await patched.json() as { skill: AiSkill };
      expect(patchedBody.skill.title).toBe("Log rotation review v2");
      expect(patchedBody.skill.enabled).toBe(false);
      expect(patchedBody.skill.revision).toBe(2);
      const disabledList = await hub.request("/api/skills?enabled=true");
      expect((await disabledList.json() as { skills: AiSkillSummary[] }).skills.map((s) => s.slug)).not.toContain("log-rotation-review");

      // PATCH builtin slug -> 403 builtin_skill_protected; PATCH with bad payload -> 400.
      const protectPatch = await hub.request("/api/skills/triage-oom", "PATCH", { slug: "renamed-oom" });
      expect(protectPatch.status).toBe(403);
      expect((await protectPatch.json() as { code: string }).code).toBe("builtin_skill_protected");
      const badPatch = await hub.request(`/api/skills/${createdBody.skill.id}`, "PATCH", { allowedTools: ["sudo"] });
      expect(badPatch.status).toBe(400);
      const emptyPatch = await hub.request(`/api/skills/${createdBody.skill.id}`, "PATCH", {});
      expect(emptyPatch.status).toBe(400);

      // DELETE builtin -> 403 builtin_skill_protected; DELETE custom -> 200 + audit.
      const protectDelete = await hub.request("/api/skills/triage-oom", "DELETE");
      expect(protectDelete.status).toBe(403);
      expect((await protectDelete.json() as { code: string }).code).toBe("builtin_skill_protected");

      const deleted = await hub.request(`/api/skills/${createdBody.skill.id}`, "DELETE");
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ ok: true });
      const gone = await hub.request(`/api/skills/${createdBody.skill.id}`);
      expect(gone.status).toBe(404);

      // Audit trail: one event per mutation, non-secret payloads only.
      const actions = (await db<{ action: string; data: object }[]>`
        SELECT action,data FROM audit_events WHERE action LIKE 'assistant.%' ORDER BY id`).map((r) => r.action);
      expect(actions).toEqual([
        "assistant.persona_updated",
        "assistant.skill_created", // alpha-beta-dense
        "assistant.skill_created", // alpha-beta-sparse
        "assistant.skill_created", // log-rotation-review
        "assistant.skill_updated",
        "assistant.skill_deleted",
      ]);
      for (const row of await db<{ action: string; data: object }[]>`SELECT action,data FROM audit_events WHERE action LIKE 'assistant.%'`) {
        expect(JSON.stringify(row.data)).not.toContain("contentMd");
      }
    } finally {
      await hub.stop();
    }
  });
}, 90_000);

integration("Hub API: slug-conflict PATCH returns 409 and malformed percent-encoding returns 400", async () => {
  await withAuthTestDb(async (db, url) => {
    await migrate(url);
    const hub = await startHub(url);
    try {
      const a = await hub.request("/api/skills", "POST", {
        slug: "skill-alpha", title: "Alpha", description: "first", contentMd: "c",
      });
      expect(a.status).toBe(201);
      const b = await hub.request("/api/skills", "POST", {
        slug: "skill-beta", title: "Beta", description: "second", contentMd: "c",
      });
      expect(b.status).toBe(201);
      const bBody = await b.json() as { skill: AiSkill };

      // Renaming skill-beta onto the taken slug skill-alpha -> 409 skill_slug_exists (not a 500).
      const conflict = await hub.request(`/api/skills/${bBody.skill.id}`, "PATCH", { slug: "skill-alpha" });
      expect(conflict.status).toBe(409);
      expect((await conflict.json() as { code: string }).code).toBe("skill_slug_exists");
      // Same via the slug path.
      const conflictBySlug = await hub.request("/api/skills/skill-beta", "PATCH", { slug: "skill-alpha" });
      expect(conflictBySlug.status).toBe(409);
      expect((await conflictBySlug.json() as { code: string }).code).toBe("skill_slug_exists");

      // The failed rename changed nothing: slug and revision are untouched, no audit row.
      const after = await hub.request(`/api/skills/${bBody.skill.id}`);
      const afterBody = await after.json() as { skill: AiSkill };
      expect(afterBody.skill.slug).toBe("skill-beta");
      expect(afterBody.skill.revision).toBe(1);
      expect(await db`SELECT action FROM audit_events WHERE action='assistant.skill_updated'`).toHaveLength(0);

      // A legitimate rename to a free slug still works and bumps the revision.
      const renamed = await hub.request(`/api/skills/${bBody.skill.id}`, "PATCH", { slug: "skill-beta-2" });
      expect(renamed.status).toBe(200);
      const renamedBody = await renamed.json() as { skill: AiSkill };
      expect(renamedBody.skill.slug).toBe("skill-beta-2");
      expect(renamedBody.skill.revision).toBe(2);

      // Malformed percent-encoding in the path -> 400 invalid_request (not a URIError 500).
      const bad = await hub.request("/api/skills/%ZZ");
      expect(bad.status).toBe(400);
      expect((await bad.json() as { code: string }).code).toBe("invalid_request");
      const badDelete = await hub.request("/api/skills/%ZZ", "DELETE");
      expect(badDelete.status).toBe(400);
      expect((await badDelete.json() as { code: string }).code).toBe("invalid_request");

      // >16 KiB persona and skill payloads (up to contract char limits) succeed through the Hub.
      const largePersona = await hub.request("/api/assistant/persona", "PUT", {
        displayName: "OpsPilot Max",
        personaPrompt: "p".repeat(4000),
        fleetContextMd: "f".repeat(16000),
      });
      expect(largePersona.status).toBe(200);
      const largeSkillTriggers = Array.from({ length: 20 }, (_, i) => `trigger-${String(i).padStart(2, "0")}-${"t".repeat(48)}`);
      const largeSkill = await hub.request("/api/skills", "POST", {
        slug: "large-skill-payload",
        title: "Large skill payload",
        description: "d".repeat(300),
        triggers: largeSkillTriggers,
        contentMd: "m".repeat(16000),
      });
      expect(largeSkill.status).toBe(201);
      const patchedLargeSkill = await hub.request("/api/skills/large-skill-payload", "PATCH", {
        contentMd: "n".repeat(16000),
      });
      expect(patchedLargeSkill.status).toBe(200);

      // Oversized (>48 KiB), malformed JSON, non-object JSON, and non-JSON content-type all return invalid_request.
      const tooBig = await hub.request("/api/assistant/persona", "PUT", undefined, {
        raw: JSON.stringify({ fleetContextMd: "x".repeat(ASSISTANT_MAX_JSON_BYTES + 100) }),
      });
      expect(tooBig.status).toBe(413);
      expect((await tooBig.json() as { code: string }).code).toBe("invalid_request");

      const badJson = await hub.request("/api/skills", "POST", undefined, { raw: "{" });
      expect(badJson.status).toBe(400);
      expect((await badJson.json() as { code: string }).code).toBe("invalid_request");

      const nonObject = await hub.request("/api/skills", "POST", undefined, { raw: "[]" });
      expect(nonObject.status).toBe(400);
      expect((await nonObject.json() as { code: string }).code).toBe("invalid_request");

      const wrongType = await hub.request("/api/assistant/persona", "PUT", { displayName: "x" }, { contentType: "text/plain" });
      expect(wrongType.status).toBe(415);
      expect((await wrongType.json() as { code: string }).code).toBe("invalid_request");
    } finally {
      await hub.stop();
    }
  });
}, 60_000);

test("parseJsonBody and assistantRoutes enforce per-route body limits and return invalid_request responses", async () => {
  const over16k = JSON.stringify({ content: "a".repeat(17 * 1024) });
  const over48k = JSON.stringify({ fleetContextMd: "a".repeat(ASSISTANT_MAX_JSON_BYTES + 100) });

  // Default 16 KiB limit rejects >16 KiB with 413 invalid_request.
  const defaultTooBig = await parseJsonBody(new Request("http://hub.test/api/chat/threads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: over16k,
  }));
  expect(defaultTooBig).toBeInstanceOf(Response);
  expect((defaultTooBig as Response).status).toBe(413);
  expect((await (defaultTooBig as Response).json() as { code: string }).code).toBe("invalid_request");

  // Assistant 48 KiB limit accepts >16 KiB and rejects >48 KiB.
  const accepted = await parseJsonBody(new Request("http://hub.test/api/assistant/persona", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: over16k,
  }), ASSISTANT_MAX_JSON_BYTES);
  expect(accepted).not.toBeInstanceOf(Response);

  const noopDb = {} as SQL;
  for (const [path, method, raw, contentType, expectedStatus] of [
    ["/api/assistant/persona", "PUT", "{}", "text/plain", 415],
    ["/api/assistant/persona", "PUT", "{", "application/json", 400],
    ["/api/assistant/persona", "PUT", "[]", "application/json", 400],
    ["/api/assistant/persona", "PUT", over48k, "application/json", 413],
    ["/api/skills", "POST", "{", "application/json", 400],
    ["/api/skills", "POST", over48k, "application/json", 413],
  ] as const) {
    const res = await assistantRoutes(new Request(`http://hub.test${path}`, {
      method,
      headers: { origin: HUB_ORIGIN, "content-type": contentType },
      body: raw,
    }), path, method, noopDb);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(expectedStatus);
    expect((await res!.json() as { code: string }).code).toBe("invalid_request");
  }
});
