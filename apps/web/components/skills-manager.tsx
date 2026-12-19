"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  CHAT_READ_ONLY_TOOLS,
  FLEET_CONTEXT_MD_MAX,
  MAX_TOOL_STEPS_MAX,
  MAX_TOOL_STEPS_MIN,
  PERSONA_DISPLAY_NAME_MAX,
  PERSONA_PROMPT_MAX,
  SKILL_CONTENT_MD_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_SLUG_PATTERN,
  SKILL_TITLE_MAX,
  type AiPersonaSettings,
  type AiSkill,
  type AiSkillSummary,
} from "@opspilot/contracts";
import {
  ApiError,
  createAssistantSkill,
  deleteAssistantSkill,
  getAssistantPersona,
  getAssistantSkill,
  listAssistantSkills,
  updateAssistantPersona,
  updateAssistantSkill,
} from "../lib/api";
import { exportSkillMarkdown, parseSkillMarkdown, type SkillMarkdownDraft } from "../lib/skill-markdown";
import { useCitationParam } from "../lib/use-citation-param";
import { Badge, Button, Field, Input, Notice, Panel, Select, Textarea } from "./ui";

type EditorState = {
  mode: "create" | "edit";
  idOrSlug: string | null;
  slug: string;
  title: string;
  description: string;
  triggersText: string;
  contentMd: string;
  allowedTools: string[];
  enabled: boolean;
};

const EDITOR_CLOSED = null;

function editorFromSkill(skill: AiSkill): EditorState {
  return {
    mode: "edit",
    idOrSlug: skill.slug,
    slug: skill.slug,
    title: skill.title,
    description: skill.description,
    triggersText: skill.triggers.join(", "),
    contentMd: skill.contentMd,
    allowedTools: [...skill.allowedTools],
    enabled: skill.enabled,
  };
}

function draftToEditor(draft: Partial<SkillMarkdownDraft> & { contentMd: string }): EditorState {
  return {
    mode: "create",
    idOrSlug: null,
    slug: draft.slug ?? "",
    title: draft.title ?? "",
    description: draft.description ?? "",
    triggersText: (draft.triggers ?? []).join(", "),
    contentMd: draft.contentMd,
    allowedTools: [...(draft.allowedTools ?? [])],
    enabled: true,
  };
}

function downloadMarkdown(filename: string, text: string) {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function parseTriggers(text: string): string[] {
  return text.split(",").map(part => part.trim()).filter(Boolean);
}

export function SkillsManager() {
  // Persona ("Soul") state.
  const [persona, setPersona] = useState<AiPersonaSettings | null>(null);
  const [personaError, setPersonaError] = useState("");
  const [personaSaving, setPersonaSaving] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [personaPrompt, setPersonaPrompt] = useState("");
  const [fleetContextMd, setFleetContextMd] = useState("");
  const [maxToolSteps, setMaxToolSteps] = useState(3);
  const [personaSaved, setPersonaSaved] = useState(false);

  // Registry state.
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [skills, setSkills] = useState<AiSkillSummary[] | null>(null);
  const [skillsError, setSkillsError] = useState("");
  const [editor, setEditor] = useState<EditorState | null>(EDITOR_CLOSED);
  const [editorError, setEditorError] = useState("");
  const [editorSaving, setEditorSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const listScope = useRef<AbortController | null>(null);
  // Citation deep link (`/skills?skill=<slug>`): open the editor for that skill once.
  const skillParam = useCitationParam("skill");
  const appliedSkillParam = useRef<string | null>(null);

  const loadPersona = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await getAssistantPersona(signal);
      if (signal?.aborted) return;
      setPersona(data);
      setDisplayName(data.displayName);
      setPersonaPrompt(data.personaPrompt);
      setFleetContextMd(data.fleetContextMd);
      setMaxToolSteps(data.maxToolSteps);
      setPersonaError("");
    } catch (cause) {
      if (!signal?.aborted && !(cause instanceof ApiError && cause.status === 401)) {
        setPersonaError(cause instanceof Error ? cause.message : "Persona settings could not be loaded.");
      }
    }
  }, []);

  const reloadSkills = useCallback(async () => {
    listScope.current?.abort();
    const controller = new AbortController();
    listScope.current = controller;
    try {
      const list = await listAssistantSkills({
        q: query.trim() || undefined,
        enabled: filter === "all" ? undefined : filter === "enabled",
      }, controller.signal);
      if (controller.signal.aborted) return;
      setSkills(list);
      setSkillsError("");
    } catch (cause) {
      if (!controller.signal.aborted && !(cause instanceof ApiError && cause.status === 401)) {
        setSkillsError(cause instanceof Error ? cause.message : "Skills could not be loaded.");
      }
    }
  }, [query, filter]);

  useEffect(() => {
    const controller = new AbortController();
    void loadPersona(controller.signal);
    return () => controller.abort();
  }, [loadPersona]);

  useEffect(() => {
    void reloadSkills();
    return () => listScope.current?.abort();
  }, [reloadSkills]);

  useEffect(() => {
    if (!skillParam || appliedSkillParam.current === skillParam || !skills) return;
    appliedSkillParam.current = skillParam;
    const match = skills.find(skill => skill.slug === skillParam);
    if (match) {
      if (!editor) void handleEdit(match);
    } else {
      setActionError(`No skill with slug “${skillParam}” is registered.`);
    }
  }, [skillParam, skills, editor]);

  async function handlePersonaSave(event: FormEvent) {
    event.preventDefault();
    setPersonaSaving(true);
    setPersonaError("");
    setPersonaSaved(false);
    try {
      const data = await updateAssistantPersona({
        displayName: displayName.trim(),
        personaPrompt: personaPrompt.trim(),
        fleetContextMd,
        maxToolSteps,
      });
      setPersona(data);
      setPersonaSaved(true);
    } catch (cause) {
      setPersonaError(cause instanceof Error ? cause.message : "The persona could not be saved.");
    } finally {
      setPersonaSaving(false);
    }
  }

  function validateEditor(state: EditorState): string | null {
    if (state.mode === "create" && !SKILL_SLUG_PATTERN.test(state.slug.trim())) {
      return `Slug must match ${SKILL_SLUG_PATTERN} (lowercase letters, digits, hyphens; 2-64 chars).`;
    }
    if (!state.title.trim().length || state.title.trim().length > SKILL_TITLE_MAX) return `Title must be 1-${SKILL_TITLE_MAX} characters.`;
    if (!state.description.trim().length || state.description.trim().length > SKILL_DESCRIPTION_MAX) return `Description must be 1-${SKILL_DESCRIPTION_MAX} characters.`;
    if (!state.contentMd.trim().length || state.contentMd.length > SKILL_CONTENT_MD_MAX) return `Markdown body must be 1-${SKILL_CONTENT_MD_MAX} characters.`;
    const triggers = parseTriggers(state.triggersText);
    if (triggers.length > 20 || triggers.some(trigger => trigger.length > 60)) return "At most 20 triggers of at most 60 characters each.";
    if (state.allowedTools.length > 20) return "At most 20 allowed tools.";
    if (state.allowedTools.some(tool => !(CHAT_READ_ONLY_TOOLS as readonly string[]).includes(tool))) return "Allowed tools must come from the read-only allowlist.";
    return null;
  }

  async function handleEditorSave(event: FormEvent) {
    event.preventDefault();
    if (!editor) return;
    const validationError = validateEditor(editor);
    if (validationError) {
      setEditorError(validationError);
      return;
    }
    setEditorSaving(true);
    setEditorError("");
    try {
      const payload = {
        title: editor.title.trim(),
        description: editor.description.trim(),
        triggers: parseTriggers(editor.triggersText),
        contentMd: editor.contentMd,
        allowedTools: editor.allowedTools,
        enabled: editor.enabled,
      };
      if (editor.mode === "create") {
        await createAssistantSkill({ slug: editor.slug.trim(), ...payload });
      } else if (editor.idOrSlug) {
        await updateAssistantSkill(editor.idOrSlug, payload);
      }
      setEditor(EDITOR_CLOSED);
      setNotice(editor.mode === "create" ? `Skill "${editor.slug.trim()}" created.` : `Skill "${editor.title.trim()}" updated.`);
      await reloadSkills();
    } catch (cause) {
      setEditorError(cause instanceof Error ? cause.message : "The skill could not be saved.");
    } finally {
      setEditorSaving(false);
    }
  }

  async function handleEdit(skill: AiSkillSummary) {
    setEditorError("");
    setNotice("");
    try {
      const full = await getAssistantSkill(skill.slug);
      setEditor(editorFromSkill(full));
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "The skill body could not be loaded.");
    }
  }

  async function handleToggleEnabled(skill: AiSkillSummary, enabled: boolean) {
    setActionError("");
    try {
      await updateAssistantSkill(skill.slug, { enabled });
      await reloadSkills();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "The enabled toggle could not be saved.");
    }
  }

  async function handleDelete(slug: string) {
    setActionError("");
    try {
      await deleteAssistantSkill(slug);
      setConfirmDelete(null);
      await reloadSkills();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "The skill could not be deleted.");
    }
  }

  function handleExport(skill: AiSkillSummary) {
    setActionError("");
    void (async () => {
      try {
        const full = await getAssistantSkill(skill.slug);
        downloadMarkdown(`${full.slug}.md`, exportSkillMarkdown(full));
      } catch (cause) {
        setActionError(cause instanceof Error ? cause.message : "The skill could not be exported.");
      }
    })();
  }

  async function handleImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setEditorError("");
    setActionError("");
    setNotice("");
    const text = await file.text();
    const parsed = parseSkillMarkdown(text);
    if (!parsed.ok) {
      const message = `Import failed: ${parsed.error}`;
      if (editor) setEditorError(message);
      else setActionError(message);
      return;
    }
    setEditor(draftToEditor(parsed.draft));
    setNotice(`Imported "${file.name}" — review and save to create the skill.`);
  }

  function toggleTool(tool: string) {
    setEditor(current => current ? {
      ...current,
      allowedTools: current.allowedTools.includes(tool)
        ? current.allowedTools.filter(item => item !== tool)
        : [...current.allowedTools, tool],
    } : current);
  }

  return (
    <div className="skills-layout">
      <div className="skills-grid">
        <Panel className="skills-panel" aria-labelledby="persona-heading">
          <h2 id="persona-heading">Persona · Soul</h2>
          <p className="panel-sub">The system prompt and fleet context every assistant thread starts with. Stored server-side; never sent anywhere except the configured AI provider.</p>
          {personaError && <Notice tone="danger" role="alert">{personaError}</Notice>}
          {personaSaved && <Notice tone="info">Persona saved.</Notice>}
          {!persona && !personaError && <p className="muted">Loading persona…</p>}
          {persona && (
            <>
              <div className="skills-persona-meta">
                <span>revision {persona.revision}</span>
                <span>updated {new Date(persona.updatedAt).toLocaleString()} by {persona.updatedBy}</span>
              </div>
              <form onSubmit={handlePersonaSave}>
                <Field id="persona-name" label="Display name" hint={`${displayName.length}/${PERSONA_DISPLAY_NAME_MAX}`}>
                  <Input id="persona-name" value={displayName} maxLength={PERSONA_DISPLAY_NAME_MAX} onChange={event => setDisplayName(event.target.value)} required />
                </Field>
                <Field id="persona-prompt" label="Persona prompt" hint={`${personaPrompt.length}/${PERSONA_PROMPT_MAX}`}>
                  <Textarea id="persona-prompt" rows={8} value={personaPrompt} maxLength={PERSONA_PROMPT_MAX} onChange={event => setPersonaPrompt(event.target.value)} required />
                </Field>
                <Field id="persona-fleet" label="Fleet context (Markdown)" hint={`${fleetContextMd.length}/${FLEET_CONTEXT_MD_MAX}`}>
                  <Textarea id="persona-fleet" rows={8} value={fleetContextMd} maxLength={FLEET_CONTEXT_MD_MAX} onChange={event => setFleetContextMd(event.target.value)} />
                </Field>
                <Field id="persona-steps" label={`Max tool steps (${MAX_TOOL_STEPS_MIN}–${MAX_TOOL_STEPS_MAX})`}>
                  <Select id="persona-steps" value={maxToolSteps} onChange={event => setMaxToolSteps(Number(event.target.value))}>
                    {Array.from({ length: MAX_TOOL_STEPS_MAX - MAX_TOOL_STEPS_MIN + 1 }, (_, index) => MAX_TOOL_STEPS_MIN + index)
                      .map(value => <option key={value} value={value}>{value}</option>)}
                  </Select>
                </Field>
                <Button type="submit" variant="primary" loading={personaSaving}>Save persona</Button>
              </form>
            </>
          )}
        </Panel>

        <Panel className="skills-panel" aria-labelledby="skills-heading">
          <div className="skills-registry-head">
            <div>
              <h2 id="skills-heading">Skills registry</h2>
              <p className="panel-sub">Playbooks the assistant can load via <code>load_skill</code>. Builtin skills are read-only.</p>
            </div>
            <div className="skills-registry-filters">
              <Field id="skills-search" label="Search">
                <Input id="skills-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Full-text search…" />
              </Field>
              <Field id="skills-filter" label="Filter">
                <Select id="skills-filter" value={filter} onChange={event => setFilter(event.target.value as typeof filter)}>
                  <option value="all">All</option>
                  <option value="enabled">Enabled</option>
                  <option value="disabled">Disabled</option>
                </Select>
              </Field>
              <Button variant="secondary" onClick={() => { setEditor({ mode: "create", idOrSlug: null, slug: "", title: "", description: "", triggersText: "", contentMd: "", allowedTools: [], enabled: true }); setEditorError(""); setNotice(""); }}>New skill</Button>
              <Button variant="secondary" onClick={() => fileRef.current?.click()}>Import .md</Button>
              <input ref={fileRef} type="file" accept=".md,text/markdown,text/plain" className="sr-only" aria-label="Import a skill Markdown file" onChange={event => void handleImportFile(event)} />
            </div>
          </div>
          {actionError && <Notice tone="danger" role="alert">{actionError}</Notice>}
          {notice && <Notice tone="info">{notice}</Notice>}
          {skillsError && <Notice tone="warning" role="alert">{skillsError}</Notice>}
          {!skills && !skillsError && <p className="muted">Loading skills…</p>}
          <ul className="skills-list">
            {skills?.map(skill => (
              <li key={skill.id} className="skills-item">
                <div className="skills-item-head">
                  <h3>{skill.title}</h3>
                  <Badge tone={skill.source === "builtin" ? "neutral" : "info"}>{skill.source}</Badge>
                  <span className="skills-item-slug">{skill.slug}</span>
                </div>
                <p className="skills-item-description">{skill.description}</p>
                {!!skill.triggers.length && (
                  <div className="skills-item-triggers">
                    {skill.triggers.map(trigger => <Badge key={trigger} tone="neutral">{trigger}</Badge>)}
                  </div>
                )}
                {!!skill.allowedTools.length && <p className="skills-item-tools">tools: {skill.allowedTools.join(", ")}</p>}
                <div className="skills-item-actions">
                  <label className="skills-toggle">
                    <input type="checkbox" checked={skill.enabled} onChange={event => void handleToggleEnabled(skill, event.target.checked)} />
                    <span>{skill.enabled ? "Enabled" : "Disabled"}</span>
                  </label>
                  <Button size="sm" variant="ghost" onClick={() => void handleEdit(skill)}>Edit</Button>
                  <Button size="sm" variant="ghost" onClick={() => handleExport(skill)}>Export .md</Button>
                  {skill.source === "builtin"
                    ? <Button size="sm" variant="ghost" disabled title="Builtin skills are protected and cannot be deleted.">Delete</Button>
                    : confirmDelete === skill.slug
                      ? <>
                          <Button size="sm" variant="danger" onClick={() => void handleDelete(skill.slug)}>Confirm delete</Button>
                          <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(null)}>Keep</Button>
                        </>
                      : <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(skill.slug)}>Delete</Button>}
                </div>
              </li>
            ))}
            {skills?.length === 0 && <li className="muted">No skills match this filter.</li>}
          </ul>
        </Panel>
      </div>

      {editor && (
        <Panel className="skills-editor" aria-label={editor.mode === "create" ? "Create custom skill" : `Edit skill ${editor.idOrSlug ?? ""}`}>
          <h3>{editor.mode === "create" ? "Create custom skill" : `Edit skill · ${editor.idOrSlug}`}</h3>
          {editorError && <Notice tone="danger" role="alert">{editorError}</Notice>}
          <form onSubmit={handleEditorSave}>
            <Field id="skill-slug" label="Slug" hint={editor.mode === "edit" ? "Renaming a custom skill moves it to the new slug." : `Lowercase letters, digits, hyphens (${SKILL_SLUG_PATTERN})`}>
              <Input id="skill-slug" value={editor.slug} disabled={editor.mode === "edit"} onChange={event => setEditor(current => current ? { ...current, slug: event.target.value } : current)} required />
            </Field>
            <Field id="skill-title" label="Title" hint={`${editor.title.length}/${SKILL_TITLE_MAX}`}>
              <Input id="skill-title" value={editor.title} maxLength={SKILL_TITLE_MAX} onChange={event => setEditor(current => current ? { ...current, title: event.target.value } : current)} required />
            </Field>
            <Field id="skill-description" label="Description" hint={`${editor.description.length}/${SKILL_DESCRIPTION_MAX}`}>
              <Input id="skill-description" value={editor.description} maxLength={SKILL_DESCRIPTION_MAX} onChange={event => setEditor(current => current ? { ...current, description: event.target.value } : current)} required />
            </Field>
            <Field id="skill-triggers" label="Triggers" hint="Comma-separated phrases that select this playbook.">
              <Input id="skill-triggers" value={editor.triggersText} onChange={event => setEditor(current => current ? { ...current, triggersText: event.target.value } : current)} placeholder="disk pressure, oom, latency" />
            </Field>
            <Field id="skill-content" label="Playbook Markdown" hint={`${editor.contentMd.length}/${SKILL_CONTENT_MD_MAX}`}>
              <Textarea id="skill-content" rows={12} value={editor.contentMd} maxLength={SKILL_CONTENT_MD_MAX} onChange={event => setEditor(current => current ? { ...current, contentMd: event.target.value } : current)} required />
            </Field>
            <Field id="skill-tools" label={`Allowed read-only tools (${editor.allowedTools.length}/20)`} hint="Only tools from the read-only allowlist may be selected.">
              <div className="skills-tools-picker" role="group" aria-label="Allowed read-only tools">
                {CHAT_READ_ONLY_TOOLS.map(tool => (
                  <label key={tool}>
                    <input type="checkbox" checked={editor.allowedTools.includes(tool)} onChange={() => toggleTool(tool)} />
                    <span>{tool}</span>
                  </label>
                ))}
              </div>
            </Field>
            <label className="skills-toggle">
              <input type="checkbox" checked={editor.enabled} onChange={event => setEditor(current => current ? { ...current, enabled: event.target.checked } : current)} />
              <span>Enabled</span>
            </label>
            <div className="skills-editor-actions">
              <Button type="submit" variant="primary" loading={editorSaving}>{editor.mode === "create" ? "Create skill" : "Save changes"}</Button>
              <Button variant="ghost" onClick={() => { setEditor(EDITOR_CLOSED); setEditorError(""); }}>Cancel</Button>
            </div>
          </form>
        </Panel>
      )}
    </div>
  );
}
