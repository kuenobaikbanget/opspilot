# API & Agent Protocol (starter contract)

Hub API root: `http://localhost:3001` in local dev; Web uses the Next.js `/api` rewrite. JSON endpoints require **admin HttpOnly cookie** (unless `DISABLE_AUTH=true` in non-production; refused at startup in production, with `ALLOWED_ORIGIN` still enforced), except agent enrollment, WebSocket agent connect, and `/healthz`.

## Request hardening (rate limits, Origin, CSRF)

- **Rate limits** (per client IP; `429 {"error":"Too many requests","code":"rate_limited"}` with a `Retry-After` header when exhausted): `POST /api/auth/login` (default 5 / 5 min), `POST /api/agents/enroll` and `POST /api/agents/enrollment-token` (default 10 / 10 min), all other state-changing admin routes (default 600 / min). Tunable via `RATE_LIMIT_LOGIN_MAX`, `RATE_LIMIT_LOGIN_WINDOW_MS`, `RATE_LIMIT_ENROLL_MAX`, `RATE_LIMIT_ENROLL_WINDOW_MS`, `RATE_LIMIT_ADMIN_MAX`, `RATE_LIMIT_ADMIN_WINDOW_MS`. The default store is shared PostgreSQL fixed-window counters (migration `021_shared_ratelimit_and_replay.sql`, `rate_limit_windows`, with the previous window weighted for a sliding estimate), so multiple Hub replicas enforce one quota; `RATE_LIMIT_STORE=memory` forces the per-process sliding-window store (unit tests/dev).
- **Origin check**: every `POST`/`PUT`/`PATCH`/`DELETE` with an `Origin` header must match `ALLOWED_ORIGIN` exactly, else `403 forbidden_origin`. Agent enrollment and agent WebSocket connect additionally reject any `Origin` header outright.
- **CSRF**: every state-changing cookie-authenticated admin request must echo the session-bound CSRF token in the `x-opspilot-csrf` header, else `403 csrf_required`. Login sets two cookies: `opspilot_session` (HttpOnly, SameSite=Strict) and `opspilot_csrf` (JS-readable double-submit cookie, SameSite=Strict). The hub stores only SHA-256 hashes of both and compares the header hash to the session row in constant time. Bearer-authenticated agent endpoints and `POST /api/auth/login` are exempt from the token check (login is still Origin-checked).
- **Session lifecycle**: sessions are tracked server-side in PostgreSQL (`sessions` table keyed by hashed token). Absolute expiry defaults to 8h (`SESSION_MAX_AGE_SECONDS`), idle timeout to 1h (`SESSION_IDLE_TIMEOUT_SECONDS`, enforced via `last_seen_at`). Logout, revocation, or expiry immediately rejects a replayed cookie with `401`, even when its signature and `exp` claim are still valid. `last_seen_at` is refreshed at most once per 30 s per session by a conditional `UPDATE` guarded by the row itself, so any number of Hub replicas share the throttle with no per-process state.

## Admin HTTP routes

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/auth/login` | `{"password":"..."}` | `200` sets `opspilot_session` + `opspilot_csrf` cookies and creates a `sessions` row |
| POST | `/api/auth/logout` | none | `200` revokes the current session server-side and clears both cookies |
| POST | `/api/auth/logout-all` | none | `200 {ok,revoked}`; revokes every other live session |
| GET | `/api/auth/me` | none | role, auth status, and `authDisabled` flag |
| GET | `/api/auth/sessions` | none | `{sessions:[{id,created_at,last_seen_at,expires_at,revoked_at,user_agent,ip,current}]}` newest first, max 100; session hashes are never returned |
| DELETE | `/api/auth/sessions/:id` | none | `200 {ok:true}` revokes that session (its cookie is rejected immediately); `400` invalid id, `404` unknown/already revoked; audited as `session.revoked` |
| POST | `/api/agents/enrollment-token` | `{}` | `{token, expiresInSeconds}`; show once |
| POST | `/api/agents/:id/revoke` | none | `200 {ok,agentId,revoked:true}`; marks the agent revoked, closes its active WebSocket (close code `4003`), rejects all future HTTP/WS auth from it, audits `agent.revoked`; `400` invalid id, `404` unknown/already revoked |
| POST | `/api/agents/:id/rotate` | none | `200 {ok,agentId,agentSecret}` — new secret returned **once**; immediate swap (`token_hash` replaced, `last_rotated_at` set), stale WebSocket closed (close code `4002`), audited as `agent.rotated`; a revoked agent stays revoked; `400` invalid id, `404` unknown |
| GET | `/api/agents/install-config` | none | `AgentInstallConfig` or `503 {"error":"Agent installation is not configured"}` |
| GET | `/api/hosts` | none | `{hosts,total,online,limit,offset,has_more,observed_at,stale_after_seconds,thresholds}` — optional `?limit=1..200`, `?offset>=0`, `?q=` (≤100 chars, literal substring match); each host includes `protocol_version`, negotiated `capabilities`, `revoked_at`, and `last_rotated_at` |
| DELETE | `/api/hosts/:id` | none | `200 {ok:true,id}` behind admin auth, CSRF, and exact `ALLOWED_ORIGIN` (`403 forbidden_origin`); closes any active agent WebSocket (code `4003`), deletes the agent row (cascading dependent rows), and audits `host.deleted`; `400` invalid id, `404` unknown host |
| GET | `/api/hosts/:id/metrics` | none | last ≤120 raw samples descending; optional `from`/`to` (ISO, ≤366d span), `resolution=auto|raw|hourly` (auto uses hourly rollups beyond the raw retention window), `limit=1..2000`; 400 invalid params/ID, 404 unknown host |
| GET | `/api/hosts/:id/thresholds` | none | `{thresholds,conditions,defaults,overridden}` — effective per-host limits, persisted alert condition state, workspace defaults, and whether a host override row exists; 400/404 as above |
| PUT | `/api/hosts/:id/thresholds` | `{cpu_percent?,memory_percent?,disk_percent?}` each null or 0-100 | `200 {thresholds}`; resets that host's condition state; audited |
| DELETE | `/api/hosts/:id/thresholds` | none | `200 {thresholds}` back to environment defaults; audited |
| GET | `/api/hosts/:id/services` | none | selected-host `HostSystemdStatus`; 400 invalid ID, 404 unknown host |
| GET | `/api/hosts/:id/workloads` | none | host-scoped `HostWorkloads`; 400 invalid ID, 404 unknown host |
| GET | `/api/workloads` | none | fleet `WorkloadList`; totals/counts cover the whole fleet, not the capped page |
| GET | `/api/services` | none | `{endpoints: EndpointMonitor[]}` with per-monitor `run_counts` |
| POST | `/api/endpoints` | `{name,targetUrl,expectedStatus?,agentId?,serviceName?,checkIntervalSeconds?,enabled?}` | `201 {endpoint}`; `400 invalid_request`/`invalid_target` (SSRF policy), 404 unknown host |
| PATCH | `/api/endpoints/:id` | subset of create fields, at least one | `200 {endpoint}`; same validation; audits `endpoint.updated` |
| DELETE | `/api/endpoints/:id` | none | `200 {ok:true}`; run history cascades; audits `endpoint.deleted` |
| POST | `/api/endpoints/:id/check` | none | `200 {endpoint}` after a bounded server-side probe; persists a run; audits `endpoint.probe` |
| GET | `/api/endpoints/:id/runs` | none | `{runs: EndpointMonitorRun[], limit: 50}` newest first |
| GET | `/api/ai/providers` | none | `{providers: AiProvider[], encryptionConfigured: boolean}` |
| POST | `/api/ai/providers` | `{name,protocol,baseUrl,apiKey,defaultModel,enabled}` | `201 {provider}` |
| PATCH | `/api/ai/providers/:id` | subset of create fields, at least one | `200 {provider}` |
| DELETE | `/api/ai/providers/:id` | none | `200 {ok:true}`; reports preserved |
| POST | `/api/ai/providers/:id/test` | `{}` | `202 {id,providerId,status:"queued"}`; `403 {code:"privacy_consent_required"}` without egress consent |
| GET | `/api/incidents` | none | newest incidents (`?limit=1..200`, default `100`; `?offset>=0`); `400 invalid_request` on bad query params |
| GET | `/api/security/events` | none | `{events,total,limit,offset}` newest first; optional filters `agentId` (UUID), `scope=hub\|host` (`hub` = `agent_id IS NULL`, `host` = `agent_id IS NOT NULL`; `scope=hub` + `agentId` is rejected), `severity`, `source`, `category`, `triageStatus=open\|acknowledged\|dismissed`, `srcIp` (plain IPv4/IPv6), `q` (1..120 char case-insensitive `rule_name` ILIKE search, `%`/`_` escaped literal), `escalated=true\|false`, `limit=1..200` (default 50), `offset>=0`; `400 invalid_request` on bad params; admin session required (401 unauthenticated) |
| GET | `/api/security/events/:id` | none | `{event: SecurityEventRecord}` single measured security event by UUID; `400` invalid id, `404` unknown id; admin session required |
| GET | `/api/security/summary` | none | `{window_hours,total,escalated,by_severity,by_source,by_triage,top_categories}` over the trailing `?hours=1..720` window (default 24); optional `agentId` (UUID) scopes counts to one host; `400 invalid_request` on bad params |
| POST | `/api/security/events/:id/escalate` | none | `201 {ok,id,incident_id,created:true}` promotes a host-linked event into an incident (bounded redacted evidence, source `security_event`); `200 {ok,id,incident_id,created:false}` when already escalated (idempotent); `400` invalid id or Hub-level event (`agent_id IS NULL` — incidents require an agent), `404` unknown id; admin session + CSRF required |
| POST | `/api/security/events/:id/triage` | `{"status":"open\|acknowledged\|dismissed","note":"optional <=500 chars"}` | `200 {ok,id,triage_status,triaged_at,triaged_by,triage_note}` records a human triage decision atomically (`SELECT ... FOR UPDATE`): acknowledging/dismissing stamps `triaged_at=NOW()`/`triaged_by='admin'`; reopening to `open` clears both to NULL. The optional note is sanitized + redacted per workspace privacy settings before storage. A non-secret `audit_events` row (`security.event_triaged` with `{eventId,previousStatus,status,hasNote}` — never the raw note) is written. Strict body: unknown keys, invalid status, empty/oversized/non-string note → `400`; invalid UUID → `400`; unknown id → `404`; admin session + CSRF required |
| POST | `/api/incidents` | `{"agentId":"uuid","title":"..."}` | `201 {id}` |
| GET | `/api/incidents/:id` | none | `{incident,evidence,investigations}`; each investigation also exposes `attempts,max_attempts,next_retry_at,lease_expires_at` and `retrieved_memories` (bounded `InvestigationMemoryAttribution[]` snapshot persisted by the Worker, `null` for legacy/active rows) |
| POST | `/api/incidents/:id/investigate` | `{"providerId":"uuid","providerRevision":1,"model":"explicit-model"}` | `202 {id,status,deduplicated,liveAgent}`; an active (queued/running) investigation with the same incident+provider+revision+model returns that row with `deduplicated:true`; `403 {code:"privacy_consent_required"}` when workspace egress consent is absent/revoked (nothing is queued, attempt audited) |
| GET | `/api/privacy/consent` | none | `200 {consent: PrivacyConsentSettings}` — `{aiEgressConsentGranted,consentVersion,consentedAt,consentedBy,redactPii,updatedAt}`; absent row reports deny-by-default |
| PUT | `/api/privacy/consent` | `{aiEgressConsentGranted?,redactPii?,consentedBy?}` (at least one; booleans; `consentedBy` 1-120 chars) | `200 {consent}`; audited as `privacy.consent_granted` / `privacy.consent_revoked` / `privacy.settings_updated`; `400 invalid_request`, `403 forbidden_origin` on cross-origin |
| POST | `/api/incidents/:id/resolve` | `{"resolution":"...","embeddingConsent"?:boolean}` | `200 {ok:true,memoryId,deduplicated,occurrenceCount}`; the resolution is redacted, fingerprinted and deduplicated against canonical memories inside one transaction; `embeddingConsent: true` is the strict opt-in (`false` or omitted keeps `embedding_consent = FALSE`; non-boolean values or unknown keys return `400 invalid_request`) |
| GET | `/api/drift` | none | `{entries,limit,observed_at}` drift timeline (newest first); optional `agentId` (uuid), `filePath` (exact absolute path ≤256 chars), `pathContains` (case-insensitive literal substring ≤256 printable chars), `limit` 1..100 (default 100); 400 invalid params |
| GET | `/api/drift/:id` | none | `DriftDetailResponse` with redacted semantic diff; 400 invalid id, 404 unknown id |
| GET | `/api/changes?agentId=&kind=&limit=` | none | `{changes: ChangeEvent[], limit}` newest first, `limit` 1-100 (default 50), `kind` one of `deployment|config_change|service_restart|maintenance`; each row includes the host `hostname` |
| POST | `/api/changes` | `{"agentId":"uuid","kind":"deployment","title":"...","serviceName"?,"version"?,"summary"?,"source"?,"occurredAt"?}` | `201 {change}`; `title`/`summary` redacted server-side before storing; `occurredAt` ISO bounded to ≤5m future / ≤365d past (default NOW()); audited as `change.recorded` with non-secret fields only; 404 unknown host |
| GET | `/api/incidents/:id/timeline?beforeMinutes=&afterMinutes=` | none | `IncidentTimelineResponse` (see below); window defaults 120m before to 30m after `incident.created_at`, `beforeMinutes` 5-1440, `afterMinutes` 0-720 |
| POST | `/api/incidents/:id/changes` | `{"targetType":"change_event|config_snapshot","targetId":"uuid","action":"link|dismiss","note"?}` | `201` new link / `200` upsert `{link}`; target must belong to the same host as the incident (`409 cross_host` otherwise); audited as `incident.change_linked` / `incident.change_dismissed` |
| DELETE | `/api/incidents/:id/changes/:linkId` | none | `200 {ok:true}`; removes a manual link/dismissal; audited as `incident.change_unlinked`; 404 unknown link |
| GET | `/api/memory?q=text` | none | canonical memories only (`canonical_memory_id IS NULL`; merged duplicates are never returned), max 20; each record carries BOTH the dedup provenance (`occurrence_count`, `last_confirmed_at`, `content_fingerprint`, `sources[]` from `incident_memory_sources`) AND the hybrid retrieval metadata (`retrieval_method`, `fts_score`, `vector_score`, `hybrid_score`, `embedding_model`); optional `q` full-text search (vector leg fused via RRF when an embedding is available) |
| GET | `/api/assistant/persona` | none | `200 {persona: AiPersonaSettings}` — `{displayName,personaPrompt,fleetContextMd,maxToolSteps,revision,updatedBy,updatedAt}`; singleton row seeded by migration 023 |
| PUT | `/api/assistant/persona` | `{displayName? (1-80), personaPrompt? (1-4000), fleetContextMd? (0-16000), maxToolSteps? (int 1-6)}` at least one | `200 {persona}`; bumps `revision`, stamps `updated_by`/`updated_at`, audited as `assistant.persona_updated` with non-secret metadata only (changed field names + revision, never the prompt text); `400 invalid_request`, `403 forbidden_origin` on cross-origin |
| GET | `/api/skills?q=&enabled=` | none | `200 {skills: AiSkillSummary[]}` (no `contentMd`) newest first, builtin first; optional `q` (≤100 chars) full-text search over `search_tsv` ranked by `ts_rank_cd` (cover density) then recency, max 100; optional `enabled=true|false`; `400 invalid_request` on a bad `enabled` value |
| GET | `/api/skills/:idOrSlug` | none | `200 {skill: AiSkill}` (full row incl. `contentMd`); lookup by UUID id or slug; `404 skill_not_found` |
| POST | `/api/skills` | `{slug, title, description, contentMd, triggers?, allowedTools?, enabled?}` — `slug` `^[a-z0-9][a-z0-9-]{1,63}$`, `title` 1-120, `description` 1-300, `contentMd` 1-16000, `triggers` ≤20 unique items ≤60 chars, `allowedTools` ≤20 entries and every entry must be in the read-only `CHAT_READ_ONLY_TOOLS` union | `201 {skill}` with `source:"custom"`; `409 skill_slug_exists` on duplicate slug; `400 invalid_request`; audited as `assistant.skill_created` |
| PATCH | `/api/skills/:id` | subset of create fields, at least one | `200 {skill}`; bumps `revision`; builtin skills reject `slug` changes with `403 builtin_skill_protected` (`source` is never a request field); `400/404`; audited as `assistant.skill_updated` |
| DELETE | `/api/skills/:id` | none | `200 {ok:true}`; builtin skills are rejected with `403 builtin_skill_protected`; `404 skill_not_found`; audited as `assistant.skill_deleted` |
| GET | `/api/notifications/channels` | none | `{channels: NotificationChannel[], encryptionConfigured: boolean}` — each channel is `{id,name,kind,enabled,targetHost,eventTypes,lastTestStatus,lastTestAt,lastTestErrorCode,createdAt,updatedAt}`; the stored webhook URL and its ciphertext are never returned |
| POST | `/api/notifications/channels` | `{name,kind,targetUrl,eventTypes,enabled?}` — `kind` one of `webhook|slack|discord`, `eventTypes` 1–8 of `threshold_breach|config_drift|endpoint_down|incident_created|channel_test|security_alert` | `201 {channel}`; `400 invalid_request`/`invalid_target` (SSRF policy rejects non-HTTPS, loopback/private/link-local/metadata IPv4+IPv6 incl. mapped forms, credentials, fragments); `409 channel_limit`; `503 credential_unavailable`; audited as `notification.channel.created` with the host label only |
| PATCH | `/api/notifications/channels/:id` | subset of create fields, at least one; omit `targetUrl` to keep the stored URL | `200 {channel}`; re-encrypts the target when `targetUrl` changes and resets `lastTest*`; `400/404/503`; audited as `notification.channel.updated` with changed field names and host only |
| DELETE | `/api/notifications/channels/:id` | none | `200 {ok:true}`; queued deliveries cascade; `404`; audited as `notification.channel.deleted` |
| POST | `/api/notifications/channels/:id/test` | `{}` | `202 {id,channelId,status:"queued"}` — queues one bounded synthetic `channel_test` delivery (at most one active `pending`/`running` test per channel); `409 channel_disabled`/`test_in_progress`; rate-limited (`RATE_LIMIT_NOTIFICATION_TEST_*`, default 10/min/client); audited as `notification.test_queued` |
| GET | `/api/notifications/deliveries?channelId=&status=&limit=&offset=` | none | `{deliveries: NotificationDelivery[]}` newest first, `limit` 1..200 (default 100); `status` one of `pending|running|sent|failed`; each delivery exposes `id,channelId,channelName,channelKind,incidentId,eventType,dedupKey,payloadSummary(redacted),status,attempts,maxAttempts,nextAttemptAt,lastHttpStatus,lastErrorCode,createdAt,sentAt`; `400` on invalid filters |
| GET | `/healthz` | none | `{ok,db}` |

### Change events and the unified incident timeline (implemented)

`GET /api/incidents/:id/timeline` merges, newest first, the incident lifecycle (`incident_opened`, `incident_resolved`), the incident's evidence (preview redacted and capped at 240 chars), its investigations, and same-host change context: `config_snapshots` inside the window that are an initial observation or a checksum change (with `previous_checksum_sha256` from the prior snapshot of the same file), plus `change_events` inside the window — each also included when manually linked, even outside the window, and hidden when dismissed. Every change entry carries `offset_seconds` relative to `incident.created_at`, `relation` (`observed_nearby` or `operator_linked`), `link_id`, and `causation_claimed: false`; the response includes `causation_notice` ("Nearby deployments and configuration changes are temporal context only. Correlation does not establish root cause.") and `dismissed_count`. Only rows belonging to the incident's `agent_id` are ever included. All five routes sit behind the admin cookie; mutations additionally require the exact `ALLOWED_ORIGIN` and write non-secret `audit_events`.
| POST | `/api/memory/merge` | `{"sourceMemoryId":"uuid","targetMemoryId":"uuid"}` | `200 {ok:true,memory}`; merges source into target, preserving all `incident_memory_sources`, recomputing `occurrence_count`; `400` invalid/self-merge, `404` unknown id, `409` non-canonical; audited as `memory.merged` |
| GET | `/healthz` | none | `{ok,db}` |

### Incident memory deduplication, hybrid retrieval and provenance

Resolving an incident stores one canonical `incident_memory` row per distinct root cause/fix, not one per incident. `POST /api/incidents/:id/resolve` redacts the title/resolution, computes a SHA-256 `content_fingerprint` over the normalized text, and matches against recent canonical memories (`canonical_memory_id IS NULL`): an exact fingerprint match or a near-duplicate (normalized token Jaccard similarity on the resolution ≥ 0.85) increments `occurrence_count`, refreshes `last_confirmed_at` and appends the incident to `incident_memory_sources` — contributing incidents are never dropped. Otherwise a new canonical memory is created. Audits `memory.created` / `memory.deduplicated` carry only non-secret IDs and counts.

`POST /api/memory/merge` moves all source-provenance rows from the source memory into the target (`ON CONFLICT DO NOTHING`), marks the source non-canonical (`canonical_memory_id = target`), recomputes the target's `occurrence_count` from distinct source incidents and its `last_confirmed_at` via `GREATEST(...)`, and audits `memory.merged`. Both memory routes sit behind the admin cookie; mutating requests additionally require `Origin` exactly equal to `ALLOWED_ORIGIN` (`403 forbidden_origin` otherwise, `401` unauthenticated).

Retrieval is hybrid and canonical-only: `GET /api/memory` (and the Worker's prior-memory lookup via `searchIncidentMemories`) always runs bounded FTS and additionally fuses vector candidates with RRF when a query embedding is available, but only over rows with `canonical_memory_id IS NULL`, so merged duplicates are never returned by FTS or vector/hybrid search. The Worker deduplicates exact/near-duplicate candidates before the LLM call, and persists the bounded attribution snapshot (`memory_id`, summary, resolution preview, occurrence count, source incident IDs, retrieval method, score, last confirmed) as `investigations.retrieved_memories_json` when the investigation completes; `GET /api/incidents/:id` returns it as `retrieved_memories` on each investigation. Prior memory is fallible human-confirmed context, displayed separately from measured signals and AI hypotheses in the UI.

### Stored AI connections

Protocols are `openai-compatible`, `anthropic`, and `gemini`; UUID identity is independent of protocol. Several connections may share a protocol. The old `{provider}` investigation payload is rejected.

All provider mutations and investigate require an admin cookie and an Origin exactly equal to `ALLOWED_ORIGIN` (missing/cross-origin: `403 {error:"Forbidden origin",code:"forbidden_origin"}`). Body-bearing AI requests require JSON objects, no arrays, at most 16 KiB UTF-8; wrong content type is 415, excessive size 413, invalid/unknown fields 400. Responses retain no-store/nosniff. Unauthenticated requests retain `401 {error:"Unauthorized"}`.

Names trim to 1–80 characters, models 1–200, URLs at most 2048, and API keys 1–4096 with no internal whitespace/control characters. Create requires all fields. PATCH omits `apiKey` to retain the credential; an empty key is invalid. Changing normalized base URL or protocol requires a replacement key. Actual changes increment revision; identical PATCH without a key does not. No DTO contains a key or encrypted envelope.

`AiProvider` includes `id,name,protocol,baseUrl,defaultModel,enabled,revision,hasApiKey,createdAt,updatedAt,lastTest`. Dates are ISO strings; ordering is createdAt/id, with at most 100 connections. Base URL is the HTTPS API root, not an operation URL. Saving performs static public-target validation, not DNS/auth/model testing.

`lastTest` is null or `{id,revision,model,status,errorCode,httpStatus,requestedAt,startedAt,completedAt,expiresAt}`. Status is queued/running/completed/failed. A single 90-second slot includes Worker queue time; expired active slots project as failed/provider_timeout on GET without mutation. Only an explicit test sends a synthetic generation prompt; no incident evidence is used. Completed means that model/configuration passed then, not perpetual health. A revision mismatch is not tested for the current configuration.

AI errors use `{error,code}` with fixed messages and no input/upstream content. State codes: `invalid_request`, `provider_unavailable` (404), `provider_disabled`, `provider_changed`, `test_in_progress`, `provider_limit` (409), `credential_unavailable` (503), and `privacy_consent_required` (403 — external AI egress attempted without persisted consent; the Hub refuses to queue investigate/test and the Worker terminalizes the job with the same code; both audit `privacy.egress_blocked`). Transport codes: `invalid_endpoint`, `endpoint_not_public`, `dns_failed`, `provider_timeout`, `provider_response_too_large`, `provider_invalid_response`, `provider_network`, `provider_redirect`, `provider_http`, `provider_configuration`. HTTP failures expose only status. Missing/malformed master disables AI mutations/execution but metadata, monitoring and health remain available.

Investigations validate the browser revision before diagnostics and recheck under a row lock before queueing. Worker rejects changed/disabled/deleted connections rather than silently using another destination. Incident detail reports `provider:{id:string|null,name,protocol,baseUrl:string|null,model:string|null}` from an immutable non-secret snapshot, never current connection metadata. Legacy model/base URL remain null. Deleting a connection removes credentials, not historical reports; unstarted jobs fail safely.

### AI Assistant Phase 1: persona & skills (implemented)

The assistant foundation stores an operator-authored persona and a registry of Markdown "skill" playbooks (migration 023; contracts in `packages/contracts/src/assistant.ts`). All routes above sit behind the shared admin cookie, CSRF header on writes, exact `ALLOWED_ORIGIN` on writes, and the admin-write rate-limit bucket.

- **Tool safety:** there is no generic shell/remote-execution tool. The assistant may only call the read-only set `CHAT_READ_ONLY_TOOLS` = `CHAT_DB_READ_TOOLS` (`list_hosts`, `get_host_telemetry`, `get_host_signals`, `list_active_alerts`, `get_recent_drift`, `search_incident_memory`, `get_incident_detail`, `list_security_events`, `get_security_summary`, `load_skill`) plus the agent diagnostic allowlist `ALLOWED_TOOLS`. Skill `allowedTools` are validated against exactly this union — anything else is `400 invalid_request`. `list_security_events` (optional `hostId` UUID, `severity`, `source`, `limit` 1–30 default 10) returns measured `security_events` metadata newest first — the `details` JSONB is never selected — with `security_event` citations deep-linking to `/security?event=<uuid>`; `get_security_summary` (optional `hours` 1–720 default 24) returns trailing-window counts by severity/source/category plus escalated totals. Both validate every argument strictly (unknown keys, bad UUIDs, invalid enums, out-of-range ints are rejected) and are audited like every other chat tool.
- **Strict parsers:** every request body is validated by a strict parser that rejects unknown keys and enforces bounds (`displayName` 1-80, `personaPrompt` 1-4000, `fleetContextMd` 0-16000, `maxToolSteps` int 1-6; skill `slug` `^[a-z0-9][a-z0-9-]{1,63}$`, `title` 1-120, `description` 1-300, `triggers` ≤20×≤60, `contentMd` 1-16000, `allowedTools` ≤20; chat message `content` 1-4000).
- **Builtin protection:** the six seeded builtin skills (`generate-rca`, `triage-oom`, `triage-high-disk`, `triage-service-down`, `review-config-drift`, `security-triage`) cannot be deleted (`403 builtin_skill_protected`) and their `slug`/`source` cannot be changed.
- **Auditing:** persona updates and skill create/update/delete write non-secret `audit_events` (`assistant.persona_updated`, `assistant.skill_created`, `assistant.skill_updated`, `assistant.skill_deleted`) in the same transaction; audit payloads carry changed field names, slugs, revisions and tool names — never prompt or content text.
- **Search:** `GET /api/skills?q=` runs full-text search over the generated `search_tsv` (simple config) ranked by `ts_rank_cd` (cover density), then recency.
- **Chat skeleton:** `ai_chat_threads`/`ai_chat_messages` exist with `allow_live_agent_checks` defaulting to FALSE (live agent diagnostic checks stay opt-in per thread); the chat execution endpoints are Phase 2.

### AI Assistant Phase 2C: chat threads & SSE streaming orchestrator (implemented)

All `/api/chat/*` routes sit behind the shared admin cookie, CSRF header on writes, exact `ALLOWED_ORIGIN` on writes (re-checked inside the chat routes), and the admin-write rate-limit bucket. `apps/hub/src/chat.ts` takes an explicit SQL executor and injectable `streamTurn`/`runAgentDiagnostic` dependencies; live agent diagnostics are dispatched over the existing agent WebSocket (`requestDiagnosticContent` in `apps/hub/src/agents.ts`, 6 s timeout, sanitized output, no incident evidence write for chat turns).

- **REST threads:**
  - `GET /api/chat/threads?limit=` — newest first, `limit` int 1-50 (default 20), `400 invalid_request` otherwise.
  - `POST /api/chat/threads` — strict `parseCreateChatThreadRequest` (`title` 1-200; optional UUID `hostId`/`incidentId`/`providerId` or null, checked for existence; `model` ≤200 or null; `allowLiveAgentChecks` boolean, default **false**). `201 {thread}`; writes `assistant.chat_thread_created`.
  - `GET /api/chat/threads/:id` — `{thread, messages}` ordered `created_at ASC`, `limit` 1-200 (default 200); `404 thread_not_found`.
  - `PATCH /api/chat/threads/:id` — strict `parseUpdateChatThreadRequest` (`title`, `allowLiveAgentChecks`, `providerId` UUID|null, `model` ≤200|null; at least one field). Unknown `providerId` → `404 provider_unavailable`; writes `assistant.chat_thread_updated` with changed field names only.
  - `DELETE /api/chat/threads/:id` — deletes the thread (messages cascade), writes `assistant.chat_thread_deleted`; `404 thread_not_found`.
- **Streaming messages:** `POST /api/chat/threads/:id/messages` with body exactly `{content}` (1-4000 chars via `parseSendChatMessageRequest`). Before any SSE byte is sent, the route enforces `aiOrigin(req)` and the fail-closed privacy gate `requirePrivacyConsent(db, "assistant_chat")` → JSON `403 {code:"privacy_consent_required"}` (audited `privacy.egress_blocked`) when `privacy_settings.ai_egress_consent_granted` is not TRUE. It then resolves the thread's pinned enabled `provider_id` (or the oldest enabled provider), failing cleanly with `400 provider_unavailable` (none configured), `409 provider_unavailable` (pinned row gone), `409 provider_disabled`, or `409 credential_unavailable` (master key missing/undecryptable). The model is `thread.model` or the provider `default_model`. The user message is persisted in `ai_chat_messages`, then the response is `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `Connection: keep-alive`.
- **SSE wire format** (`ChatSseEvent` in `packages/contracts/src/assistant.ts`), each frame `event: <type>\ndata: <json>\n\n`: `status` (`started`/`tool_running`), `tool_start` (tool + bounded input preview), `tool_result` (ok/summary/errorCode only — never raw output), `delta` (text chunk), `citations` (deduplicated), `done` (stopReason + summed usage), `error` (typed code). The loop loads the persona, the enabled skill catalog (compact listing only; playbooks load via `load_skill`), and a sliding window of the last 12 messages bounded to ~24,000 chars; builds the system prompt with `buildAssistantSystemPrompt`; offers only `getToolDefinitionsForThread(allowLiveAgentChecks)` (10 DB read tools, +8 live agent tools when enabled). Tool steps are bounded by `min(persona.maxToolSteps, 6)` and a 60 s total turn deadline. Every tool output is formatted with `formatUntrustedToolResult` (redacted per `redact_pii` + `BEGIN/END UNTRUSTED INPUT` framing) before it re-enters the prompt; non-allowlisted tool names (e.g. `exec_shell`) are rejected and audited (`assistant.chat_tool_rejected`), and live tools fail closed with `live_agent_checks_disabled` when the thread does not allow them. The final assistant text is redacted again, persisted with `tool_trace_json`/`skills_used_json`/`citations_json`/`usage_json` (summed tokens + catalog cost estimate), the thread `updated_at` is bumped, and a non-secret `assistant.chat.completed` audit event is written before `citations`/`done` are emitted. Provider/credential secrets never appear in SSE, DB rows, or audit events.

### Outbound alert notifications (implemented)

Admin routes above manage notification channels; all of them sit behind the admin session cookie, exact `ALLOWED_ORIGIN` on writes, the CSRF header, and rate limiting (admin-write bucket plus a dedicated test bucket). Channel count is capped at 25 under an advisory lock.

- **Secret handling:** `targetUrl` (which usually embeds a webhook token) is stored only as an AES-256-GCM envelope (`v1.nonce.ciphertext.tag`) AAD-bound to `opspilot:notification-channel:v1:<channelId>` under `AI_PROVIDER_ENCRYPTION_KEY`; the same key must be configured on Hub and Worker. No DTO, audit event, or log ever contains the plaintext URL or the ciphertext — only `targetHost` (the URL hostname).
- **Enqueue:** incident creation (threshold breach, `config_drift`, manual) enqueues one pending `notification_deliveries` row per enabled subscribed channel inside the incident transaction, with `dedup_key = "<eventType>:<incidentId>"`; a partial unique index on `(channel_id, dedup_key) WHERE status IN ('pending','running','sent')` makes floods idempotent. The Worker enqueues `endpoint_down` on an up→down monitor transition with a per-monitor per-day dedup key. `payload_summary` is redacted before storage. **Security alerts:** host-scoped high/critical security events escalate into incidents with category `security_<category>`, which `eventTypeForIncidentCategory` routes to the `security_alert` event type; Hub-level high/critical events (`agent_id IS NULL`, e.g. `hub_auth` bursts) cannot open incidents, so the Hub enqueues `security_alert` deliveries for them directly via `enqueueHubSecurityAlertNotification` — fail-safe (never breaks the auth path), with a cooldown-bucketed dedup key `security_alert:<source>:<category>:<rule>:<src_ip|->:<bucket>` (`hubSecurityAlertDedupKey`, bucket = `SECURITY_ESCALATION_COOLDOWN_SECONDS`, default 900 s) so an auth-failure storm pages operators once per cooldown window per logical alert.
- **Delivery:** the Worker claims due rows with `FOR UPDATE SKIP LOCKED` leases, decrypts the target in memory, redacts the payload again, and POSTs it via the SSRF-safe transport (HTTPS-only public targets, DNS resolved once with every answer validated, socket pinned to one validated address, no redirects, 10s total/5s connect timeout, 64 KiB response cap, `NODE_TLS_REJECT_UNAUTHORIZED=0` fails closed). Payload formats: generic JSON for `webhook`, Slack webhook JSON (`text`+`blocks`) for `slack`, Discord webhook JSON (`content`+`embeds`) for `discord`; outbound payloads are capped at 16 KiB.
- **Retries:** transient failures (timeout, network, DNS, HTTP 429/5xx) requeue with exponential backoff (`base * 2^(attempts-1)`, capped at 300s) up to `max_attempts` (default 3); everything else — 4xx, blocked targets, redirects, disabled channel, missing credential — is terminal `failed`. Expired leases are recovered first (requeued within budget, else terminal). Every transition writes a non-secret audit event (`notification.sent` / `notification.requeued` / `notification.failed`) in the same transaction; `channel_test` deliveries also update the channel's `last_test_*` fields.

### Installation metadata and public script

`AgentInstallConfig` includes `mode`, `hubUrl`, exact pinned release `version`, and GitHub `repository`. The Hub reads `OPSPILOT_PUBLIC_HUB_URL`, `OPSPILOT_AGENT_VERSION` and optional `OPSPILOT_AGENT_REPOSITORY` (default `kuenobaikbanget/opspilot`). No browser, Host/Forwarded header, `ALLOWED_ORIGIN` or `HUB_INTERNAL_URL` inference is used. Missing/invalid configuration disables dashboard generation with 503, not monitoring or the manual token API. Reading metadata issues no token.

- `mode: "https"` uses the canonical HTTPS `hubUrl` and includes `installerUrl: "${hubUrl}/api/agents/install.sh"`.
- `mode: "loopback-development"` has no `installerUrl`. It requires `OPSPILOT_DEV_LOOPBACK_INSTALL=true` and exact `NODE_ENV=development`. The raw `hubUrl` must be `http://127.0.0.1`, optionally with a decimal port (1–65535, no leading zero) and/or one terminal slash. The origin port must equal the Hub's actual listening port; no port means 80. The Hub binds to `127.0.0.1` with the development opt-in, and strips the terminal slash from metadata. See [same-machine setup](DEPLOYMENT.md#same-machine-http-development).

Public `GET /api/agents/install.sh` needs no admin session. With valid HTTPS configuration, it returns the packaged Bash installer with the validated deployment origin, pinned tag and repository embedded as literal shell values. It responds with `Content-Type: text/x-shellscript; charset=utf-8`, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. Missing, invalid or loopback-only settings return 503; an unavailable installer template returns 500. Other methods return 405 with `Allow: GET`. The response contains no token, accepts no header or query overrides, and does not fetch release assets or mutate the database.

Token issuance remains an authenticated, Origin-protected POST with `{token,expiresInSeconds:600}` and existing audit behavior. Tokens are usable once; hiding a command or generating another does not revoke them. HTTPS mode pipes the Hub-configured installer straight into Bash — `curl -q -fsSL --proto '=https' --connect-timeout 10 -m 120 '<hubUrl>/api/agents/install.sh' | bash -s -- --token '<token>'` — never `curl | sudo bash`. The installer wraps its executable body in `main() { … }` and invokes `main "$@"` only on its final line, so a partial or truncated transfer fails as a Bash syntax error before anything runs. The script validates its inputs and, when nonroot, re-executes itself through sudo only if sudo grants root; a piped run has no readable `$0`, so it serializes the configured installer into a private mode-0600 temporary script next to the mode-0600 token handoff file and removes both on exit or signal, keeping the token out of sudo's arguments and standard input. It then selects the pinned `amd64` or `arm64` archive using `uname` on the target host, not the browser. Development mode downloads only GitHub release assets over HTTPS; it runs the verified binary without arguments or privilege escalation. Enrollment and WebSocket message formats are unchanged.

### Host monitoring read model

`Host`, `HostList` and `HostMetric` live in `packages/contracts`. The host list contains at most 100 newest enrolled hosts; `total` and `online` cover the entire enrolled fleet, not the visible page or client search. Connectivity comes from this Hub's current WebSocket connections, not persisted status. These counts are not application-health verdicts.

Each host includes `id`, `hostname`, `version`, `protocol_version` (null until the agent reports a hello), negotiated `capabilities`, `status`, `created_at`, `last_seen_at`, `sampled_at` and nullable `cpu_percent`, `memory_percent`, `disk_percent`. Timestamps are ISO strings; sample timestamps are Hub receipt times. Missing samples remain null. `observed_at` dates the list response; it does not refresh old measurements.

The current display freshness policy is `stale_after_seconds: 60`. An online connection with an older sample has stale telemetry; a disconnected agent's retained samples are historical even when recent. Agents configured with intervals above 60 seconds will intentionally show stale between samples; interval negotiation is not implemented.

`thresholds` in the list contains the Hub's global environment limits as percent values under `cpu_percent`, `memory_percent`, and `disk_percent`. Invalid limits are `null` and do not produce a threshold alert. The Overview uses the same configured limits to compare individual fresh online samples; its near-limit band is a display rule, not an incident trigger. Per-host overrides are managed with the thresholds API below and survive Hub restarts in `alert_thresholds`; `GET /api/hosts/:id/thresholds` also returns the persisted `alert_conditions` state (`ok`/`breaching`/`breached`/`cooldown` per metric with breach streak, cooldown deadline and incident link). Changing or resetting thresholds resets that host's condition state.

History returns `sampled_at`, host CPU/memory/disk percentages and cumulative `network_rx_bytes`/`network_tx_bytes`; counters are not network rates. Without query parameters samples are neither aggregated nor interpolated. With `from`/`to`, `resolution=raw` returns raw rows in the range; `resolution=hourly` returns one row per hour from `metric_samples_hourly` (percentages are hour averages, network counters are the last sample in the hour) — `auto` selects hourly once the span exceeds the raw retention window (`METRIC_RAW_RETENTION_HOURS`, default 168h).

`HostSystemdStatus` returns `{agent_id,online,checked_at,report,service}`. `report` is null until an accepted v1 report; otherwise it has `{status,observed_at,current}`. `service` is null unless that report's `status` is `observed` and both `unit` and `state` are stored; then it is a `HostService` with `runtime:"systemd"`, `source:"agent_systemd"`, `id` equal to the host id, and `freshness:"fresh"|"stale"`. Migration 018 stores that nullable `unit` and `state` on `host_systemd_reports`. An accepted `systemd_status` does not insert `host_services`; it deletes leftover rows for that host where `source='agent_systemd'`. Workload inventory remains the only writer of `host_services`. `fresh` requires an observed report from the current authenticated socket and an observation at most 60 seconds old. `checked_at` is the read time, not the observation time. Disconnect, socket replacement, or an observation older than 60 seconds makes that observed sample stale without changing its unit or state. A `disabled`, `unsupported`, or `unavailable` report stores no measured state and does not present a service, so a collection failure is never shown as a stopped unit. A new observed unit replaces the previous one. Synthetic `host_services` rows are not read as this observation.

`HostWorkloads` returns `{agent_id,online,checked_at,collection,workloads,counts}`. `collection` is null until an accepted v1 inventory report; otherwise `{status,reason,skipped,observed_at,current}` where `status` is `ok`/`disabled`/`unsupported`/`unavailable`, `reason` is a fixed enum present only on `unavailable` (optional on `unsupported`), `skipped` lists enabled collectors that failed during an otherwise ok report, and `current` means the report came from the current authenticated socket and is at most 120 seconds old. `workloads` are `Workload` rows with `source:"agent_workloads"`, nullable `cpu_percent`/`memory_bytes`, `freshness:"fresh"|"stale"` (fresh only when the collection is current and `ok`), and `selected`. `selected` is `true` only when `runtime` is `systemd` and `name` equals that host's current observed unit on `host_systemd_reports` (`status='observed'` with both unit and state). It is `false` for every other workload. `selected` is not a `workload_inventory` wire field. `counts` covers only that host's workloads. `checked_at` is the read time.

`GET /api/workloads` returns `WorkloadList`: at most 200 newest `Workload` rows fleet-wide, each with the same `selected` boolean as the host read model, with `total` and `counts` computed over all fleet workload rows (not the capped page), `hosts_total`/`hosts_online` over the entire enrolled fleet, `hosts_collecting` counting hosts whose latest report is `ok`, fresh and from their current socket, plus `limit`, `observed_at` and `stale_after_seconds: 120`. A successful empty scan (`ok` with `workloads: []`) removes the host's rows; `disabled`/`unsupported`/`unavailable` also remove them and keep only the collection status, so a failure is never presented as a measured empty fleet. Workload state is a process/container observation, not endpoint availability.

Example agent install / Hub interaction:

```bash
# Sign in via dashboard to receive HttpOnly cookie
# Manual clients: POST /api/agents/enrollment-token with the admin cookie to obtain a token.
curl -X POST http://localhost:3001/api/agents/enroll \
  -H 'content-type: application/json' \
  -d '{"token":"ONE_TIME_TOKEN","hostname":"my-linux","version":"0.1.0"}'
# Returns agentId & agentSecret ONCE. Do not put these in logs or URLs.
```

## Agent HTTP and WebSocket

**Enrollment:** `POST /api/agents/enroll` requires short-lived one-use token, browser `Origin` disallowed. Body is `{token,hostname,version,protocolVersion?,capabilities?}`; `protocolVersion` must be an integer 1..3 (default 1) and `capabilities` a deduplicated subset of `telemetry`, `systemd_status`, `diagnostics`, `workloads`, `config_diffs`, `host_signals` — unknown names reject the whole request with 400. Returns `agentId`, `agentSecret` (random secret stored only as hash in DB).

`opspilot-agent enroll` is a finite local command using the same `{token,hostname,version,protocolVersion,capabilities}` / `{agentId,agentSecret}` contract, not a new HTTP operation. It requires an HTTPS origin, refuses redirects, validates returned credentials and atomically saves a 0600 identity. A valid existing identity avoids enrollment; a corrupt identity fails unchanged. No arguments retains the reconnecting monitor and local HTTP development compatibility. The running agent buffers telemetry durably in a bounded on-disk queue (`OPSPILOT_QUEUE_PATH`, default beside the identity file; caps `OPSPILOT_QUEUE_MAX_ENTRIES` default 2000 and `OPSPILOT_QUEUE_MAX_AGE_SECONDS` default 86400) and flushes it in order on reconnect, re-stamping each frame's `timestamp` at send time while preserving the original collection time in `sampledAt` (see the telemetry section).

**WebSocket handshake:** `GET /api/agents/connect` with headers:

```
Authorization: Bearer <agentSecret>
X-OpsPilot-Agent-ID: <uuid>
```

The Hub verifies the hashed secret in constant time against the stored SHA-256 hash and rejects revoked agents (`revoked_at IS NOT NULL`) with `401` before upgrading. Use WSS behind TLS in remote deployment. Avoid HTTP on an untrusted network.

**Credential lifecycle:** admins can revoke or rotate an agent credential via `POST /api/agents/:id/revoke` / `POST /api/agents/:id/rotate` (see the routes table). Revocation immediately closes the active WebSocket with close code `4003` and rejects all future HTTP/WS auth. Rotation is an immediate swap: the old secret stops working at once, the stale WebSocket is closed with close code `4002`, and the new `agentSecret` is returned to the admin exactly once — deliver it to the host out of band (the agent re-enrolls or is reconfigured with the new secret; a `401` on connect means the credential is invalid, rotated, or revoked). A revoked agent stays revoked after rotation until it is explicitly re-enrolled. No agent wire-protocol change is required for revoke/rotate; the shared close codes `4001`/`4002`/`4003` are exported from `@opspilot/contracts` as `WS_CLOSE_SUPERSEDED`/`WS_CLOSE_CREDENTIAL_ROTATED`/`WS_CLOSE_AGENT_REVOKED`.

**Hello / capability negotiation:** immediately after connecting, an agent sends one hello frame:

```json
{"type":"hello","protocolVersion":3,"agentVersion":"0.1.0","capabilities":["telemetry","systemd_status","diagnostics","host_signals"],"seq":1,"msgId":"9f2c…"}
```

The Hub rejects a `protocolVersion` above its own `PROTOCOL_VERSION` (3) with close code `4000`. Otherwise it records the agent version, protocol version and the negotiated intersection on the `agents` row and replies:

```json
{"type":"hello_ack","protocolVersion":3,"capabilities":["telemetry","systemd_status","diagnostics","host_signals"]}
```

**Envelope replay fields (protocol v3):** every agent → Hub frame in a protocol v3 session (including `hello` with `protocolVersion >= 3`) must carry both envelope-level fields: `seq` (a strictly increasing per-connection sequence number, reset on each new transport session) and `msgId` (a unique message id, ≤128 chars of `[A-Za-z0-9_-]`). The Hub strips both before its strict per-type validation (`parseFrameEnvelope` in `packages/contracts`) and uses them for replay protection: a frame in a v3 session that omits either field, or any frame whose `seq` is not strictly newer than the session's last accepted `seq` or whose `msgId` was already consumed within its TTL (PostgreSQL `agent_replay_seen`, migration 021, shared by all replicas), is dropped, answered with one bounded `{"type":"frame_rejected","reason":"replay","rejected":N}` control frame, and — after 5 replayed frames on one session — the socket is closed with close code `4005` (`WS_CLOSE_REPLAY_DETECTED`). Legacy v1/v2 agents that omit both fields keep working unchanged; valid reconnects are unaffected because each new socket starts a fresh `seq` domain.

`workloads` is included only when the agent has `OPSPILOT_WORKLOADS_DOCKER` or `OPSPILOT_WORKLOADS_SYSTEMD` set, and then it is advertised immediately before `config_diffs`. Unknown capability names in hello are ignored; they do not fail the hello.

```json
{"type":"hello","protocolVersion":3,"agentVersion":"0.1.0","capabilities":["telemetry","systemd_status","diagnostics","host_signals","workloads"]}
```

```json
{"type":"hello_ack","protocolVersion":3,"capabilities":["telemetry","systemd_status","diagnostics","workloads","host_signals"]}
```

Until `hello_ack` arrives, the agent uses its base capabilities and holds ack-gated ones (`workloads`, `config_diffs`, `host_signals`). `host_signals` is always advertised. A missing ack leaves those held capabilities off. After an ack, the agent only sends collectors the ack included. Hello is optional for legacy agents; their `protocol_version` stays at the enrollment value and `capabilities` at the enrollment set.

### Agent → Hub telemetry

```json
{
  "type": "telemetry", "timestamp": "2026-11-15T07:00:00Z",
  "cpuPercent": 17.2, "memoryPercent": 42.5, "diskPercent": 68.4,
  "networkRxBytes": 123456, "networkTxBytes": 56789, "uptimeSeconds": 93450,
  "configHashes": {"/etc/nginx/nginx.conf":"<64 lowercase hex characters>"}
}

The Hub accepts only this exact shape (`parseTelemetry` in `packages/contracts`): `timestamp` must be canonical UTC RFC 3339 (`Z`, optional 1-3 digit fraction) at most 120 seconds old and 5 seconds ahead of Hub time; `cpuPercent`/`memoryPercent`/`diskPercent` must be finite numbers in [0, 100] (NaN/Inf rejected); `networkRxBytes`/`networkTxBytes`/`uptimeSeconds` must be non-negative safe integers; `configHashes` is an object of at most 20 entries mapping absolute paths (≤256 chars) to 64 lowercase hex characters. Any extra or missing key, or an out-of-bounds value, drops the whole frame silently. Queued agent samples are re-stamped at send time so reconnect flushes stay within the window.

An offline-queued sample that was re-stamped at flush time additionally carries `sampledAt`, the original collection time:

```json
{"type":"telemetry","timestamp":"2026-11-15T07:10:00Z","sampledAt":"2026-11-15T06:40:00Z", "cpuPercent":17.2, ...}
```

The frame carries exactly the 9 base keys, plus `sampledAt` only as an optional 10th key. `sampledAt` (when present) must be canonical UTC RFC 3339 at most 24 hours old (`MAX_QUEUED_TELEMETRY_AGE_MS`, matching the agent queue max age `OPSPILOT_QUEUE_MAX_AGE_SECONDS`), at most 5 seconds ahead of Hub time, and no more than 5 seconds ahead of `timestamp` (`sampledAtMs <= timestampMs + MAX_CLOCK_SKEW_MS`); malformed, future or >24h-old values drop the whole frame silently. At flush time the agent sets `timestamp` to the send time and `sampledAt` to the original collection time, so reconnect flushes stay within the 120 s window while retaining their true collection time. The Hub persists each sample into `metric_samples` at `sampledAt ?? timestamp`, so backfilled samples chart at their actual collection time instead of clustering at `NOW()`. Live threshold evaluation (`checkThresholds`) runs only for fresh samples (`now - sampledAt <= MAX_TELEMETRY_AGE_MS`, 120 s), so draining hours of queued samples on reconnect is persisted but never opens live incidents; config-hash drift checks still run for every sample.

### WebSocket liveness and agent reconnect behavior

Both sides run WebSocket ping/pong heartbeats so a silently partitioned TCP connection is detected instead of hanging forever:

- The agent sets a 60 s read deadline, extends it whenever a ping or pong arrives (`SetPingHandler`/`SetPongHandler`), and sends a ping every 25 s. If no frame arrives within the deadline the read fails and the agent reconnects.
- The Hub tracks per-socket liveness (`lastSeenMs`, refreshed by every inbound message) and runs an unref'd 30 s heartbeat sweep: sockets idle for at least one interval are pinged, and sockets silent for more than 90 s are closed with close code `4004` (`WS_CLOSE_LIVENESS_TIMEOUT`) so `agentOnline()` does not stay falsely online after a silent drop. Liveness is the hub's connection map; `agents.status` is not written.
- On disconnect the agent reconnects with bounded exponential backoff plus jitter: 2 s → 4 s → 8 s → 16 s → 32 s → 60 s cap, reset to 2 s after a successful handshake. If the Hub denies the upgrade with HTTP `401` (revoked or rotated credential), the agent logs that the credential was rejected and waits at least 60 s before retrying.
- **Transport session max-TTL:** every upgraded socket gets an absolute TTL (default 6 h, `AGENT_SESSION_MAX_TTL_SECONDS`, clamped 1 s..30 d) recorded in `agent_transport_sessions` (migration 021). A frame arriving on a socket older than its TTL is answered by closing the socket with close code `4006` (`WS_CLOSE_SESSION_TTL_EXCEEDED`); the agent then reconnects, which re-authenticates on the HTTP upgrade. The agent also refreshes proactively (`OPSPILOT_TRANSPORT_TTL_SECONDS`, default 21600) so valid long-running monitors cross the boundary cleanly.
- **Per-agent telemetry resource accounting:** each agent gets a bounded per-window budget — at most 40 telemetry frames and 200 config-hash entries per 60 s (`TELEMETRY_MAX_FRAMES_PER_WINDOW`, `TELEMETRY_MAX_CONFIG_HASHES_PER_WINDOW`). Over-budget frames are dropped and answered with `{"type":"frame_rejected","reason":"rate_limited"|"work_quota","retryAfterSeconds":N,"rejected":M}`; after 10 consecutive rejections on one transport session (reset on disconnect/reconnect while keeping the per-agent rate window) the socket is closed with close code `4007` (`WS_CLOSE_TELEMETRY_FLOOD`). Telemetry writes are serialized per agent so a backfill flush is processed in order, not dropped. The agent paces queued backfill sends safely beneath the Hub quota, keeps rejected samples queued, and pauses telemetry sends for `retryAfterSeconds`.
- The agent stamps every outbound frame with an increasing `seq` and a unique `msgId` (protocol v3) so the Hub can drop replayed frames; it handles close codes `4005`/`4006`/`4007` by reconnecting (re-authenticating for `4006`).
- The agent shuts down gracefully on SIGINT/SIGTERM: the sampler, ping and connection loops stop, the WebSocket is closed cleanly and no reconnect is attempted.


### Agent → Hub systemd status v1

Separate optional frame on the same authenticated socket at connection and every 15 seconds. Older agents may send telemetry only; older Hubs can ignore the new message. No Hub message configures or triggers this collector.

```json
{"type":"systemd_status","version":1,"observedAt":"2026-11-19T12:00:00.123Z","status":"observed","unit":"nginx.service","state":"running"}
```

| `status` | Fields beyond `type`, `version`, `observedAt`, `status` |
|---|---|
| `observed` | Exactly one literal `unit` and `state` (`running`, `stopped`, `failed`, `unknown`) |
| `disabled` | None; explicit empty configuration, not a zero count from a scan |
| `unsupported` | `unit` only; systemd system manager or executable absent |
| `unavailable` | Optional `unit`; read failed or configuration is invalid. Never a process state |

Maximum 512 UTF-8 bytes; no extra keys or unit arrays. Unit names are case-sensitive ASCII, begin with a letter or digit, use only letters, digits, `_`, `.`, `@` or `-`, end with `.service`, and are at most 80 characters. `observedAt` is UTC RFC 3339 with three fractional digits, taken at collection completion (or when recording disabled/unavailable), at most 120 seconds past or 5 seconds ahead of Hub time. Equal/older timestamps and malformed or unsupported versions are ignored; telemetry remains independent. Host identity comes only from the current authenticated socket.

`observed` requires `LoadState=loaded`. `ActiveState=active`, `reloading` and `refreshing` map to `running` (systemd's active unit status, not a guarantee of a running PID); `inactive` maps to `stopped`, and `failed` maps to `failed`. Known transition states map to `unknown`. Missing units, denied/failed queries and unrecognized properties are unavailable, not `stopped`. The Hub admits at most one in-flight status write per host; periodic reports do not queue or block metrics.

### Agent → Hub workload inventory v1

Separate optional frame on the same authenticated socket. The agent advertises `workloads` only when `OPSPILOT_WORKLOADS_DOCKER` or `OPSPILOT_WORKLOADS_SYSTEMD` is true (both default false). It sends this frame on connect and every 60 seconds only after `hello_ack` includes `workloads`. When neither flag is set, or the ack omits `workloads`, the agent sends no `workload_inventory` frame at all, including no `disabled` status. No Hub message configures, triggers or names inventory targets. Older agents that never advertised `workloads` may still send the frame; the Hub accepts it. Older Hubs can ignore the message. This frame is not derived from `docker_status` diagnostic output.

```json
{"type":"workload_inventory","version":1,"observedAt":"2026-11-26T12:00:00.123Z","status":"ok","workloads":[{"name":"web","runtime":"docker","state":"running","cpuPercent":1.5,"memoryBytes":67108864},{"name":"nginx.service","runtime":"systemd","state":"stopped"}],"skipped":["systemd"]}
```

| `status` | Fields beyond `type`, `version`, `observedAt`, `status` |
|---|---|
| `ok` | Exactly `workloads` (array of 0–64 entries) plus optional `skipped`; at least one enabled collector measured |
| `disabled` | None; no collector was opted in. Still a valid wire status for older agents. A current agent does not send this status to announce that the flags are off |
| `unsupported` | Optional `reason`; the enabled runtime is absent on the host (no docker CLI / no systemd manager) |
| `unavailable` | Required `reason`; every enabled collector failed. Never a process state |

Each entry has exactly `name`, `runtime` (`docker`|`systemd`), `state` (`running`|`stopped`|`failed`|`unknown`) and optional nullable `cpuPercent` (finite, 0–25600) and `memoryBytes` (safe integer ≥ 0); resource fields are docker stats only and are null/absent for systemd units. Docker names are 1–128 chars starting alphanumeric with `[A-Za-z0-9_.-]`; systemd names are literal `.service` units per the systemd v1 rules. `(runtime,name)` pairs must be unique. `reason` is one of `docker_cli_missing`, `docker_daemon_unreachable`, `systemd_manager_missing`, `permission_denied`, `command_failed`, `command_timeout`, `output_overflow`. `skipped` lists at most the two collector names that failed during an ok report.

Maximum 16 KiB UTF-8 per frame (well below the 64 KiB WS limit); no extra keys. `observedAt` follows the same canonical UTC millisecond rule and ±120s/+5s clock window as systemd v1. Equal/older timestamps are ignored; the Hub admits at most one in-flight inventory write per host and identity comes only from the current authenticated socket. A `disabled`/`unsupported`/`unavailable` report removes the host's persisted `agent_workloads` rows; only `ok` (including an empty array) writes rows.

### Agent → Hub host signals v1

Separate read-only frame on the same authenticated socket. It is not part of telemetry: telemetry keeps its exact key set, and these fields are not folded into that frame. Current agents advertise `host_signals` on every connection. The frame is sent only after `hello_ack` includes that name. A missing ack, or an ack that omits it, sends nothing. Older Hubs ignore the frame type. No Hub message configures or triggers the collector. `PROTOCOL_VERSION` is unchanged.

```json
{"type":"host_signals","version":1,"observedAt":"2026-12-07T12:00:00.000Z","status":"ok","load":{"load1":0.5,"load5":0.25,"load15":0.1},"os":{"sysname":"Linux","release":"6.8.0","machine":"x86_64","distro":"Ubuntu 24.04"},"mounts":[{"mountpoint":"/","fstype":"ext4","totalBytes":1000,"usedBytes":250,"usedPercent":25}],"interfaces":[{"name":"eth0","rxBytes":1100,"txBytes":2050,"rxBytesPerSec":100,"txBytesPerSec":50,"rateStatus":"ok"}]}
```

```json
{"type":"host_signals","version":1,"observedAt":"2026-12-07T12:00:00.000Z","status":"unavailable","reason":"probe_failed"}
```

| `status` | Fields beyond `type`, `version`, `observedAt`, `status` |
|---|---|
| `ok` | Exactly `load`, `os`, `mounts`, `interfaces`. A failed subset is `null` (or an empty array when the probe ran and found nothing). Status stays `ok` when at least one subset was measured |
| `unavailable` | Exactly `reason`: `probe_failed` or `output_overflow`. No subset fields. Used only when every probe failed, or the encoded `ok` frame would exceed 16 KiB |

`load` is `load1`, `load5`, `load15`, each finite and ≥ 0, from `/proc/loadavg`. It is `null` when that file cannot be read. `os` is `sysname`, `release`, `machine`, `distro`. Distro is `PRETTY_NAME`, or `NAME` when pretty name is absent, from `/etc/os-release` only (read capped at 4 KiB). The other fields come from `uname`, with `release` also allowed from `/proc/sys/kernel/osrelease`. Strings are trimmed, at most 128 characters, and contain no control characters. `os` is `null` when nothing could be read. No other path is read.

`mounts` has at most 16 real filesystems from `/proc/self/mounts` plus `statfs`. `proc`, `sysfs`, `devtmpfs`, `devpts`, `cgroup`, `cgroup2`, `overlay`, `squashfs`, `autofs`, `bpf`, `tracefs`, `securityfs`, `pstore`, `mqueue`, `hugetlbfs`, `debugfs`, `configfs`, `fusectl`, and `ramfs` are skipped. Each item is `mountpoint`, `fstype`, `totalBytes`, `usedBytes`, `usedPercent`. `usedPercent` is `null` when `totalBytes` is 0. A failed `statfs` is skipped and is not reported as 0 percent.

`interfaces` has at most 16 entries from `/proc/net/dev`, excluding `lo`. Each item is `name`, `rxBytes`, `txBytes`, `rxBytesPerSec`, `txBytesPerSec`, `rateStatus` (`ok` or `unavailable`). The first sample, a gap longer than two collection intervals, or a counter decrease sets `rateStatus` to `unavailable` and both per-second fields to `null`. Counters stay the measured values. Those cases do not store a rate of 0.

Maximum 16 KiB UTF-8. No extra keys. Malformed frames are dropped whole. `observedAt` is canonical UTC RFC 3339 with milliseconds, at most 120 seconds past or 5 seconds ahead of Hub time, the same window as systemd reports. The Hub stores one latest row per agent in `host_signal_reports` and does not write `metric_samples`. Equal or older timestamps are ignored. Identity comes only from the current authenticated socket.

`GET /api/hosts/:id/signals` requires the admin session (`401` without it, `400` for a bad id, `404` for an unknown host). There is no mutation route. The read model includes `current` (`true` or `false`) and `stale_after_seconds` of 120. A row from a previous socket, or older than 120 seconds, is not live.

### Agent → Hub config snapshot v1

Optional, strictly opt-in frame on the same authenticated socket. The agent advertises the `config_diffs` capability only when the local operator sets `OPSPILOT_CONFIG_DIFFS=true` (default `false`); the Hub negotiates it like any other capability, and agents that never advertise it keep hash-only drift tracking. The agent sends a `config_snapshot` frame on connect and whenever the SHA-256 of an allowlisted file changes (checked every 15 s), only for absolute paths already listed in the agent-local `OPSPILOT_CONFIG_FILES` allowlist (max 20 files). The Hub never requests file paths; there is no generic file-read or shell tool.

```json
{"type":"config_snapshot","version":1,"observedAt":"2026-11-26T12:00:00.123Z","filePath":"/etc/app/settings.env","checksumSha256":"<64 lowercase hex>","status":"redacted_snapshot","format":"dotenv","contentRedacted":"WORKERS=4\nPASSWORD=[REDACTED]\n","truncated":false,"redactionCount":1}
```

```json
{"type":"config_snapshot","version":1,"observedAt":"2026-11-26T12:00:00.123Z","filePath":"/etc/app/blob.bin","checksumSha256":"<64 lowercase hex>","status":"hash_only","unavailableReason":"binary_or_unreadable"}
```

| `status` | Fields beyond `type`, `version`, `observedAt`, `filePath`, `checksumSha256`, `status` |
|---|---|
| `redacted_snapshot` | Exactly `format` (`dotenv`\|`ini`\|`json`\|`yaml`\|`nginx`\|`text`), `contentRedacted` (≤16 KiB UTF-8), `truncated`, `redactionCount` (safe integer 0..100000) |
| `hash_only` | Exactly `unavailableReason` (`disabled`, `not_allowlisted`, `not_regular_file`, `too_large`, `binary_or_unreadable`, `unreadable`) |

The Hub accepts only this exact shape (`parseConfigSnapshot` in `packages/contracts`): whole frame ≤32 KiB (`MAX_CONFIG_SNAPSHOT_BYTES`, below the 64 KiB WS limit), no unknown keys, absolute `filePath` ≤256 chars without control characters, 64 lowercase hex checksum, canonical UTC millisecond `observedAt` within ±120 s/+5 s, and the active authenticated socket identity. Malformed frames are dropped silently; telemetry remains independent.

Agent-side local validation before reading: `os.Lstat` must confirm a regular file (symlinks, directories, devices and FIFOs are rejected and never followed), files >64 KiB are hash-only (`too_large`; hash-only tracking up to 1 MiB continues unchanged), and binary files (NUL bytes or invalid UTF-8) are `binary_or_unreadable` — raw binary is never transmitted. Secrets are redacted **on the agent before sending** (Bearer/Basic/Digest tokens; `password`/`passwd`/`pwd`/`api_key`/`token`/`secret` assignments; `*_PASSWORD`/`*_SECRET`/`*_KEY`/`*_TOKEN` env/INI keys; AWS `AKIA`/`ASIA`; GitHub `gh[pousr]_`/`github_pat_`; PEM private key blocks; Slack `xox*`; `sk-` keys; JWTs; URL userinfo `scheme://user:pass@host`), content is truncated cleanly at 16 KiB, and `redactionCount` reports how many secrets were replaced.

The Hub re-runs `redact()` on all received content before storing or diffing (agent redaction is never trusted alone), deduplicates against the telemetry-inserted row with the identical latest checksum, links `previous_snapshot_id`, computes a bounded redacted semantic diff when a prior redacted snapshot exists, and attaches a redacted `config_diff` evidence item to a matching open `config_drift` incident. All drift output states that config changes are **correlated, not proven causal**.

### Agent → Hub security events v1

Optional, strictly opt-in frame on the same authenticated socket. The agent advertises the `security_events` capability only when local IDS collection is enabled; the Hub negotiates it like any other capability and **ignores `security_events` frames from sockets that never negotiated it**. Agents report locally detected signals (listening-port drift, file-integrity tampering, fail2ban/crowdsec actions); the Hub also records its own `hub_auth` events (failed admin logins, login rate-limit trips, invalid enrollment tokens, failed/revoked agent WS auth) — agents can never claim the `hub_auth` source.

```json
{"type":"security_events","events":[{"source":"ids_fail2ban","category":"ssh_bruteforce","severity":"high","ruleName":"sshd_bruteforce","srcIp":"192.0.2.10","targetService":"sshd","eventCount":5,"windowSeconds":60,"summary":"5 failed SSH logins","details":{"port":22,"blocked":true},"observedAt":"2026-11-26T12:00:00.123Z"}]}
```

The Hub accepts only this exact shape (`parseSecurityEventsFrame` in `packages/contracts`): whole frame ≤32 KiB (`MAX_SECURITY_EVENTS_BYTES`), 1–50 events per batch (`MAX_SECURITY_EVENTS_PER_BATCH`), no unknown keys at either level, `source` limited to `agent_port_drift|agent_fim|ids_fail2ban|ids_crowdsec` (never `hub_auth`), bounded `ruleName` (1–120), `summary` (1–500) and `targetService` (≤100), `srcIp` a plain IPv4/IPv6 address (≤64 chars, no zones/CIDR) or null, `eventCount` 1..1000000, `windowSeconds` 0..86400, flat `details` (≤16 keys, string values ≤256 chars, finite numbers/booleans/null only — nested objects and arrays are rejected), and canonical UTC `observedAt` within 15 min past / 5 s future. Malformed frames are dropped silently.

**Go agent collectors (Stage 2, `agent/internal/agent/security.go`).** All collectors are opt-in via `OPSPILOT_SECURITY_*` env vars (default off; see `docs/DEPLOYMENT.md` → *Optional IDS & security monitoring*) and read-only: port drift parses LISTEN rows from `/proc/net/tcp(6)` with a first-scan baseline; FIM SHA-256-hashes allowlisted regular files ≤1 MiB (`os.Lstat` rejects symlinks/devices/oversized files; contents never leave the host); the Fail2Ban adapter tails new log lines only (seeks to EOF on first poll, resets on rotation/truncation, caps bytes/lines per poll, aggregates per action+jail+IP); the CrowdSec adapter polls the LAPI at a **loopback-only** `http(s)` URL (credentials/query/fragment/non-loopback hosts rejected, redirects refused, 5 s timeout, 512 KiB body cap) with the API key sent as `X-Api-Key` and never logged, deduplicating alerts by an id cursor that advances only past emitted alerts. Every item is built through one constructor that enforces the same bounds as the Hub parser (control characters stripped, strings capped at UTF-16 unit boundaries, IPs canonicalized, nested detail values dropped, counts clamped), and frames are batched under the 32 KiB/50-event caps with headroom for the transport envelope. `observedAt` is always the agent's collection time — log-supplied timestamps travel only inside bounded `details`. Go-to-TS interop is pinned by byte-exact fixtures: `TestSecurityEventsInteropFixtures` regenerates/byte-compares `tests/fixtures/security-frames/*.json` (real `json.Marshal` output of the production frame type), and `tests/security-interop.test.ts` asserts `parseSecurityEventsFrame` accepts every fixture across all four agent sources including `srcIp: null` / `targetService: null`.

Recorded events are sanitized (ANSI/control/NUL stripped) and redacted per the workspace privacy settings before storage, with a `redaction_summary` JSONB of per-category counts. **Anti-alert-fatigue:** low/medium events never open incidents; high/critical events auto-escalate only when host-scoped (`agent_id IS NOT NULL` — `incidents.agent_id` is NOT NULL, so Hub-level events surface through the reads above instead), with cooldown deduplication per `(agent_id, source, category, rule_name)` (`SECURITY_ESCALATION_COOLDOWN_SECONDS`, default 900 s) that reuses the still-open incident. Auth-failure bursts (≥ `SECURITY_AUTH_FAIL_BURST_THRESHOLD`, default 10, within 10 min from the same `src_ip` or rule) are treated as high severity. Escalation attaches bounded, redacted evidence with source `security_event`; untrusted summaries stay data — incident titles derive from the bounded rule name, never the free-form summary. **Outbound alerting:** host-scoped escalations notify subscribed channels through incident creation (category `security_*` → `security_alert`); Hub-level high/critical events (including burst-promoted `hub_auth`) additionally enqueue fail-safe, cooldown-deduplicated `security_alert` deliveries directly (`enqueueHubSecurityAlertNotification`), so operators are paged even though no host incident opens.

### Drift timeline HTTP reads

`GET /api/drift` returns `{entries,limit,observed_at}` where each entry has `id`, `agent_id`, `hostname`, `file_path`, `previous_snapshot_id`, `previous_checksum_sha256`, `checksum_sha256`, `diff_status` (`hash_only`|`diff_available`|`unavailable`), `unavailable_reason`, `diff_summary`, `redaction_count`, `content_format`, `content_truncated`, `change_counts` (`{added,removed,modified}`), `incident_id` and `captured_at`. `GET /api/drift/:id` adds `observed_at`, `content_redacted` and `semantic_diff_json` (`{format,summary,changes[],unifiedDiff,addedLines,removedLines,truncated}`); it never exposes unredacted content. Both routes require the admin session (401 unauthenticated, 400 invalid UUID, 404 unknown id).

### Hub → Agent diagnostic request

```json
{"type":"diagnostic_request","requestId":"uuid","tool":"service_status","service":"nginx"}
```

Allowed tools: `service_status`, `recent_logs` (both require an allowlisted `service`), `listening_ports`, `disk_usage`, `docker_status`, `top_processes`, `oom_events`, and `docker_logs` (Docker tools are disabled unless explicitly enabled at the agent; `docker_logs` additionally requires a strictly validated container name in `service`). The request body is `tool` plus `service` for the service and container tools. Extra JSON fields (`path`, `since`, `lines`, or anything else) are ignored. The agent chooses a fixed argument vector; the Hub cannot supply a path, time window, line count, or other argument.

- `disk_usage` runs `df -P` with no path, so every mount is included. The agent disk path is not an argument.
- `listening_ports` runs `ss -lntp`. If that command fails, the agent runs `ss -lnt` and prefixes the content with `Process owners unavailable.` Failure of both commands is a failed result.
- `recent_logs` runs `journalctl -u <allowlisted service> --since -15min -n 50 --no-pager --output short-iso`. The service name is the only variable, and only when it is on the agent allowlist.
- `service_status` runs `systemctl is-active <allowlisted service>`.
- `docker_status` runs `docker ps --format '{{.Names}} {{.Status}} {{.Ports}}'` only when the agent flag is enabled.
- `top_processes` runs `ps -eo pid,ppid,comm,%cpu,%mem --sort=-%cpu` with no service argument; the Hub cannot change the columns, sort order or process count.
- `oom_events` runs `journalctl -k --since -30min -n 40 --no-pager --output short-iso` (kernel ring only, fixed 30-minute window and 40-line cap).
- `docker_logs` runs `docker logs --tail 50 --since 15m <container>` only when the agent flag is enabled. The container name is the only variable and must match `^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$` (a leading `-` or any unsafe character is rejected before execution); the tail count and time window are fixed.

Every tool runs without a shell, with a minimal environment, a 5-second deadline and capped output (32 KiB stdout / 4 KiB stderr for table/status tools; `top_processes` retains the first 64 lines / 16,000 chars and drains remaining `ps` output up to 4 MiB so busy hosts succeed; `docker_logs`, `recent_logs`, and `oom_events` route stdout and stderr into a shared tail buffer bounded to 16,000 UTF-16 code units while draining up to 4 MiB so large container stderr/stdout logs or journal bursts succeed without tripping the 4 KiB stderr cap); the result content is redacted and bounded to 16,000 UTF-16 code units (head-kept for table/status tools, tail-kept for log tools) before it is sent so frames stay within `MAX_DIAGNOSTIC_RESULT_CONTENT_CHARS`. Incident investigation planning (`planInvestigationTools` in `packages/contracts`): `disk` incidents probe `disk_usage` only; other categories add `listening_ports`, `top_processes` and `oom_events` plus `service_status` and `recent_logs` for up to three distinct observed systemd units (failed/stopped units are ordered first by the Hub query), and, when a Docker workload was observed, `docker_status` plus `docker_logs` for up to two strictly validated observed container names. The plan never invents service or container names that were not observed on the host.

### Agent → Hub diagnostic result

```json
{"type":"diagnostic_result","requestId":"uuid","tool":"service_status","ok":true,"content":"active"}
```

Hub stores server-generated evidence ID; response correlated to an outstanding request and agent identity, size-limited; unmatched results dropped. No Hub-supplied executable names, filesystem paths, or arbitrary command arguments in the diagnostic request.

## Versioning policy

Wire protocol is versioned with `PROTOCOL_VERSION` (currently 3; v3 adds the optional envelope-level `seq`/`msgId` replay fields that the Hub strips before strict per-type validation) in `packages/contracts`. Agents report it with `protocolVersion` on enrollment and in the `hello` frame; the Hub refuses newer agents with close code `4000` rather than silently misinterpreting frames, and negotiates capabilities as the intersection of advertised and supported sets. `systemd_status` frames carry their own `version: 1`. Future incompatible changes bump `PROTOCOL_VERSION` and refuse older/newer peers explicitly; error codes, pagination and JSON Schema/OpenAPI remain future work.

## API failure semantics

`400` invalid input, `401` admin/agent unauthorized, `403` forbidden browser origin, `404` missing resource, `409` state conflict, `500` unexpected error, `503` installation metadata unavailable / LLM not configured / DB failed health. Never return provider keys to clients.

<a id="fleet-services-contract-boundary-planned"></a>

## Fleet & services contract boundary (planned)

The current host list provides typed host observations and full-fleet enrolled/connected counts. The host-scoped systemd read adds one opted-in process observation, and the opt-in workload inventory above adds bounded typed Docker/systemd rows with source timestamps, capability/unavailable reasons, a 120-second stale policy and fleet-scoped aggregate counts. Endpoint monitors are implemented as described below. Load, OS identity, mount usage, and per-interface rates are the host signals section above. Broader alert-policy metadata remains outside this slice.

### Endpoint monitors (implemented)

`EndpointMonitor` (in `packages/contracts`) carries `id`, `agent_id`, `service_name`, `name`, `target_url`, `expected_status`, `probe_location`, `enabled`, `check_interval_seconds`, `run_counts: {total,up,down}`, and `last_status` (`up|down|unknown`), `last_http_status`, `last_latency_ms`, `last_error`, `last_checked_at` (ISO). `run_counts` are aggregate run counts scoped to that one monitor via `monitor_id`, never fleet-wide. `probe_location` is the server-side named probe origin (`OPSPILOT_PROBE_LOCATION`, default `hub-local`), never client-supplied.

Create/patch payloads are structurally validated (`parseCreateEndpointMonitorRequest` / `parseUpdateEndpointMonitorRequest`): `name` 1–80 chars, `targetUrl` ≤2048, `expectedStatus` integer 100–599 (default 200), `agentId` UUID or null, `serviceName` ≤80 or null, `checkIntervalSeconds` integer 15–86400 (default 60), `enabled` boolean (default true). The target URL additionally passes `validateEndpointTargetUrl` SSRF/egress validation (http/https only, no credentials/fragment; private, loopback, link-local, CGNAT, multicast, reserved, metadata and IPv4-mapped/NAT64 IPv6 destinations rejected), returning `400 {error, code:"invalid_target"}` otherwise. Non-production `OPSPILOT_ALLOW_LOOPBACK_PROBES=true` permits loopback targets for local development only.

Probe execution is server-side only (`packages/ai/src/endpoint-probe.ts`): DNS answers are all validated and the socket pinned to one approved address (DNS-rebinding defense), redirects are followed manually up to 5 hops with full re-validation per hop, total timeout 5 s / connect 3 s, headers ≤16 KiB, body read ≤256 KiB and never stored, TLS verification cannot be disabled. Run outcomes use fixed error codes: `blocked_target`, `dns_blocked`, `redirect_blocked`, `redirect_limit`, `timeout`, `connection_failed`, `http_<status>`, `tls_verification_disabled`. Each execution is persisted as an `EndpointMonitorRun` (`id`, `monitor_id`, `probe_location`, `status`, `http_status`, `latency_ms`, `error`, `started_at`, `finished_at`, `created_at` ISO timestamps), bounded to 200 rows per monitor; `last_*` on the monitor mirrors the newest run. The Worker scheduler claims at most 8 due enabled monitors per tick (`FOR UPDATE SKIP LOCKED`, per-monitor interval). All routes require the admin cookie; mutations also require exact `ALLOWED_ORIGIN` and are audited as `endpoint.created`/`endpoint.updated`/`endpoint.deleted`/`endpoint.probe` with no target URL in audit data. Probe execution is subject to the [SSRF/egress policy](SECURITY.md#planned-inventory-and-implemented-endpoint-monitoring), not a browser fetch, an arbitrary shell command, a generic URL-fetch tool or an LLM-selected URL. Independently fresh probe results survive an agent disconnect without becoming a fabricated host-health verdict.

Any agent wire change must update `packages/contracts`, the Go agent, this document and interoperability/negative tests together; unsupported capabilities must render unavailable rather than silently inventing inventory.
