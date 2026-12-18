import type { SQL } from "bun";
import {
  parseCreateAiSkillRequest,
  parseUpdateAiPersonaRequest,
  parseUpdateAiSkillRequest,
  type AiPersonaSettings,
  type AiSkill,
  type AiSkillSummary,
  type CreateAiSkillRequest,
  type UpdateAiPersonaRequest,
  type UpdateAiSkillRequest,
} from "@opspilot/contracts";
import { ASSISTANT_MAX_JSON_BYTES, aiOrigin, apiError, j, parseJsonBody, urlUUID } from "./http";

/**
 * Phase 1 AI Assistant foundation: persona settings and the skill registry.
 *
 * Like privacy.ts, every function takes an explicit SQL executor (no module-level DB
 * import) so the module stays unit-testable. All mutations write non-secret
 * `audit_events` rows (`assistant.persona_updated`, `assistant.skill_created`,
 * `assistant.skill_updated`, `assistant.skill_deleted`) inside the same transaction.
 * Builtin skills are protected: their `slug`/`source` cannot be changed and they
 * cannot be deleted.
 */

async function auditEvent(executor: SQL, action: string, targetId: string | null, data: object): Promise<void> {
  await executor`INSERT INTO audit_events(action,target_id,data) VALUES(${action},${targetId},${data}::jsonb)`;
}

// ---------------------------------------------------------------------------
// Persona
// ---------------------------------------------------------------------------

type PersonaRow = {
  id: number;
  display_name: string;
  persona_prompt: string;
  fleet_context_md: string;
  max_tool_steps: number;
  revision: number;
  updated_by: string;
  updated_at: Date | string;
};

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function rowToPersona(row: PersonaRow): AiPersonaSettings {
  return {
    displayName: row.display_name,
    personaPrompt: row.persona_prompt,
    fleetContextMd: row.fleet_context_md,
    maxToolSteps: row.max_tool_steps,
    revision: row.revision,
    updatedBy: row.updated_by,
    updatedAt: toIso(row.updated_at),
  };
}

/** Reads the singleton persona row (migration 023 seeds id=1). */
export async function getPersona(executor: SQL): Promise<AiPersonaSettings> {
  const rows = await executor<PersonaRow[]>`
    SELECT id,display_name,persona_prompt,fleet_context_md,max_tool_steps,revision,updated_by,updated_at
    FROM ai_persona_settings WHERE id=1`;
  if (!rows[0]) throw new Error("ai_persona_settings singleton row is missing (migration 023 not applied?)");
  return rowToPersona(rows[0]);
}

/**
 * Applies a validated persona update atomically with its audit event. Every update
 * increments `revision` and stamps `updated_by`/`updated_at`. The audit row carries
 * only non-secret metadata (changed field names and the new revision), never the
 * prompt text.
 */
export async function updatePersona(
  executor: SQL,
  update: UpdateAiPersonaRequest,
  actor = "admin",
): Promise<AiPersonaSettings> {
  return await executor.begin(async (tx) => {
    const [current] = await tx<PersonaRow[]>`SELECT * FROM ai_persona_settings WHERE id=1 FOR UPDATE`;
    if (!current) throw new Error("ai_persona_settings singleton row is missing (migration 023 not applied?)");
    const displayName = update.displayName ?? current.display_name;
    const personaPrompt = update.personaPrompt ?? current.persona_prompt;
    const fleetContextMd = update.fleetContextMd ?? current.fleet_context_md;
    const maxToolSteps = update.maxToolSteps ?? current.max_tool_steps;
    const changedFields = [
      ...(update.displayName !== undefined ? ["displayName"] : []),
      ...(update.personaPrompt !== undefined ? ["personaPrompt"] : []),
      ...(update.fleetContextMd !== undefined ? ["fleetContextMd"] : []),
      ...(update.maxToolSteps !== undefined ? ["maxToolSteps"] : []),
    ];
    const [row] = await tx<PersonaRow[]>`
      UPDATE ai_persona_settings SET
        display_name=${displayName},
        persona_prompt=${personaPrompt},
        fleet_context_md=${fleetContextMd},
        max_tool_steps=${maxToolSteps},
        revision=revision+1,
        updated_by=${actor},
        updated_at=NOW()
      WHERE id=1 RETURNING *`;
    await auditEvent(tx, "assistant.persona_updated", null, {
      changedFields,
      revision: row.revision,
      maxToolSteps: row.max_tool_steps,
      updatedBy: actor,
    });
    return rowToPersona(row);
  });
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

type SkillRow = {
  id: string;
  slug: string;
  title: string;
  description: string;
  triggers: string[];
  content_md: string;
  allowed_tools: string[];
  source: "builtin" | "custom";
  enabled: boolean;
  revision: number;
  updated_by: string;
  created_at: Date | string;
  updated_at: Date | string;
};

export function rowToSkill(row: SkillRow): AiSkill {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    triggers: row.triggers ?? [],
    contentMd: row.content_md,
    allowedTools: row.allowed_tools ?? [],
    source: row.source,
    enabled: row.enabled,
    revision: row.revision,
    updatedBy: row.updated_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function rowToSkillSummary(row: SkillRow): AiSkillSummary {
  const { contentMd: _contentMd, ...summary } = rowToSkill(row);
  return summary;
}

export type ListSkillsFilter = { q?: string; enabled?: boolean };

/**
 * Lists skills, newest first within each source group (builtin first). When `q` is
 * given, results are full-text matched over the generated `search_tsv` and ranked by
 * `ts_rank_cd` (cover density), then by recency. `enabled` filters on the flag.
 */
export async function listSkills(executor: SQL, filter: ListSkillsFilter = {}): Promise<AiSkillSummary[]> {
  const q = filter.q?.trim().slice(0, 100) ?? "";
  let rows: SkillRow[];
  if (q && filter.enabled !== undefined) {
    rows = await executor<SkillRow[]>`
      SELECT id,slug,title,description,triggers,allowed_tools,source,enabled,revision,updated_by,created_at,updated_at
      FROM ai_skills
      WHERE search_tsv @@ plainto_tsquery('simple', ${q}) AND enabled=${filter.enabled}
      ORDER BY ts_rank_cd(search_tsv, plainto_tsquery('simple', ${q})) DESC, updated_at DESC, id ASC
      LIMIT 100`;
  } else if (q) {
    rows = await executor<SkillRow[]>`
      SELECT id,slug,title,description,triggers,allowed_tools,source,enabled,revision,updated_by,created_at,updated_at
      FROM ai_skills
      WHERE search_tsv @@ plainto_tsquery('simple', ${q})
      ORDER BY ts_rank_cd(search_tsv, plainto_tsquery('simple', ${q})) DESC, updated_at DESC, id ASC
      LIMIT 100`;
  } else if (filter.enabled !== undefined) {
    rows = await executor<SkillRow[]>`
      SELECT id,slug,title,description,triggers,allowed_tools,source,enabled,revision,updated_by,created_at,updated_at
      FROM ai_skills WHERE enabled=${filter.enabled}
      ORDER BY (source='builtin') DESC, updated_at DESC, id ASC
      LIMIT 100`;
  } else {
    rows = await executor<SkillRow[]>`
      SELECT id,slug,title,description,triggers,allowed_tools,source,enabled,revision,updated_by,created_at,updated_at
      FROM ai_skills
      ORDER BY (source='builtin') DESC, updated_at DESC, id ASC
      LIMIT 100`;
  }
  return rows.map(rowToSkillSummary);
}

/** Looks up one skill by UUID id or by slug. */
export async function getSkill(executor: SQL, idOrSlug: string): Promise<AiSkill | null> {
  if (urlUUID(idOrSlug)) {
    const rows = await executor<SkillRow[]>`
      SELECT id,slug,title,description,triggers,content_md,allowed_tools,source,enabled,revision,updated_by,created_at,updated_at
      FROM ai_skills WHERE id=${idOrSlug.toLowerCase()} OR slug=${idOrSlug} LIMIT 1`;
    return rows[0] ? rowToSkill(rows[0]) : null;
  }
  const rows = await executor<SkillRow[]>`
    SELECT id,slug,title,description,triggers,content_md,allowed_tools,source,enabled,revision,updated_by,created_at,updated_at
    FROM ai_skills WHERE slug=${idOrSlug} LIMIT 1`;
  return rows[0] ? rowToSkill(rows[0]) : null;
}

export type CreateSkillResult = { ok: true; skill: AiSkill } | { ok: false; conflict: true };

/** True for a Postgres unique-violation (23505) raised by the ai_skills slug index. */
function isSlugUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

/**
 * Serializes a string array into a quoted PostgreSQL `text[]` literal so Bun's SQL
 * driver never binds an empty JS array as `""` (which Postgres rejects with 22P02).
 */
function pgTextArrayLiteral(values: readonly string[]): string {
  return `{${values.map((v) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

/** Creates a custom skill (`source='custom'`); duplicate slug yields `{ ok:false, conflict:true }`. */
export async function createSkill(
  executor: SQL,
  req: CreateAiSkillRequest,
  actor = "admin",
): Promise<CreateSkillResult> {
  try {
    return await executor.begin(async (tx) => {
      const [existing] = await tx<{ id: string }[]>`SELECT id FROM ai_skills WHERE slug=${req.slug} LIMIT 1`;
      if (existing) return { ok: false, conflict: true } as const;
      const [row] = await tx<SkillRow[]>`
        INSERT INTO ai_skills(slug,title,description,triggers,content_md,allowed_tools,source,enabled,updated_by)
        VALUES(${req.slug},${req.title},${req.description},${pgTextArrayLiteral(req.triggers)}::text[],${req.contentMd},${pgTextArrayLiteral(req.allowedTools)}::text[],'custom',${req.enabled},${actor})
        RETURNING id,slug,title,description,triggers,content_md,allowed_tools,source,enabled,revision,updated_by,created_at,updated_at`;
      await auditEvent(tx, "assistant.skill_created", row.id, {
        slug: row.slug,
        source: row.source,
        revision: row.revision,
        allowedTools: row.allowed_tools,
        triggerCount: (row.triggers ?? []).length,
        updatedBy: actor,
      });
      return { ok: true, skill: rowToSkill(row) } as const;
    });
  } catch (error) {
    // Concurrent insert raced us onto the same slug: report a clean conflict, not a 500.
    if (isSlugUniqueViolation(error)) return { ok: false, conflict: true };
    throw error;
  }
}

export type UpdateSkillResult =
  | { ok: true; skill: AiSkill }
  | { ok: false; notFound: true }
  | { ok: false; protected: true }
  | { ok: false; conflict: true };

/**
 * Updates a skill and increments `revision`. Builtin skills reject `slug` changes
 * with `{ ok:false, protected:true }` (their `source` is not a request field and
 * can never be changed through this API). Renaming a custom skill onto a slug
 * already taken by another skill yields `{ ok:false, conflict:true }`.
 */
export async function updateSkill(
  executor: SQL,
  id: string,
  req: UpdateAiSkillRequest,
  actor = "admin",
): Promise<UpdateSkillResult> {
  try {
    return await executor.begin(async (tx) => {
      const [current] = await tx<SkillRow[]>`SELECT * FROM ai_skills WHERE id=${id} FOR UPDATE`;
      if (!current) return { ok: false, notFound: true } as const;
      if (current.source === "builtin" && req.slug !== undefined && req.slug !== current.slug) {
        return { ok: false, protected: true } as const;
      }
      if (req.slug !== undefined && req.slug !== current.slug) {
        const [taken] = await tx<{ id: string }[]>`
          SELECT id FROM ai_skills WHERE slug=${req.slug} AND id<>${id} LIMIT 1`;
        if (taken) return { ok: false, conflict: true } as const;
      }
      const slug = req.slug ?? current.slug;
      const title = req.title ?? current.title;
      const description = req.description ?? current.description;
      const triggers = req.triggers ?? current.triggers;
      const contentMd = req.contentMd ?? current.content_md;
      const allowedTools = req.allowedTools ?? current.allowed_tools;
      const enabled = req.enabled ?? current.enabled;
      const changedFields = [
        ...(req.slug !== undefined && req.slug !== current.slug ? ["slug"] : []),
        ...(req.title !== undefined && req.title !== current.title ? ["title"] : []),
        ...(req.description !== undefined && req.description !== current.description ? ["description"] : []),
        ...(req.triggers !== undefined ? ["triggers"] : []),
        ...(req.contentMd !== undefined ? ["contentMd"] : []),
        ...(req.allowedTools !== undefined ? ["allowedTools"] : []),
        ...(req.enabled !== undefined && req.enabled !== current.enabled ? ["enabled"] : []),
      ];
      const [row] = await tx<SkillRow[]>`
        UPDATE ai_skills SET
          slug=${slug},title=${title},description=${description},triggers=${pgTextArrayLiteral(triggers)}::text[],
          content_md=${contentMd},allowed_tools=${pgTextArrayLiteral(allowedTools)}::text[],enabled=${enabled},
          revision=revision+1,updated_by=${actor},updated_at=NOW()
        WHERE id=${id} RETURNING *`;
      await auditEvent(tx, "assistant.skill_updated", row.id, {
        slug: row.slug,
        source: row.source,
        changedFields,
        revision: row.revision,
        updatedBy: actor,
      });
      return { ok: true, skill: rowToSkill(row) } as const;
    });
  } catch (error) {
    // Concurrent rename raced us onto the same slug: report a clean conflict, not a 500.
    if (isSlugUniqueViolation(error)) return { ok: false, conflict: true };
    throw error;
  }
}

export type DeleteSkillResult = { ok: true } | { ok: false; notFound: true } | { ok: false; protected: true };

/** Deletes a custom skill; builtin skills are protected and rejected. */
export async function deleteSkill(executor: SQL, id: string, actor = "admin"): Promise<DeleteSkillResult> {
  return await executor.begin(async (tx) => {
    const [current] = await tx<{ id: string; slug: string; source: string }[]>`
      SELECT id,slug,source FROM ai_skills WHERE id=${id} FOR UPDATE`;
    if (!current) return { ok: false, notFound: true } as const;
    if (current.source === "builtin") return { ok: false, protected: true } as const;
    await tx`DELETE FROM ai_skills WHERE id=${id}`;
    await auditEvent(tx, "assistant.skill_deleted", current.id, {
      slug: current.slug,
      source: current.source,
      updatedBy: actor,
    });
    return { ok: true } as const;
  });
}

// ---------------------------------------------------------------------------
// HTTP routes (called behind the shared admin auth, Origin, CSRF and rate limits)
// ---------------------------------------------------------------------------

/**
 * `GET/PUT /api/assistant/persona` and `GET/POST /api/skills` plus
 * `GET/PATCH/DELETE /api/skills/:idOrSlug`. Returns null when the path is not an
 * assistant route. State-changing methods additionally require the exact
 * ALLOWED_ORIGIN (double-checked here like privacy.ts does).
 */
export async function assistantRoutes(
  req: Request,
  path: string,
  method: string,
  executor: SQL,
): Promise<Response | null> {
  if (path === "/api/assistant/persona") {
    if (method === "GET") {
      return j({ persona: await getPersona(executor) });
    }
    if (method !== "PUT") return null;
    const forbidden = aiOrigin(req);
    if (forbidden) return forbidden;
    const bodyOrError = await parseJsonBody(req, ASSISTANT_MAX_JSON_BYTES);
    if (bodyOrError instanceof Response) return bodyOrError;
    const update = parseUpdateAiPersonaRequest(bodyOrError);
    if (!update) {
      return apiError(
        "Persona update must set displayName (1-80), personaPrompt (1-4000), fleetContextMd (0-16000) and/or maxToolSteps (int 1-6)",
        "invalid_request",
      );
    }
    return j({ persona: await updatePersona(executor, update, "admin") });
  }

  if (path === "/api/skills") {
    if (method === "GET") {
      const params = new URL(req.url).searchParams;
      const q = params.get("q") ?? undefined;
      const enabledParam = params.get("enabled");
      if (enabledParam !== null && enabledParam !== "true" && enabledParam !== "false") {
        return apiError("enabled must be 'true' or 'false'", "invalid_request");
      }
      const skills = await listSkills(executor, {
        q,
        enabled: enabledParam === null ? undefined : enabledParam === "true",
      });
      return j({ skills });
    }
    if (method !== "POST") return null;
    const forbidden = aiOrigin(req);
    if (forbidden) return forbidden;
    const bodyOrError = await parseJsonBody(req, ASSISTANT_MAX_JSON_BYTES);
    if (bodyOrError instanceof Response) return bodyOrError;
    const data = parseCreateAiSkillRequest(bodyOrError);
    if (!data) {
      return apiError(
        "Skill requires slug ^[a-z0-9][a-z0-9-]{1,63}$, title 1-120, description 1-300, contentMd 1-16000, triggers <=20 of <=60 chars, allowedTools <=20 read-only tools",
        "invalid_request",
      );
    }
    const result = await createSkill(executor, data, "admin");
    if (!result.ok) {
      return apiError("A skill with this slug already exists", "skill_slug_exists", 409);
    }
    return j({ skill: result.skill }, 201);
  }

  const skillMatch = path.match(/^\/api\/skills\/([^/]+)$/);
  if (!skillMatch) return null;
  let idOrSlug: string;
  try {
    idOrSlug = decodeURIComponent(skillMatch[1]!);
  } catch {
    // Malformed percent-encoding (e.g. /api/skills/%ZZ) must not throw a URIError 500.
    return apiError("Invalid percent-encoding in skill identifier", "invalid_request");
  }

  if (method === "GET") {
    const skill = await getSkill(executor, idOrSlug);
    if (!skill) return apiError("Skill not found", "skill_not_found", 404);
    return j({ skill });
  }

  if (method !== "PATCH" && method !== "DELETE") return null;
  const forbidden = aiOrigin(req);
  if (forbidden) return forbidden;

  // Resolve slug to id for the mutation routes.
  const existing = await getSkill(executor, idOrSlug);
  if (!existing) return apiError("Skill not found", "skill_not_found", 404);

  if (method === "DELETE") {
    const result = await deleteSkill(executor, existing.id, "admin");
    if (!result.ok) {
      if ("protected" in result) return apiError("Builtin skills cannot be deleted", "builtin_skill_protected", 403);
      return apiError("Skill not found", "skill_not_found", 404);
    }
    return j({ ok: true });
  }

  const bodyOrError = await parseJsonBody(req, ASSISTANT_MAX_JSON_BYTES);
  if (bodyOrError instanceof Response) return bodyOrError;
  const data = parseUpdateAiSkillRequest(bodyOrError);
  if (!data) {
    return apiError(
      "Skill patch fields: slug, title 1-120, description 1-300, triggers <=20 of <=60 chars, contentMd 1-16000, allowedTools <=20 read-only tools, enabled boolean",
      "invalid_request",
    );
  }
  const result = await updateSkill(executor, existing.id, data, "admin");
  if (!result.ok) {
    if ("protected" in result) return apiError("Builtin skill slug and source are protected", "builtin_skill_protected", 403);
    if ("conflict" in result) return apiError("A skill with this slug already exists", "skill_slug_exists", 409);
    return apiError("Skill not found", "skill_not_found", 404);
  }
  return j({ skill: result.skill });
}
