/**
 * Skills Markdown import/export (Phase 3).
 *
 * A skill travels as one `.md` file: a YAML-style frontmatter block with
 * `slug`, `title`, `description`, `triggers` and `allowedTools`, followed by the
 * Markdown playbook body. Export is deterministic; import is strict — malformed
 * frontmatter, an invalid slug, or a tool outside `CHAT_READ_ONLY_TOOLS` is a
 * hard error, never a silent partial import. Frontmatter is optional: a bare
 * Markdown file imports as the body only and the Create form asks for the rest.
 */

import {
  CHAT_READ_ONLY_TOOLS,
  SKILL_ALLOWED_TOOLS_MAX,
  SKILL_CONTENT_MD_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_SLUG_PATTERN,
  SKILL_TITLE_MAX,
  SKILL_TRIGGER_MAX,
  SKILL_TRIGGERS_MAX,
  isChatReadOnlyTool,
} from "@opspilot/contracts";

/** Fields carried by a skill `.md` file (frontmatter) plus the Markdown body. */
export type SkillMarkdownDraft = {
  slug: string;
  title: string;
  description: string;
  triggers: string[];
  allowedTools: string[];
  contentMd: string;
};

export type SkillMarkdownExportInput = Pick<SkillMarkdownDraft, "slug" | "title" | "description" | "triggers" | "allowedTools" | "contentMd">;

export type SkillMarkdownParseResult =
  | { ok: true; draft: Partial<SkillMarkdownDraft> & { contentMd: string } }
  | { ok: false; error: string };

/** Renders a scalar as a YAML-safe plain or double-quoted string. */
function yamlScalar(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9 _.\-/]*$/.test(value) ? value : JSON.stringify(value);
}

/** Serializes a skill as a `.md` file with YAML frontmatter (deterministic key order). */
export function exportSkillMarkdown(skill: SkillMarkdownExportInput): string {
  const listBlock = (key: string, items: string[]) =>
    items.length ? [key + ":", ...items.map(item => `  - ${yamlScalar(item)}`)] : [`${key}: []`];
  const lines = [
    "---",
    `slug: ${yamlScalar(skill.slug)}`,
    `title: ${yamlScalar(skill.title)}`,
    `description: ${yamlScalar(skill.description)}`,
    ...listBlock("triggers", skill.triggers),
    ...listBlock("allowedTools", skill.allowedTools),
    "---",
    "",
    skill.contentMd.replace(/\s+$/, ""),
    "",
  ];
  return lines.join("\n");
}

type Frontmatter = { values: Map<string, string>; lists: Map<string, string[]> };

/** Parses the frontmatter block between the opening `---` and its closing `---` line. */
function parseFrontmatter(block: string): Frontmatter | { error: string } {
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const lines = block.split("\n");
  let currentListKey: string | null = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) { currentListKey = null; continue; }
    const itemMatch = line.match(/^\s+-\s+(.*)$/);
    if (itemMatch) {
      if (!currentListKey) return { error: `List item "${line.trim()}" has no preceding key` };
      const item = unquote(itemMatch[1]!.trim());
      if (!item) return { error: "List items must be non-empty" };
      lists.set(currentListKey, [...(lists.get(currentListKey) ?? []), item]);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) return { error: `Malformed frontmatter line: ${line}` };
    const key = line.slice(0, colon).trim();
    const rawValue = line.slice(colon + 1).trim();
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) return { error: `Invalid frontmatter key: ${key}` };
    if (rawValue === "[]") {
      lists.set(key, []);
      values.delete(key);
      currentListKey = null;
      continue;
    }
    if (rawValue === "") {
      // Either an empty value or the header of a block list (`key:` followed by `- item` lines).
      lists.set(key, []);
      values.delete(key);
      currentListKey = key;
      continue;
    }
    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      const inner = rawValue.slice(1, -1).trim();
      const items = inner ? inner.split(",").map(part => unquote(part.trim())).filter(Boolean) : [];
      lists.set(key, items);
      values.delete(key);
      currentListKey = null;
      continue;
    }
    values.set(key, unquote(rawValue));
    currentListKey = null;
  }
  return { values, lists };
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value) as string; } catch { return value.slice(1, -1); }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  return value;
}

function stringList(key: string, fm: Frontmatter): string[] | { error: string } {
  if (fm.values.has(key)) {
    const single = fm.values.get(key)!;
    return single ? [single] : [];
  }
  return fm.lists.get(key) ?? [];
}

/**
 * Parses a skill `.md` file. With a frontmatter block, known keys are validated
 * strictly (slug pattern, tool allowlist, size limits); anything malformed returns
 * `{ ok: false, error }`. Without frontmatter the whole file is the Markdown body.
 */
export function parseSkillMarkdown(text: string): SkillMarkdownParseResult {
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "The file is empty" };
  if (text.length > 64 * 1024) return { ok: false, error: "The file is too large (64 KiB max)" };

  let fm: Frontmatter | null = null;
  let body = text;
  const openMatch = text.match(/^---[ \t]*\r?\n/);
  if (openMatch) {
    const close = text.slice(openMatch[0].length).match(/^(?:---|\.\.\.)[ \t]*(\r?\n|$)/m);
    if (!close) return { ok: false, error: "Unterminated frontmatter: missing closing --- line" };
    const parsed = parseFrontmatter(text.slice(openMatch[0].length, openMatch[0].length + (close.index ?? 0)));
    if ("error" in parsed) return { ok: false, error: parsed.error };
    fm = parsed;
    body = text.slice(openMatch[0].length + (close.index ?? 0) + close[0].length);
  }

  const contentMd = (fm ? body : text).replace(/^\s+|\s+$/g, "");
  if (contentMd.length > SKILL_CONTENT_MD_MAX) {
    return { ok: false, error: `Markdown body exceeds ${SKILL_CONTENT_MD_MAX} characters` };
  }
  if (fm && !contentMd) return { ok: false, error: "The Markdown body below the frontmatter is empty" };

  const draft: Partial<SkillMarkdownDraft> & { contentMd: string } = { contentMd };
  if (!fm) return { ok: true, draft: { ...draft, triggers: [], allowedTools: [] } };

  if (fm.values.has("slug")) {
    const slug = fm.values.get("slug")!;
    if (!SKILL_SLUG_PATTERN.test(slug)) {
      return { ok: false, error: `Invalid slug "${slug}": must match ${SKILL_SLUG_PATTERN}` };
    }
    draft.slug = slug;
  }
  if (fm.values.has("title")) {
    const title = fm.values.get("title")!;
    if (!title.length || title.length > SKILL_TITLE_MAX) {
      return { ok: false, error: `Invalid title: must be 1-${SKILL_TITLE_MAX} characters` };
    }
    draft.title = title;
  }
  if (fm.values.has("description")) {
    const description = fm.values.get("description")!;
    if (!description.length || description.length > SKILL_DESCRIPTION_MAX) {
      return { ok: false, error: `Invalid description: must be 1-${SKILL_DESCRIPTION_MAX} characters` };
    }
    draft.description = description;
  }
  const triggersResult = stringList("triggers", fm);
  if ("error" in triggersResult) return { ok: false, error: triggersResult.error };
  if (triggersResult.length > SKILL_TRIGGERS_MAX) return { ok: false, error: `Too many triggers (max ${SKILL_TRIGGERS_MAX})` };
  for (const trigger of triggersResult) {
    if (!trigger.length || trigger.length > SKILL_TRIGGER_MAX) {
      return { ok: false, error: `Invalid trigger "${trigger}": must be 1-${SKILL_TRIGGER_MAX} characters` };
    }
  }
  if (new Set(triggersResult).size !== triggersResult.length) return { ok: false, error: "Duplicate triggers are not allowed" };
  draft.triggers = triggersResult;

  const toolsResult = stringList("allowedTools", fm);
  if ("error" in toolsResult) return { ok: false, error: toolsResult.error };
  if (toolsResult.length > SKILL_ALLOWED_TOOLS_MAX) return { ok: false, error: `Too many allowed tools (max ${SKILL_ALLOWED_TOOLS_MAX})` };
  for (const tool of toolsResult) {
    if (!isChatReadOnlyTool(tool)) {
      return { ok: false, error: `Tool "${tool}" is not in the read-only allowlist (${CHAT_READ_ONLY_TOOLS.join(", ")})` };
    }
  }
  if (new Set(toolsResult).size !== toolsResult.length) return { ok: false, error: "Duplicate allowed tools are not allowed" };
  draft.allowedTools = toolsResult;

  return { ok: true, draft };
}
