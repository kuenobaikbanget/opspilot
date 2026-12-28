import type {
  AiPersonaSettings,
  AiSkill,
  AiSkillSummary,
  AlertCondition,
  ChangeEvent,
  ChatMessage,
  ChatThread,
  CreateAiSkillRequest,
  CreateChangeEventRequest,
  CreateChatThreadRequest,
  CreateNotificationChannelRequest,
  DriftDetailResponse,
  DriftTimelineResponse,
  EscalateSecurityEventResponse,
  EvidenceRelevance,
  EndpointMonitor,
  HostThresholds,
  IncidentMemoryRecord,
  IncidentTimelineResponse,
  InvestigationMemoryAttribution,
  LinkIncidentChangeRequest,
  NotificationChannel,
  NotificationDelivery,
  PrivacyConsentSettings,
  ProviderProtocol,
  SecurityEventCategory,
  SecurityEventRecord,
  SecurityEventResponse,
  SecurityEventSource,
  SecurityEventsListResponse,
  SecuritySeverity,
  SecuritySummaryResponse,
  SecurityTriageStatus,
  TriageSecurityEventRequest,
  TriageSecurityEventResponse,
  UpdateAiPersonaRequest,
  UpdateAiSkillRequest,
  UpdateChatThreadRequest,
  UpdateHostThresholdsRequest,
  UpdateNotificationChannelRequest,
  UpdatePrivacyConsentRequest,
} from "@opspilot/contracts";
import type {
  AuthSession,
  DeleteHostResponse,
  HostThresholdsResponse,
  HostThresholdsUpdateResponse,
  LogoutAllResponse,
  ResolveIncidentRequest,
  ResolveIncidentResponse,
  RevokeAgentResponse,
  RotateAgentCredentialResponse,
} from "@opspilot/contracts/host-lifecycle";

export type { DriftDetailResponse, DriftTimelineEntry, DriftTimelineResponse, SemanticDiffChange, SemanticDiffResult } from "@opspilot/contracts";
export type { IncidentMemoryRecord, InvestigationMemoryAttribution, MemorySourceProvenance } from "@opspilot/contracts";

/** Evidence item as returned by GET /api/incidents/:id. `relevance` is deterministic (no LLM), added server-side. */
export type IncidentEvidence = {
  id: string;
  source: string;
  content: string;
  created_at: string;
  relevance?: EvidenceRelevance;
};

/** Optional token/cost metadata an investigation may carry; all fields optional and nullable. */
export type InvestigationUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  thinking_tokens?: number | null;
  total_tokens?: number | null;
  estimated_cost_usd?: number | null;
};

export type InvestigationResultJson = {
  probable_cause?: string;
  confidence?: number | string;
  evidence_ids?: string[];
  missing_evidence?: string[];
  recommended_checks?: string[];
};

export type Investigation = InvestigationUsage & {
  id: string;
  provider: { id: string | null; name: string; protocol: ProviderProtocol; baseUrl: string | null; model: string | null };
  status: string;
  result_json: InvestigationResultJson | null;
  error: string | null;
  /** Bounded snapshot of prior memories this investigation retrieved; null for legacy/active rows. */
  retrieved_memories?: InvestigationMemoryAttribution[] | null;
  created_at: string;
  completed_at: string | null;
};

export type IncidentDetailResponse<TIncident> = {
  incident: TIncident;
  evidence: IncidentEvidence[];
  investigations: Investigation[];
};

/** Fetches one incident with its scored evidence and investigations. */
export async function getIncidentDetail<TIncident>(id: string, signal?: AbortSignal): Promise<IncidentDetailResponse<TIncident>> {
  return api(`/incidents/${encodeURIComponent(id)}`, "GET", undefined, signal) as Promise<IncidentDetailResponse<TIncident>>;
}

/** Fetches the drift timeline (`GET /api/drift`), optionally filtered by host, exact path, or path substring. */
export async function getDriftTimeline(
  params: { agentId?: string; filePath?: string; pathContains?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<DriftTimelineResponse> {
  const query = new URLSearchParams();
  if (params.agentId) query.set("agentId", params.agentId);
  if (params.filePath) query.set("filePath", params.filePath);
  if (params.pathContains) query.set("pathContains", params.pathContains);
  if (params.limit) query.set("limit", String(params.limit));
  const suffix = query.size ? `?${query.toString()}` : "";
  return api(`/drift${suffix}`, "GET", undefined, signal) as Promise<DriftTimelineResponse>;
}

/** Fetches one drift snapshot transition with its redacted semantic diff (`GET /api/drift/:id`). */
export async function getDriftDetail(id: string, signal?: AbortSignal): Promise<DriftDetailResponse> {
  return api(`/drift/${encodeURIComponent(id)}`, "GET", undefined, signal) as Promise<DriftDetailResponse>;
}

/** Unified non-causal incident timeline (lifecycle, evidence, investigations, same-host changes). */
export async function getIncidentTimeline(
  id: string,
  params?: { beforeMinutes?: number; afterMinutes?: number },
  signal?: AbortSignal,
): Promise<IncidentTimelineResponse> {
  const query = params
    ? `?${new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])))}`
    : "";
  return api(`/incidents/${encodeURIComponent(id)}/timeline${query}`, "GET", undefined, signal) as Promise<IncidentTimelineResponse>;
}

/** Lists recent change events, optionally filtered by host and kind (server caps limit at 100). */
export async function listChangeEvents(
  params?: { agentId?: string; kind?: string; limit?: number },
  signal?: AbortSignal,
): Promise<{ changes: ChangeEvent[]; limit: number }> {
  const query = params
    ? `?${new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])))}`
    : "";
  return api(`/changes${query}`, "GET", undefined, signal) as Promise<{ changes: ChangeEvent[]; limit: number }>;
}

/** Records a deployment/config change/service restart/maintenance on a host. */
export async function createChangeEvent(payload: CreateChangeEventRequest): Promise<{ change: ChangeEvent }> {
  return api("/changes", "POST", payload) as Promise<{ change: ChangeEvent }>;
}

/** Links or dismisses a change target (change event or config snapshot) on an incident. */
export async function linkIncidentChange(incidentId: string, payload: LinkIncidentChangeRequest): Promise<{ link: unknown }> {
  return api(`/incidents/${encodeURIComponent(incidentId)}/changes`, "POST", payload) as Promise<{ link: unknown }>;
}

/** Removes a manual link/dismissal so a nearby change is shown again. */
export async function deleteIncidentChangeLink(incidentId: string, linkId: string): Promise<{ ok: boolean }> {
  return api(`/incidents/${encodeURIComponent(incidentId)}/changes/${encodeURIComponent(linkId)}`, "DELETE") as Promise<{ ok: boolean }>;
}

/** Lists canonical incident memories with provenance + retrieval metadata, optionally filtered by `q`. */
export async function listMemories(q: string, signal?: AbortSignal): Promise<IncidentMemoryRecord[]> {
  return api(`/memory?q=${encodeURIComponent(q)}`, "GET", undefined, signal) as Promise<IncidentMemoryRecord[]>;
}

/** Merges the source canonical memory into the target canonical memory; returns the updated target. */
export async function mergeMemories(sourceMemoryId: string, targetMemoryId: string): Promise<IncidentMemoryRecord> {
  const result = await api("/memory/merge", "POST", { sourceMemoryId, targetMemoryId }) as { ok: boolean; memory: IncidentMemoryRecord };
  return result.memory;
}

/** Reads the workspace privacy consent settings (`GET /api/privacy/consent`). */
export async function getPrivacyConsent(signal?: AbortSignal): Promise<PrivacyConsentSettings> {
  const data = await api("/privacy/consent", "GET", undefined, signal) as { consent: PrivacyConsentSettings };
  return data.consent;
}

/** Updates the workspace privacy consent settings (`PUT /api/privacy/consent`). */
export async function updatePrivacyConsent(update: UpdatePrivacyConsentRequest): Promise<PrivacyConsentSettings> {
  const data = await api("/privacy/consent", "PUT", update) as { consent: PrivacyConsentSettings };
  return data.consent;
}

/** Per-host alert thresholds read (`GET /api/hosts/:id/thresholds`). */
export type HostThresholdsPayload = {
  thresholds: HostThresholds;
  conditions: AlertCondition[];
  defaults?: HostThresholds;
  overridden?: boolean;
};

/** Reads the effective thresholds and persisted alert-condition state for one host. */
export async function getHostThresholds(hostId: string, signal?: AbortSignal): Promise<HostThresholdsPayload> {
  return api(`/hosts/${encodeURIComponent(hostId)}/thresholds`, "GET", undefined, signal) as Promise<HostThresholdsPayload>;
}

/** Saves per-host threshold overrides (`PUT /api/hosts/:id/thresholds`). */
export async function updateHostThresholds(hostId: string, payload: UpdateHostThresholdsRequest): Promise<HostThresholdsUpdateResponse> {
  return api(`/hosts/${encodeURIComponent(hostId)}/thresholds`, "PUT", payload) as Promise<HostThresholdsUpdateResponse>;
}

/** Removes per-host overrides, restoring the workspace defaults (`DELETE /api/hosts/:id/thresholds`). */
export async function resetHostThresholds(hostId: string): Promise<HostThresholdsUpdateResponse> {
  return api(`/hosts/${encodeURIComponent(hostId)}/thresholds`, "DELETE") as Promise<HostThresholdsUpdateResponse>;
}

/**
 * Rotates the agent credential (`POST /api/agents/:id/rotate`). The returned
 * `agentSecret` is one-time: keep it in memory only, never in storage or URLs.
 */
export async function rotateAgentCredential(hostId: string): Promise<RotateAgentCredentialResponse> {
  return api(`/agents/${encodeURIComponent(hostId)}/rotate`, "POST") as Promise<RotateAgentCredentialResponse>;
}

/** Revokes the agent credential (`POST /api/agents/:id/revoke`); the agent can no longer connect. */
export async function revokeAgent(hostId: string): Promise<RevokeAgentResponse> {
  return api(`/agents/${encodeURIComponent(hostId)}/revoke`, "POST") as Promise<RevokeAgentResponse>;
}

/** Permanently deletes a host and its agent (`DELETE /api/hosts/:id`). */
export async function deleteHost(hostId: string): Promise<DeleteHostResponse> {
  return api(`/hosts/${encodeURIComponent(hostId)}`, "DELETE") as Promise<DeleteHostResponse>;
}

export type { AuthSession };

/** Lists admin auth sessions, active and revoked (`GET /api/auth/sessions`). */
export async function listAuthSessions(signal?: AbortSignal): Promise<AuthSession[]> {
  const data = await api("/auth/sessions", "GET", undefined, signal) as { sessions: AuthSession[] };
  return data.sessions;
}

/** Revokes one admin session (`DELETE /api/auth/sessions/:id`). */
export async function revokeAuthSession(id: string): Promise<{ ok: boolean }> {
  return api(`/auth/sessions/${encodeURIComponent(id)}`, "DELETE") as Promise<{ ok: boolean }>;
}

/** Revokes every admin session except the current one (`POST /api/auth/logout-all`). */
export async function logoutAllOtherSessions(): Promise<LogoutAllResponse> {
  return api("/auth/logout-all", "POST") as Promise<LogoutAllResponse>;
}

/**
 * Records a human-confirmed resolution (`POST /api/incidents/:id/resolve`).
 * `embeddingConsent` is strictly opt-in: only `true` allows the redacted resolution
 * to be vector-embedded for hybrid memory search.
 */
export async function resolveIncident(id: string, payload: ResolveIncidentRequest): Promise<ResolveIncidentResponse> {
  return api(`/incidents/${encodeURIComponent(id)}/resolve`, "POST", { resolution: payload.resolution, embeddingConsent: payload.embeddingConsent === true }) as Promise<ResolveIncidentResponse>;
}

export class ApiError extends Error {
  constructor(message: string, readonly code: string | null, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

/** Reads the JS-readable CSRF double-submit cookie set by the hub at login. */
export function csrfTokenFromCookie(): string | null {
  if (typeof document === "undefined") return null;
  const prefix = "opspilot_csrf=";
  const entry = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : null;
}

/**
 * Runs `POST /api/endpoints/:id/check`. The hub returns `{ endpoint }`; no contract
 * parser exists for that body yet, so this is the single annotation of that result.
 */
export async function checkEndpoint(id: string, signal?: AbortSignal): Promise<EndpointMonitor> {
  const data = await api(`/endpoints/${encodeURIComponent(id)}/check`, "POST", {}, signal) as { endpoint: EndpointMonitor };
  return data.endpoint;
}

/** Lists notification channels (`GET /api/notifications/channels`). The server never returns stored webhook URLs. */
export async function listNotificationChannels(signal?: AbortSignal): Promise<{ channels: NotificationChannel[]; encryptionConfigured: boolean }> {
  return api("/notifications/channels", "GET", undefined, signal) as Promise<{ channels: NotificationChannel[]; encryptionConfigured: boolean }>;
}

/** Creates a notification channel (`POST /api/notifications/channels`). */
export async function createNotificationChannel(payload: CreateNotificationChannelRequest): Promise<NotificationChannel> {
  const data = await api("/notifications/channels", "POST", payload) as { channel: NotificationChannel };
  return data.channel;
}

/** Updates a notification channel (`PATCH /api/notifications/channels/:id`). Omit `targetUrl` to keep the stored URL. */
export async function updateNotificationChannel(id: string, payload: UpdateNotificationChannelRequest): Promise<NotificationChannel> {
  const data = await api(`/notifications/channels/${encodeURIComponent(id)}`, "PATCH", payload) as { channel: NotificationChannel };
  return data.channel;
}

/** Deletes a notification channel and its queued deliveries (`DELETE /api/notifications/channels/:id`). */
export async function deleteNotificationChannel(id: string): Promise<{ ok: boolean }> {
  return api(`/notifications/channels/${encodeURIComponent(id)}`, "DELETE") as Promise<{ ok: boolean }>;
}

/** Queues a bounded synthetic test notification (`POST /api/notifications/channels/:id/test`). */
export async function testNotificationChannel(id: string): Promise<{ id: string; channelId: string; status: string }> {
  return api(`/notifications/channels/${encodeURIComponent(id)}/test`, "POST", {}) as Promise<{ id: string; channelId: string; status: string }>;
}

/** Lists recent deliveries, optionally filtered (`GET /api/notifications/deliveries`). */
export async function listNotificationDeliveries(
  params: { channelId?: string; status?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<NotificationDelivery[]> {
  const query = new URLSearchParams();
  if (params.channelId) query.set("channelId", params.channelId);
  if (params.status) query.set("status", params.status);
  if (params.limit) query.set("limit", String(params.limit));
  const suffix = query.size ? `?${query.toString()}` : "";
  const data = await api(`/notifications/deliveries${suffix}`, "GET", undefined, signal) as { deliveries: NotificationDelivery[] };
  return data.deliveries;
}

// ---------------------------------------------------------------------------
// Security monitoring: measured signals, summary, triage and incident escalation
// ---------------------------------------------------------------------------

/** Lists measured security signals (`GET /api/security/events`), optionally filtered. */
export async function getSecurityEvents(
  params: {
    agentId?: string;
    scope?: "hub" | "host";
    severity?: SecuritySeverity;
    source?: SecurityEventSource;
    category?: SecurityEventCategory;
    triageStatus?: SecurityTriageStatus;
    srcIp?: string;
    q?: string;
    escalated?: boolean;
    limit?: number;
    offset?: number;
  } = {},
  signal?: AbortSignal,
): Promise<SecurityEventsListResponse> {
  const query = new URLSearchParams();
  if (params.agentId) query.set("agentId", params.agentId);
  if (params.scope) query.set("scope", params.scope);
  if (params.severity) query.set("severity", params.severity);
  if (params.source) query.set("source", params.source);
  if (params.category) query.set("category", params.category);
  if (params.triageStatus) query.set("triageStatus", params.triageStatus);
  if (params.srcIp) query.set("srcIp", params.srcIp);
  if (params.q) query.set("q", params.q);
  if (params.escalated !== undefined) query.set("escalated", String(params.escalated));
  if (params.limit) query.set("limit", String(params.limit));
  if (params.offset) query.set("offset", String(params.offset));
  const suffix = query.size ? `?${query.toString()}` : "";
  return api(`/security/events${suffix}`, "GET", undefined, signal) as Promise<SecurityEventsListResponse>;
}

/** Fetches one measured security signal by id (`GET /api/security/events/:id`). */
export async function getSecurityEvent(id: string, signal?: AbortSignal): Promise<SecurityEventRecord> {
  const data = await api(`/security/events/${encodeURIComponent(id)}`, "GET", undefined, signal) as SecurityEventResponse;
  return data.event;
}

/** Counts measured security signals over the trailing window (`GET /api/security/summary?hours=N`), optionally per host. */
export async function getSecuritySummary(hours = 24, signal?: AbortSignal, agentId?: string): Promise<SecuritySummaryResponse> {
  const query = new URLSearchParams({ hours: String(hours) });
  if (agentId) query.set("agentId", agentId);
  return api(`/security/summary?${query.toString()}`, "GET", undefined, signal) as Promise<SecuritySummaryResponse>;
}

/**
 * Escalates one host-scoped measured signal to an incident
 * (`POST /api/security/events/:id/escalate`, CSRF-authenticated). Idempotent: an
 * already-escalated event returns its existing incident with `created: false`.
 * Hub-level (`hub_auth`) signals are refused server-side (`not_escalatable`).
 */
export async function escalateSecurityEvent(id: string): Promise<EscalateSecurityEventResponse> {
  return api(`/security/events/${encodeURIComponent(id)}/escalate`, "POST") as Promise<EscalateSecurityEventResponse>;
}

/**
 * Records a human triage decision on one measured signal
 * (`POST /api/security/events/:id/triage`, CSRF-authenticated). `status` is
 * open|acknowledged|dismissed; `note` is an optional bounded human note that the
 * Hub sanitizes and redacts per workspace privacy settings before storage.
 * Triage state stays distinct from the measured severity and from escalated
 * incidents — it is a human review annotation, not a resolution.
 */
export async function triageSecurityEvent(
  id: string,
  req: TriageSecurityEventRequest,
): Promise<TriageSecurityEventResponse> {
  return api(`/security/events/${encodeURIComponent(id)}/triage`, "POST", req) as Promise<TriageSecurityEventResponse>;
}

export async function api(path: string, method = "GET", payload?: unknown, signal?: AbortSignal) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  // State-changing requests must echo the session-bound CSRF token (double-submit).
  if (method !== "GET" && method !== "HEAD") {
    const csrf = csrfTokenFromCookie();
    if (csrf) headers["x-opspilot-csrf"] = csrf;
  }
  const response = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
    cache: "no-store",
    signal,
  });
  signal?.throwIfAborted();
  if (response.status === 401) {
    window.dispatchEvent(new Event("opspilot-unauthorized"));
    throw new ApiError("Unauthorized", null, 401);
  }
  const data = await response.json();
  if (!response.ok) {
    const code = typeof data?.code === "string" && /^[a-z_]{1,80}$/.test(data.code) ? data.code : null;
    throw new ApiError(typeof data?.error === "string" ? data.error : `HTTP ${response.status}`, code, response.status);
  }
  return data;
}

// ---------------------------------------------------------------------------
// AI Assistant: persona, skills registry, chat threads (Phase 3 client API)
// ---------------------------------------------------------------------------

/** Fetches the assistant persona ("Soul") settings (`GET /api/assistant/persona`). */
export async function getAssistantPersona(signal?: AbortSignal): Promise<AiPersonaSettings> {
  const data = await api("/assistant/persona", "GET", undefined, signal) as { persona: AiPersonaSettings };
  return data.persona;
}

/** Updates the assistant persona (`PUT /api/assistant/persona`). Server secrets never cross this boundary. */
export async function updateAssistantPersona(patch: UpdateAiPersonaRequest, signal?: AbortSignal): Promise<AiPersonaSettings> {
  const data = await api("/assistant/persona", "PUT", patch, signal) as { persona: AiPersonaSettings };
  return data.persona;
}

/** Lists skills without Markdown bodies, optionally FTS-searched (`q`) and filtered by `enabled` (`GET /api/skills`). */
export async function listAssistantSkills(params: { q?: string; enabled?: boolean } = {}, signal?: AbortSignal): Promise<AiSkillSummary[]> {
  const query = new URLSearchParams();
  if (params.q) query.set("q", params.q);
  if (params.enabled !== undefined) query.set("enabled", String(params.enabled));
  const suffix = query.size ? `?${query.toString()}` : "";
  const data = await api(`/skills${suffix}`, "GET", undefined, signal) as { skills: AiSkillSummary[] };
  return data.skills;
}

/** Fetches one skill (full Markdown body) by id or slug (`GET /api/skills/:idOrSlug`). */
export async function getAssistantSkill(idOrSlug: string, signal?: AbortSignal): Promise<AiSkill> {
  const data = await api(`/skills/${encodeURIComponent(idOrSlug)}`, "GET", undefined, signal) as { skill: AiSkill };
  return data.skill;
}

/** Creates a custom skill (`POST /api/skills`). `allowedTools` must be within CHAT_READ_ONLY_TOOLS. */
export async function createAssistantSkill(req: CreateAiSkillRequest, signal?: AbortSignal): Promise<AiSkill> {
  const data = await api("/skills", "POST", req, signal) as { skill: AiSkill };
  return data.skill;
}

/** Patches a skill by id or slug (`PATCH /api/skills/:idOrSlug`). */
export async function updateAssistantSkill(idOrSlug: string, req: UpdateAiSkillRequest, signal?: AbortSignal): Promise<AiSkill> {
  const data = await api(`/skills/${encodeURIComponent(idOrSlug)}`, "PATCH", req, signal) as { skill: AiSkill };
  return data.skill;
}

/** Deletes a custom skill (`DELETE /api/skills/:idOrSlug`). Builtin skills are protected server-side. */
export async function deleteAssistantSkill(idOrSlug: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
  return api(`/skills/${encodeURIComponent(idOrSlug)}`, "DELETE", undefined, signal) as Promise<{ ok: boolean }>;
}

/** Lists chat threads, newest first (`GET /api/chat/threads`). */
export async function listChatThreads(signal?: AbortSignal): Promise<ChatThread[]> {
  const data = await api("/chat/threads", "GET", undefined, signal) as { threads: ChatThread[] };
  return data.threads;
}

/** Creates a chat thread (`POST /api/chat/threads`). `allowLiveAgentChecks` stays opt-in. */
export async function createChatThread(req: CreateChatThreadRequest, signal?: AbortSignal): Promise<ChatThread> {
  const data = await api("/chat/threads", "POST", req, signal) as { thread: ChatThread };
  return data.thread;
}

/** Fetches one thread with its messages (`GET /api/chat/threads/:id`). */
export async function getChatThread(id: string, signal?: AbortSignal): Promise<{ thread: ChatThread; messages: ChatMessage[] }> {
  return api(`/chat/threads/${encodeURIComponent(id)}`, "GET", undefined, signal) as Promise<{ thread: ChatThread; messages: ChatMessage[] }>;
}

/** Patches a thread (`PATCH /api/chat/threads/:id`) — title, provider/model pin, or the per-thread live-checks toggle. */
export async function updateChatThread(id: string, req: UpdateChatThreadRequest, signal?: AbortSignal): Promise<ChatThread> {
  const data = await api(`/chat/threads/${encodeURIComponent(id)}`, "PATCH", req, signal) as { thread: ChatThread };
  return data.thread;
}

/** Deletes a thread and its messages (`DELETE /api/chat/threads/:id`). */
export async function deleteChatThread(id: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
  return api(`/chat/threads/${encodeURIComponent(id)}`, "DELETE", undefined, signal) as Promise<{ ok: boolean }>;
}
