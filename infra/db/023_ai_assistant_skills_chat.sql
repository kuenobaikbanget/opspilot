-- Phase 1 of the OpsPilot AI Assistant: persona, skills and chat foundation tables.
-- 023 adds the assistant persona singleton, the skill registry (with simple-config FTS)
-- and the chat thread/message skeleton. All assistant-executed tools stay strictly
-- read-only and enumerated (see packages/contracts/src/assistant.ts).
CREATE TABLE IF NOT EXISTS ai_persona_settings (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 display_name TEXT NOT NULL DEFAULT 'OpsPilot Assistant',
 persona_prompt TEXT NOT NULL,
 fleet_context_md TEXT NOT NULL DEFAULT '',
 max_tool_steps INTEGER NOT NULL DEFAULT 4 CHECK (max_tool_steps BETWEEN 1 AND 6),
 revision INTEGER NOT NULL DEFAULT 1,
 updated_by TEXT NOT NULL DEFAULT 'system',
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- statement-breakpoint
-- Seed the singleton persona row once (idempotent). The default persona is concise,
-- direct and evidence-first: it separates measured signals from AI hypotheses from
-- human-confirmed resolutions and never invents fleet data.
INSERT INTO ai_persona_settings(id,display_name,persona_prompt,fleet_context_md,max_tool_steps,revision,updated_by)
VALUES(
  1,
  'OpsPilot Assistant',
  'You are the OpsPilot Assistant, an evidence-first operations copilot for this fleet. Answer directly and concisely. Always separate measured signals (telemetry, tool output, logs) from your own AI hypotheses (label them with confidence) and from human-confirmed resolutions (incident memories). Cite the evidence or tool output behind every claim. Never invent host names, metrics or incident IDs; when data is missing, say so and propose the next read-only check. Use the fewest read-only tool calls that answer the question, and never run anything that is not on the read-only allowlist.',
  '',
  4,
  1,
  'system'
)
ON CONFLICT (id) DO NOTHING;
-- statement-breakpoint
CREATE TABLE IF NOT EXISTS ai_skills (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 slug TEXT NOT NULL UNIQUE,
 title TEXT NOT NULL,
 description TEXT NOT NULL,
 triggers TEXT[] NOT NULL DEFAULT '{}',
 content_md TEXT NOT NULL,
 allowed_tools TEXT[] NOT NULL DEFAULT '{}',
 source TEXT NOT NULL CHECK (source IN ('builtin', 'custom')),
 enabled BOOLEAN NOT NULL DEFAULT TRUE,
 revision INTEGER NOT NULL DEFAULT 1,
 search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', coalesce(slug,'') || ' ' || coalesce(title,'') || ' ' || coalesce(description,'') || ' ' || coalesce(content_md,''))) STORED,
 updated_by TEXT NOT NULL DEFAULT 'system',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_skills_search_tsv ON ai_skills USING GIN (search_tsv);
-- statement-breakpoint
-- Five built-in, read-only playbooks. Idempotent seeding by slug; operator edits to a
-- builtin row are preserved (ON CONFLICT DO NOTHING) but slug/source stay protected
-- at the API layer.
INSERT INTO ai_skills(slug,title,description,triggers,content_md,allowed_tools,source,enabled)
VALUES(
  'generate-rca',
  'Generate a root-cause analysis',
  'Structured RCA for an incident: timeline, measured signals, hypotheses ranked by evidence, and human-confirmed resolution from memory.',
  ARRAY['rca','root cause','postmortem','why did this happen','5 whys'],
  $$## Goal
Produce an evidence-first root-cause analysis for one incident.

## Steps
1. Call `get_incident_detail` for the incident; collect title, category, status, evidence and prior investigations.
2. Call `list_active_alerts` and `get_host_telemetry` for the affected host to separate measured signals from narrative.
3. Call `get_recent_drift` to check for config changes near the incident window (temporal context only, never a claimed cause).
4. Call `search_incident_memory` for prior human-confirmed resolutions of similar incidents; cite them explicitly as confirmed resolutions, not as your own hypothesis.
5. Call `get_host_signals` for load/mount/interface signals around the window.

## Output format
- **Measured signals**: bullet list, each tied to a tool call or evidence ID.
- **Hypotheses**: ranked, each labeled with confidence (low/medium/high) and the signals that support or contradict it.
- **Confirmed resolutions**: only from incident memory, quoted with the memory ID.
- **Missing evidence**: what you could not measure and the next read-only check you recommend.

Never state a root cause as confirmed unless a human-confirmed resolution exists in memory.$$,
  ARRAY['get_incident_detail','list_active_alerts','get_host_telemetry','get_recent_drift','search_incident_memory','get_host_signals','list_hosts','load_skill'],
  'builtin',
  TRUE
)
ON CONFLICT (slug) DO NOTHING;
-- statement-breakpoint
INSERT INTO ai_skills(slug,title,description,triggers,content_md,allowed_tools,source,enabled)
VALUES(
  'triage-oom',
  'Triage an out-of-memory (OOM) event',
  'Fast read-only triage of OOM kills: memory pressure trend, candidate processes and whether a prior confirmed resolution exists.',
  ARRAY['oom','out of memory','oomkilled','memory pressure','oom kill'],
  $$## Goal
Triage a suspected OOM event on one host using only read-only checks.

## Steps
1. Call `get_host_telemetry` for the host and look at the memory_percent trend leading up to the event; report the peak measured value.
2. Call `list_active_alerts` to see whether a memory threshold breach is active and which incident it opened.
3. Call `get_host_signals` for load and memory-adjacent signals (load average, mounts if reported).
4. Call `get_incident_detail` on the linked incident for the OOM evidence rows already collected.
5. Call `search_incident_memory` with terms like "oom" or "killed" to find human-confirmed resolutions of repeat OOMs.

## Output format
- **Measured**: peak memory_percent and time, alert state, OOM evidence lines (already sanitized/redacted in storage).
- **Hypothesis**: the likely memory consumer, labeled with confidence and the evidence it rests on.
- **Next read-only checks**: e.g. `top_processes`/`oom_events` via a live agent check only when the thread allows it.
- **Confirmed**: quote any matching incident memory as the human-confirmed resolution.$$,
  ARRAY['get_host_telemetry','list_active_alerts','get_host_signals','get_incident_detail','search_incident_memory'],
  'builtin',
  TRUE
)
ON CONFLICT (slug) DO NOTHING;
-- statement-breakpoint
INSERT INTO ai_skills(slug,title,description,triggers,content_md,allowed_tools,source,enabled)
VALUES(
  'triage-high-disk',
  'Triage high disk usage',
  'Read-only triage of disk pressure: which host, trend, alert state and whether drift explains the growth.',
  ARRAY['disk','disk full','disk usage','df','storage'],
  $$## Goal
Triage a high-disk alert with read-only checks only.

## Steps
1. Call `list_hosts` to find hosts whose latest measured disk_percent is highest; rank by measured value, not by name.
2. Call `get_host_telemetry` on the affected host for the disk_percent trend over the retention window.
3. Call `list_active_alerts` for the active disk breach and its linked incident.
4. Call `get_recent_drift` for that host to see config/file changes near the growth window (context only).
5. Call `search_incident_memory` for prior confirmed "disk full" resolutions on this fleet.

## Output format
- **Measured**: current and peak disk_percent with timestamps, alert state, incident ID.
- **Hypotheses**: likely cause of growth (log volume, snapshot accumulation), each labeled with confidence.
- **Confirmed**: any matching human-confirmed resolution from memory.
- **Next read-only checks**: `disk_usage` via a live agent check only when the thread allows it.$$,
  ARRAY['list_hosts','get_host_telemetry','list_active_alerts','get_recent_drift','search_incident_memory'],
  'builtin',
  TRUE
)
ON CONFLICT (slug) DO NOTHING;
-- statement-breakpoint
INSERT INTO ai_skills(slug,title,description,triggers,content_md,allowed_tools,source,enabled)
VALUES(
  'triage-service-down',
  'Triage a service or endpoint down report',
  'Read-only triage of an unreachable service: host health, active alerts, endpoint state and prior confirmed resolutions.',
  ARRAY['service down','down','502','503','connection refused','unreachable','endpoint down'],
  $$## Goal
Triage a "service down" report using read-only checks.

## Steps
1. Call `list_hosts` to identify the host running the service and confirm it is online (measured status, not assumption).
2. Call `get_host_telemetry` for the host resource trend around the reported outage window.
3. Call `list_active_alerts` for active alerts on that host, especially endpoint-down incidents.
4. Call `get_incident_detail` on the linked incident for collected evidence (sanitized diagnostic output).
5. Call `search_incident_memory` for prior human-confirmed resolutions of the same service going down.

## Output format
- **Measured**: host online status, telemetry snapshot, alert/incident IDs, evidence references.
- **Hypotheses**: ranked causes (process stopped, resource exhaustion, upstream dependency), each with confidence and supporting signals.
- **Confirmed**: quote matching incident memory as the human-confirmed resolution.
- **Next read-only checks**: `service_status`/`recent_logs` via a live agent check only when the thread allows it.$$,
  ARRAY['list_hosts','get_host_telemetry','list_active_alerts','get_incident_detail','search_incident_memory','get_host_signals'],
  'builtin',
  TRUE
)
ON CONFLICT (slug) DO NOTHING;
-- statement-breakpoint
INSERT INTO ai_skills(slug,title,description,triggers,content_md,allowed_tools,source,enabled)
VALUES(
  'review-config-drift',
  'Review configuration drift',
  'Review recent config drift entries for a host or fleet and correlate with incidents; drift is temporal context, never a claimed root cause.',
  ARRAY['drift','config drift','config change','changed file','configuration'],
  $$## Goal
Review recent configuration drift and relate it to incidents as temporal context only.

## Steps
1. Call `get_recent_drift` (optionally scoped to the host of interest) and list entries newest first with file paths and diff status.
2. For each entry near an incident window, call `get_incident_detail` and check the curated change links on the incident.
3. Call `list_hosts` and `get_host_signals` for the affected hosts to add measured context.
4. Call `search_incident_memory` for confirmed resolutions of incidents previously linked to the same file.

## Output format
- **Measured**: drift entries (file, checksum change, captured_at, diff availability).
- **Context, not cause**: state explicitly that a drift entry near an incident window is temporal context; only a human-confirmed resolution or explicit operator link may state causation.
- **Hypotheses**: which drift entries plausibly relate, with confidence.
- **Confirmed**: matching incident memory, quoted with memory ID.$$,
  ARRAY['get_recent_drift','get_incident_detail','list_hosts','get_host_signals','search_incident_memory'],
  'builtin',
  TRUE
)
ON CONFLICT (slug) DO NOTHING;
-- statement-breakpoint
CREATE TABLE IF NOT EXISTS ai_chat_threads (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 title TEXT NOT NULL,
 -- hosts are enrolled agents in this schema (agents table, migration 001)
 host_id UUID REFERENCES agents(id) ON DELETE SET NULL,
 incident_id UUID REFERENCES incidents(id) ON DELETE SET NULL,
 provider_id UUID REFERENCES ai_providers(id) ON DELETE SET NULL,
 model TEXT,
 allow_live_agent_checks BOOLEAN NOT NULL DEFAULT FALSE,
 created_by TEXT NOT NULL DEFAULT 'admin',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_chat_threads_updated ON ai_chat_threads(updated_at DESC);
-- statement-breakpoint
CREATE TABLE IF NOT EXISTS ai_chat_messages (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 thread_id UUID NOT NULL REFERENCES ai_chat_threads(id) ON DELETE CASCADE,
 role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
 content TEXT NOT NULL,
 tool_trace_json JSONB,
 skills_used_json JSONB,
 citations_json JSONB,
 usage_json JSONB,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_thread_created ON ai_chat_messages(thread_id, created_at);
