# Data Design — PostgreSQL

Migration source: numbered `infra/db/*.sql`, applied lexicographically by `bun run db:init`. `schema_migrations(name PRIMARY KEY,checksum,applied_at)` records SHA-256 content checksums. Each file and ledger insert run in one transaction under advisory lock `73460712`; changed applied files stop the runner, failures roll back the active file. Do not edit applied migrations. Starter DBs without a ledger rerun idempotent 001 before recording it; 002 runs once. PostgreSQL init mounts only 001; Compose's one-shot migration service owns subsequent application.

## Logical ER diagram

```mermaid
erDiagram
  agents ||--o{ metric_samples : records
  agents ||--o{ metric_samples_hourly : rolls_up
  agents ||--o{ alert_thresholds : overrides
  agents ||--o{ alert_conditions : tracks
  agents ||--o{ config_snapshots : observes
  agents ||--o{ incidents : generates
  incidents ||--o{ evidence : has
  incidents ||--o{ investigations : undergoes
  incidents ||--o| incident_memory : resolves_to
  incidents ||--o{ incident_memory_sources : contributes_to
  incident_memory ||--o{ incident_memory_sources : has
  incident_memory ||--o{ incident_memory : merges_into
  incidents ||--o{ alert_conditions : links
  incidents ||--o{ incident_change_links : curates
  agents ||--o{ change_events : records
  change_events ||--o{ incident_change_links : targeted_by
  config_snapshots ||--o{ incident_change_links : targeted_by
  privacy_settings : singleton_consent_row
  ai_providers ||--o{ incident_memory : embeds
  agents ||--o{ ai_chat_threads : scopes
  incidents ||--o{ ai_chat_threads : scopes
  ai_providers ||--o{ ai_chat_threads : uses
  ai_chat_threads ||--o{ ai_chat_messages : contains
  agents { uuid id PK; text hostname; text token_hash; int protocol_version; text[] capabilities; timestamptz last_seen_at }
  metric_samples { bigint id PK; uuid agent_id FK; timestamptz sampled_at; float cpu_percent; float memory_percent; float disk_percent }
  metric_samples_hourly { uuid agent_id PK; timestamptz hour PK; int sample_count; float cpu_min; float cpu_max; float cpu_avg; bigint network_rx_bytes }
  alert_thresholds { uuid agent_id PK; float cpu_percent; float memory_percent; float disk_percent }
  alert_conditions { uuid agent_id PK; text metric PK; text state; int consecutive; timestamptz cooldown_until; uuid incident_id FK }
  config_snapshots { uuid id PK; uuid agent_id FK; text file_path; text checksum_sha256; uuid previous_snapshot_id FK; text diff_status; text unavailable_reason; text content_format; text content_redacted; bool content_truncated; int redaction_count; jsonb semantic_diff_json; text diff_summary; uuid incident_id FK; timestamptz captured_at }
  incidents { uuid id PK; uuid agent_id FK; text title; text category; text status; text resolution }
  evidence { uuid id PK; uuid incident_id FK; text source; text content; jsonb redaction_summary; jsonb sanitization_summary }
  privacy_settings { int id PK (=1); bool ai_egress_consent_granted; text consent_version; timestamptz consented_at; text consented_by; bool redact_pii; timestamptz updated_at }
  investigations { uuid id PK; uuid incident_id FK; uuid provider_id FK; text provider_name; text provider_protocol; text provider_model; text status; jsonb result_json; jsonb retrieved_memories_json }
  ai_providers ||--o{ investigations : snapshots
  ai_providers { uuid id PK; text protocol; int revision; text api_key_ciphertext; uuid last_test_id; text last_test_status }
  incident_memory { uuid id PK; uuid incident_id FK; text summary; text resolution; text content_fingerprint; uuid canonical_memory_id FK self; int occurrence_count; timestamptz last_confirmed_at; float8[] embedding_values; int embedding_dimensions; text embedding_model; uuid embedding_provider_id FK; timestamptz embedded_at; bool embedding_consent }
  incident_memory_sources { uuid memory_id PK FK; uuid incident_id PK FK; uuid agent_id FK; text hostname; text category; text incident_title; timestamptz resolved_at }
  change_events { uuid id PK; uuid agent_id FK; text kind; text title; text service_name; text version; text summary; text source; timestamptz occurred_at }
  incident_change_links { uuid id PK; uuid incident_id FK; uuid change_event_id FK; uuid config_snapshot_id FK; text status; text note }
  ai_persona_settings { int id PK (=1); text display_name; text persona_prompt; text fleet_context_md; int max_tool_steps; int revision; text updated_by; timestamptz updated_at }
  ai_skills { uuid id PK; text slug UNIQUE; text title; text description; text[] triggers; text content_md; text[] allowed_tools; text source; bool enabled; int revision; tsvector search_tsv; text updated_by; timestamptz created_at; timestamptz updated_at }
  ai_chat_threads { uuid id PK; uuid host_id FK SET NULL; uuid incident_id FK SET NULL; uuid provider_id FK SET NULL; text model; bool allow_live_agent_checks; text created_by; timestamptz created_at; timestamptz updated_at }
  ai_chat_messages { uuid id PK; uuid thread_id FK CASCADE; text role; text content; jsonb tool_trace_json; jsonb skills_used_json; jsonb citations_json; jsonb usage_json; timestamptz created_at }
```

## Data table contracts

| Table | Purpose | Retention proposal |
|---|---|---|
| `agents` | enrollment identity hash, name, wire protocol version, negotiated capabilities, last contact, `revoked_at`/`last_rotated_at` credential lifecycle (migration 016) | until deletion |
| `sessions` | server-side admin session lifecycle (migration 016): `session_hash` (SHA-256 of the signed token, UNIQUE), `csrf_hash`, `created_at`, `last_seen_at`, `expires_at`, `revoked_at`, `user_agent`, `ip`; revoked/expired/idle rows are rejected at request time | until revoked + audit retention |
| `enrollment_tokens` | one-time SHA256 token + TTL/used flag | worker deletes spent/expired rows after 24h |
| `metric_samples` | 15s telemetry samples per host | raw window `METRIC_RAW_RETENTION_HOURS` (default 168 = 7d), then rolled up and deleted by the worker |
| `config_snapshots` | allowlisted file hash history, plus opt-in redacted snapshots, semantic diffs and drift incident links (migration 012) | 90d or per-policy |
| `incidents` | incident lifecycle & human resolution | until archive |
| `evidence` | bounded diagnostic output, always sanitized (ANSI/control/NUL stripped, per-tool minimized) and redacted, with `redaction_summary` JSONB (per-category counts, never raw matched values; migration 017) and `sanitization_summary` JSONB (non-secret sanitization/minimization counters; migration 022) | `EVIDENCE_RETENTION_DAYS` (default 90, clamped 7..3650) — never pruned while the incident is unresolved or a `queued`/`running` investigation exists (migration 022) |
| `security_events` | measured IDS/security signals (migration 025): nullable `agent_id` (SET NULL; null = Hub-originated `hub_auth` events), CHECK-constrained `source`/`category`/`severity`, bounded `rule_name`/`summary`, `src_ip`, `event_count`/`window_seconds`, flat `details` JSONB, `redaction_summary` JSONB, `incident_id` (SET NULL) when escalated, human triage columns `triage_status`/`triaged_at`/`triaged_by`/`triage_note` (migration 027), `observed_at`/`created_at`; indexes on `(observed_at DESC)`, `(agent_id, observed_at DESC)`, `(severity, observed_at DESC)`, `(source, category, observed_at DESC)`, `(incident_id)`, `(triage_status, observed_at DESC)` (027) | `SECURITY_EVENT_RETENTION_DAYS` (default 30, clamped 7..3650) — never pruned while the linked incident is unresolved |
| `privacy_settings` | singleton workspace privacy consent row (`id=1`): `ai_egress_consent_granted` (default FALSE — external AI egress fails closed without it), `consent_version`, `consented_at`, `consented_by`, `redact_pii`, `updated_at` (migration 017); grant/revoke audited as `privacy.consent_granted`/`privacy.consent_revoked`, blocked egress as `privacy.egress_blocked` | until changed; audited |
| `ai_providers` | connection metadata, encrypted key, one bounded asynchronous test slot | credential deleted with connection; no test history table |
| `investigations` | immutable non-secret provider snapshot, status, validated JSON, safe error | 90d |
| `incident_memory` | canonical, deduplicated human-confirmed resolution (`canonical_memory_id IS NULL` = active canonical; non-NULL = merged into that memory) | opt-in long term |
| `incident_memory_sources` | multi-incident provenance for each memory: contributing incident, agent/hostname, category, title, resolved_at | cascades with memory/incident |
| `audit_events` | important admin actions | 90d, tamper protection later |
| `host_systemd_reports` | latest systemd report per host, including nullable opted-in `unit` and `state` (migration 018) | replaced on a newer report, cascade on host deletion; no history |
| `host_services` | workload inventory rows (`source='agent_workloads'` only) | replaced by the latest inventory scan, cascade on host deletion; no history |
| `metric_samples_hourly` | hourly rollups (count, min/max/avg per resource, last network counters) | `METRIC_ROLLUP_RETENTION_DAYS` (default 90d), deleted by the worker |
| `rate_limit_windows` | shared fixed-window rate-limit counters `(bucket_key, window_start)` with atomic upsert hits; all Hub replicas enforce one login/enroll/admin-write quota (migration 021; `RATE_LIMIT_STORE=memory` opts out to per-process) | rows older than 1 day deleted by the worker in bounded batches |
| `agent_replay_seen` | consumed agent frame msgIds `(agent_id, msg_id)` with `expires_at` TTL, deduplicated cross-replica via `ON CONFLICT DO NOTHING` (migration 021) | rows past `expires_at` (default TTL 10 min) deleted by the worker in bounded batches |
| `agent_transport_sessions` | one row per upgraded agent WebSocket: `session_id`, `agent_id`, `hub_instance`, `created_at`, `expires_at` (max transport TTL), `closed_at` (migration 021) | closed rows and rows expired >1 day deleted by the worker in bounded batches |
| `alert_thresholds` | per-host alert limit overrides (null = environment default) | until host deletion or reset; changes audited |
| `alert_conditions` | persisted per-metric condition state (ok/breaching/breached/cooldown, streak, cooldown, incident link) | until host deletion; survives Hub restarts |
| `endpoint_monitors` | admin-configured HTTP monitor: target, expected status, server-side `probe_location`, `enabled`, per-monitor `check_interval_seconds`, latest `last_*` result | until deletion; cascade |
| `endpoint_monitor_runs` | one persisted probe execution: named `probe_location`, status/HTTP status/latency/error, `started_at`/`finished_at` source timestamps | bounded to 200 rows per monitor, pruned per insert; cascade on monitor deletion |
| `change_events` | operator/agent-recorded change on one host: kind (`deployment|config_change|service_restart|maintenance`), title, optional service/version/summary, source, `occurred_at` | until deletion; cascade on host deletion |
| `incident_change_links` | one manual link or dismissal of a change event XOR config snapshot to an incident (CHECK exactly one target; partial unique per target) | until deletion; cascade on incident/target deletion |
| `notification_channels` | outbound alert channel (migration 020): `name`, `kind` (`webhook|slack|discord`), `enabled`, `target_ciphertext` (AES-256-GCM envelope of the webhook URL, AAD-bound to the channel id), `target_host` (non-secret display hostname), `event_types` (1–8 of `threshold_breach|config_drift|endpoint_down|incident_created|channel_test|security_alert`), `last_test_status/at/error_code` | until deletion; max 25 channels; mutations audited with host label only |
| `notification_deliveries` | durable outbound queue row (migration 020, `event_type` CHECK extended with `security_alert` by migration 026): `channel_id` FK cascade, nullable `incident_id` FK SET NULL, `event_type`, `dedup_key`, redacted `payload_summary` (≤1000), `status` (`pending|running|sent|failed`), `attempts`/`max_attempts`, `lease_owner`/`lease_expires_at`/`next_attempt_at` (Worker SKIP LOCKED leases + backoff), `last_http_status`/`last_error_code`, `sent_at`; partial unique `(channel_id,dedup_key)` while pending/running/sent gives bounded dedup/cooldown | until channel deletion (cascade); transitions audited as `notification.sent|requeued|failed` (non-secret) |
| `ai_persona_settings` | singleton AI Assistant persona row (`id=1`, migration 023): `display_name`, `persona_prompt` (operator-authored system prompt), `fleet_context_md`, `max_tool_steps` (1–6, default 4), `revision`, `updated_by`, `updated_at`; seeded once, every update bumps `revision` and is audited as `assistant.persona_updated` with non-secret metadata only | until changed; audited |
| `ai_skills` | assistant skill registry (migration 023): unique `slug`, `title`, `description`, `triggers[]`, `content_md` playbook, `allowed_tools[]` (must be a subset of the read-only chat tool allowlist — never a shell), `source` (`builtin|custom`), `enabled`, `revision`, generated `search_tsv` (simple config over slug/title/description/content_md) with GIN index; five read-only builtin playbooks seeded by slug; mutations audited as `assistant.skill_created|updated|deleted`; builtin rows are protected (slug/source immutable, not deletable) | until deletion (custom); builtins seeded idempotently |
| `ai_chat_threads` | assistant chat thread (migration 023): `title`, optional `host_id` (FK `agents`, SET NULL — hosts are enrolled agents), `incident_id`/`provider_id` (FK SET NULL), `model`, `allow_live_agent_checks` (default FALSE — live agent diagnostic checks stay opt-in), `created_by`, timestamps | until deletion; host/incident/provider deletion nulls the reference |
| `ai_chat_messages` | one chat message per row (migration 023): `thread_id` FK CASCADE, `role` (`user|assistant`), `content`, plus JSONB `tool_trace_json`/`skills_used_json`/`citations_json`/`usage_json`; indexes `(thread_id, created_at)` (023, oldest-first reads) and `(thread_id, created_at DESC, id DESC)` (024, newest-first history window) | cascades with thread |

## SQL invariants

- Incident `status`: `open | resolved`.
- Investigation `status`: `queued | running | completed | failed`.
- Agent secret: only SHA-256 of random 256-bit bearer credential in DB. Enrollment token: same.
- Agent ID and incident ID generated server-side with UUID.
- `incident_memory.incident_id` unique: one memory row per incident; repeat root causes merge into a shared canonical row and stay traceable via `incident_memory_sources` (see migration 015).
- All timestamps are TIMESTAMPTZ UTC; display in client locale.
- Evidence IDs are generated by DB and validated against LLM citations.
- Provider create/import serialize the 100-connection limit under advisory lock `73460713`; mutation/queue/claim use provider row locks.
- Every real configuration change, including key replacement, increments positive revision; queued jobs/tests carry their captured revision and explicit model.
- Investigation snapshots include name/protocol/base URL/model/revision, never key/ciphertext. `provider_id` is nullable with `ON DELETE SET NULL`; report snapshots survive rename/delete.
- Migration 002 backfills legacy brand names/protocols, leaves unrecorded model/base URL null and preserves terminal results/errors/timestamps. Legacy queued/running jobs become failed with a migration notice. Old binaries must be stopped before dropping the old `provider` column.
- `last_test_*` columns retain one slot per connection, including model/revision and 90-second expiry. Conditional result writes and audits cannot overwrite replaced/expired slots.
- Migration 004 adds the systemd report status, source timestamp and socket session ID on `host_systemd_reports`. Migration 018 adds nullable `unit` and `state` on that report, checked with the same unit pattern and state enum an observed report already uses. `systemd_status` writes those columns and does not insert `host_services`. An observed report with both unit and state is what `GET /api/hosts/:id/services` returns as `source='agent_systemd'`; a disabled, unsupported, or unavailable report stores no measured state, so `service` is null. Read-time freshness does not mutate rows. `demo_fixture` rows are not read as that observation.
- Migration 005 adds `alert_thresholds` (per-host overrides, CHECK 0-100 or NULL), `alert_conditions` (state machine `ok|breaching|breached|cooldown`, `consecutive`, `cooldown_until`, nullable incident FK) and the `agents.protocol_version`/`agents.capabilities` columns recorded at enrollment/hello. Threshold changes reset that host's condition rows; threshold mutations are audited.
- Migration 006 adds `metric_samples_hourly` and a `sampled_at` index on `metric_samples` for retention scans.
- Migration 007 adds `host_workload_reports` and optional `cpu_percent`/`memory_bytes` columns on `host_services` for opt-in bounded Docker/systemd workload inventory (`source='agent_workloads'`).
- Migration 008 adds `enabled` and `check_interval_seconds` (15–86400 s, default 60) to `endpoint_monitors` and creates `endpoint_monitor_runs` with a named `probe_location` and `started_at`/`finished_at` source timestamps per probe execution. Runs cascade on monitor deletion; retention is bounded to 200 rows per monitor, pruned in the same transaction as each insert. The Worker scheduler claims at most 8 due enabled monitors per tick with `FOR UPDATE SKIP LOCKED`; run counts read via `monitor_id`-scoped LATERAL aggregates, never fleet-wide. Audit events for monitor mutations never contain the target URL.
- Migration 010 adds investigation reliability columns to `investigations`: `lease_expires_at`, `worker_id`, `attempts` (default 0), `max_attempts` (default 3), `next_retry_at` and `dedupe_key`. A partial unique index allows at most one active (`queued`/`running`) investigation per `dedupe_key`, so terminal rows can always be re-investigated; claim and lease-recovery partial indexes serve worker polling. Lease expiries are audited as `investigation.lease_expired` with only non-secret fields (incident id, worker id, attempts, outcome).
- Migration 012 extends `config_snapshots` backwards-compatibly for the drift timeline: `previous_snapshot_id` (self FK, `ON DELETE SET NULL`), `diff_status` (`hash_only`|`diff_available`|`unavailable`, default `hash_only`), `unavailable_reason`, `content_format`, `content_redacted` (always redacted; never raw file bytes), `content_truncated`, `redaction_count` (default 0, CHECK >= 0), `semantic_diff_json` (JSONB, redacted + bounded), `diff_summary` and `incident_id` (FK to `incidents`, `ON DELETE SET NULL`), plus `captured_at DESC` and `(agent_id, captured_at DESC)` indexes for timeline queries. Existing hash-only rows keep `diff_status='hash_only'` and remain valid; a `config_snapshot` frame whose checksum matches the latest telemetry-inserted row enriches that row instead of duplicating it.
- Migration 013 adds `change_events` (per-host recorded changes with `kind` CHECK, `source` default `operator`, `occurred_at`, index `(agent_id, occurred_at DESC)`) and `incident_change_links` (incident + exactly one of `change_event_id`/`config_snapshot_id`, `status` `linked|dismissed`, partial unique indexes per target). Links are operator curation only — they never record a causation claim. The migration reads only standard columns from 001 (`agents`, `incidents`, `config_snapshots`), so it applies cleanly on top of 011 and after 012.
- Migration 014 adds hybrid-retrieval embedding columns to `incident_memory`: `embedding_values DOUBLE PRECISION[]` (always persisted, so hybrid retrieval works on plain PostgreSQL 16 via an exact bounded cosine-similarity fallback), `embedding_dimensions`, `embedding_model`, `embedding_provider_id UUID REFERENCES ai_providers(id) ON DELETE SET NULL`, `embedded_at` and `embedding_consent BOOLEAN NOT NULL DEFAULT FALSE` (opt-in). When `pg_available_extensions` contains `'vector'` (e.g. `pgvector/pgvector:pg16`, but NOT plain `postgres:16-alpine`) the migration also runs `CREATE EXTENSION IF NOT EXISTS vector` and adds a nullable `embedding_vector vector` column used for native `<=>` cosine-distance queries. Partial indexes serve the pending-embedding scan (`embedding_consent AND embedded_at IS NULL`) and the embedded-rows retrieval scan (`embedding_values IS NOT NULL`).

- Migration 015 adds memory deduplication/provenance: `incident_memory.content_fingerprint` (SHA-256 over redacted, normalized summary+resolution), `canonical_memory_id` (self-FK, NULL = canonical active memory, `ON DELETE SET NULL`), `occurrence_count` (>= 1, default 1) and `last_confirmed_at` on `incident_memory`, plus the `incident_memory_sources` provenance table (`PRIMARY KEY (memory_id, incident_id)`, cascades, incident-indexed) backfilled from existing rows, and `investigations.retrieved_memories_json` (bounded `InvestigationMemoryAttribution[]` snapshot). Partial indexes cover canonical fingerprint lookups and merged-row scans. Resolve-time dedup matches an exact fingerprint or a near-duplicate (token Jaccard on the resolution >= 0.85) among recent canonical memories; merges move all source rows and recompute the target's `occurrence_count`/`last_confirmed_at` from distinct sources. Only columns from 001..011 are referenced, so 015 applies on top of 011 and after 012..014.
- Migration 016 adds the server-side admin session lifecycle and agent credential lifecycle: the `sessions` table (`session_hash` UNIQUE — SHA-256 hex of the full signed session token, never the raw token — plus `csrf_hash`, `created_at`, `last_seen_at`, `expires_at`, `revoked_at`, `user_agent`, `ip`; partial indexes on active rows by `session_hash` and `expires_at`) and `agents.revoked_at` / `agents.last_rotated_at` with a partial index on revoked agents. Request-time validation rejects rows that are revoked, past `expires_at`, or idle beyond `SESSION_IDLE_TIMEOUT_SECONDS` (checked against `last_seen_at`), so replayed cookies fail with 401 even with a valid signature. `DELETE /api/auth/sessions/:id`, logout and logout-all set `revoked_at`; the session hash is never returned by the list endpoint.
- Migration 017 adds the workspace privacy consent singleton `privacy_settings` (`id INTEGER PRIMARY KEY CHECK (id = 1)`, seeded once with `ai_egress_consent_granted = FALSE`) and `evidence.redaction_summary JSONB` (structured per-category redaction counts stored at ingestion; never raw matched values). Hub/Worker enforce the consent gate fail-closed against this row (investigations and provider tests require `ai_egress_consent_granted = TRUE`); `redact_pii = TRUE` additionally enables email/IP redaction in the pipeline. Only columns from 001..015 are referenced, so 017 applies cleanly on top of 015 and after 016.
- Migration 018 adds nullable `unit` and `state` on `host_systemd_reports`. `unit` is null or a literal `.service` name; `state` is null or `running|stopped|failed|unknown`. `systemd_status` stores the opted-in unit there and does not insert `host_services`. Workload inventory remains the only writer of `host_services` (`source='agent_workloads'`). The migration does not drop `host_services`.
- Migration 022 (`022_evidence_retention_guard.sql`; 020/021 are reserved by other PRs) adds `evidence.sanitization_summary JSONB` (CHECK object-or-null; non-secret sanitization/minimization counters only — ANSI escapes/control chars/NUL removed, lines/bytes before-after, truncation flag, tool name) and the retention-guard indexes: `idx_evidence_created_at` on `evidence(created_at)`, partial `idx_incidents_unresolved` on `incidents(id) WHERE status <> 'resolved'` and partial `idx_investigations_active` on `investigations(incident_id) WHERE status IN ('queued','running')`. The Worker's evidence retention DELETE uses them to never prune evidence of an unresolved incident or an active investigation.
- Migration 023 (`023_ai_assistant_skills_chat.sql`) adds the Phase 1 AI Assistant foundation: the `ai_persona_settings` singleton (`id INTEGER PRIMARY KEY CHECK (id = 1)`, seeded once with `ON CONFLICT (id) DO NOTHING`; `max_tool_steps` CHECK 1–6), `ai_skills` (unique `slug`, `source` CHECK `builtin|custom`, generated `search_tsv` over slug+title+description+content_md with GIN index `idx_ai_skills_search_tsv`, five builtin read-only playbooks seeded with `ON CONFLICT (slug) DO NOTHING`), `ai_chat_threads` (`host_id` FK to `agents` — hosts are enrolled agents — `incident_id`, `provider_id`, all `ON DELETE SET NULL`; `allow_live_agent_checks` default FALSE) and `ai_chat_messages` (role CHECK `user|assistant`, JSONB tool/skills/citations/usage trace columns, index `(thread_id, created_at)`). All statements are separated by `-- statement-breakpoint` for `tools/migrate.ts`.
- Migration 024 (`024_ai_chat_messages_desc_index.sql`) adds the descending composite index `idx_ai_chat_messages_thread_created_desc` on `ai_chat_messages(thread_id, created_at DESC, id DESC)` so the chat history window query (`ORDER BY created_at DESC, id DESC` per thread, used by `loadHistoryWindow` in `apps/hub/src/chat.ts`) is a single backward index scan. The ascending index from 023 is kept for oldest-first reads. Read-only change; no rows are touched.
- Migration 025 (`025_security_events.sql`) adds the Stage 1 IDS & security monitoring table `security_events` (see the table above). `agent_id` is nullable because Hub-originated events (`source='hub_auth'`: failed admin logins, login rate-limit trips, invalid enrollment tokens, failed/revoked agent WS auth) have no host; agent-originated sources are CHECK-constrained to `agent_port_drift|agent_fim|ids_fail2ban|ids_crowdsec` so agents can never spoof `hub_auth` at the schema level either. `incidents.agent_id` remains NOT NULL (001), so auto-escalation only creates incidents for host-scoped events; Hub-level events stay queryable via `/api/security/events` and `/api/security/summary`. The Worker's operational retention pass prunes rows older than `SECURITY_EVENT_RETENTION_DAYS` (default 30, clamped 7..3650) except rows linked to an unresolved incident.
- Migration 026 (`026_security_notifications_and_skill.sql`) adds security alert notifications and the builtin security-triage skill: it re-creates the `notification_deliveries_event_type_check` CHECK to also allow `security_alert` (dropped and re-added in the same migration transaction), backfills `security_alert` onto existing channels that already subscribe to `incident_created` (those channels previously received host-scoped security incidents), and seeds the protected builtin `ai_skills` row `slug='security-triage'` (`source='builtin'`, `ON CONFLICT (slug) DO NOTHING`) whose `allowed_tools` are limited to the read-only set `list_security_events`, `get_security_summary`, `list_hosts`, `get_incident_detail`, `list_active_alerts`, `get_recent_drift`, with playbook guidance that keeps measured security signals distinct from AI hypotheses and human-confirmed resolutions. It creates no tables and touches no telemetry or signal tables.
- Migration 027 (`027_security_event_triage.sql`) adds the human triage workflow columns to `security_events`: `triage_status TEXT NOT NULL DEFAULT 'open' CHECK (triage_status IN ('open','acknowledged','dismissed'))`, `triaged_at TIMESTAMPTZ`, `triaged_by TEXT`, and `triage_note TEXT CHECK (triage_note IS NULL OR char_length(triage_note) <= 500)`, plus the index `idx_security_events_triage_observed ON security_events(triage_status, observed_at DESC)`. Triage state is a human review annotation kept strictly distinct from the measured signal (severity/source/category are untouched) and from escalated incidents (`incident_id`). Acknowledging/dismissing stamps `triaged_at`/`triaged_by`; reopening to `open` clears them back to NULL. The note is sanitized and redacted per workspace privacy settings before storage; `audit_events` records only `{eventId, previousStatus, status, hasNote}` — never the raw note content.

## Hybrid full-text + vector retrieval over canonical memories (implemented)

```sql
-- FTS leg (always runs, bounded; canonical rows only):
SELECT id, incident_id, summary, resolution, created_at, embedding_model,
       occurrence_count, last_confirmed_at, content_fingerprint,
       ts_rank_cd(to_tsvector('simple', summary || ' ' || resolution),
                  plainto_tsquery('simple', $1)) AS fts_score
FROM incident_memory
WHERE canonical_memory_id IS NULL
  AND to_tsvector('simple', summary || ' ' || resolution) @@ plainto_tsquery('simple', $1)
ORDER BY fts_score DESC, created_at DESC, id ASC LIMIT 50;

-- Vector leg when pgvector is present ($2 is the query vector literal; canonical rows only):
SELECT id, occurrence_count, last_confirmed_at,
       1 - (embedding_vector <=> $2::vector) AS vector_score
FROM incident_memory
WHERE canonical_memory_id IS NULL
  AND embedding_vector IS NOT NULL AND embedding_dimensions = $3
  AND 1 - (embedding_vector <=> $2::vector) >= 0.2
ORDER BY embedding_vector <=> $2::vector LIMIT 50;
-- Otherwise the same candidates come from `embedding_values` with exact cosine
-- similarity computed in the app (bounded candidate set, matching dimensions).
```

Both legs are fused with Reciprocal Rank Fusion (k=60) in `packages/ai/src/memory-retrieval.ts`; results are tagged `retrieval_method: "fts" | "hybrid_rrf"` with `fts_score`, `vector_score`, `hybrid_score` and `embedding_model`, plus the dedup provenance (`occurrence_count`, `last_confirmed_at`, `content_fingerprint`, `sources[]` from `incident_memory_sources`). `searchIncidentMemories` (apps/hub, reused by the Worker) implements this; `GET /api/memory` returns the backwards-compatible array with all of these per-record fields, and merged (non-canonical) rows are never returned.

Only canonical memories are retrieved or embedded: exact/near-duplicate candidates are deduplicated (fingerprint + token Jaccard >= 0.85) before the LLM call, the Worker embeds only rows with `canonical_memory_id IS NULL AND embedding_consent = TRUE AND embedded_at IS NULL`, and the bounded attribution snapshot is persisted on the investigation row.

Limitations: exact-token FTS alone misses synonyms and root-cause paraphrases (measured: FTS-only Recall@5 0.375 vs hybrid 1.0 on the repeat-incident eval corpus, see `tests/memory-retrieval.eval.test.ts`). Embeddings are opt-in per memory row (`embedding_consent`) and only ever cover redacted human-confirmed `summary + resolution`; Anthropic reasoning models do not imply an Anthropic embedding service, so Anthropic-only deployments use FTS-only retrieval.

## Retention and downsampling (implemented)

The Worker runs `runMetricRetention` on every poll, bounded to at most one 6-hour window per call:

1. Delete `metric_samples_hourly` rows older than `METRIC_ROLLUP_RETENTION_DAYS` (default 90).
2. Delete spent/expired `enrollment_tokens` older than 24 hours.
3. Roll up raw samples that left the raw window (`METRIC_RAW_RETENTION_HOURS`, default 168) into `metric_samples_hourly` (per agent and hour: count, min/max/avg per resource, last network counters) and delete the raw rows in the same transaction. Insert and delete are atomic, so a crash can never lose or double-count a window.

Historical reads: `GET /api/hosts/:id/metrics?from=&to=&resolution=hourly` serves rollups; `resolution=auto` picks hourly once the span exceeds the raw window. Evidence retention (implemented, migration 022): `runOperationalRetention` also deletes `evidence` rows older than `EVIDENCE_RETENTION_DAYS` (default 90, clamped 7..3650) **except** rows whose incident is still unresolved (`incidents.status <> 'resolved'`) or that have a `queued`/`running` investigation — evidence tied to an open investigation is never pruned. Still planned: daily partitioning by `sampled_at` or a time-series store if measured need arises, and a backup/restore drill.

## Query budgets

Hub limits: 100 hosts, 100 recent incidents, 120 samples/host, 50 evidence items, 10 investigations, 20 memories. Make pagination and query-key indexes part of a future scale milestone.
