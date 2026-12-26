-- Stage 1 IDS & Security Monitoring: measured security signals.
-- security_events stores bounded, redacted signals from two origins:
--   - agents (opt-in `security_events` capability; sources agent_port_drift,
--     agent_fim, ids_fail2ban, ids_crowdsec — agents can never claim hub_auth), and
--   - the Hub itself (source hub_auth: failed admin logins, login rate-limit trips,
--     invalid enrollment tokens, failed/revoked agent WS auth).
-- agent_id is nullable for Hub-originated events. Low/medium events never open
-- incidents; high/critical host-scoped events may auto-escalate (cooldown-deduplicated)
-- into incidents and are linked via incident_id. Hub-level events (agent_id IS NULL)
-- never auto-open incidents because incidents.agent_id is NOT NULL (migration 001);
-- they surface through /api/security/events and /api/security/summary instead.
-- Retention: rows older than SECURITY_EVENT_RETENTION_DAYS (default 30) are pruned by
-- the worker EXCEPT rows linked to an unresolved incident (see apps/worker/src/jobs.ts).
CREATE TABLE IF NOT EXISTS security_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('hub_auth','agent_port_drift','agent_fim','ids_fail2ban','ids_crowdsec')),
  category TEXT NOT NULL CHECK (category IN ('auth_failure','agent_auth_failure','port_exposed','config_tamper','ssh_bruteforce','web_scan','web_exploit','ban_action','runtime_alert','other')),
  severity TEXT NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  rule_name TEXT NOT NULL,
  src_ip TEXT,
  target_service TEXT,
  event_count INTEGER NOT NULL DEFAULT 1 CHECK (event_count >= 1),
  window_seconds INTEGER NOT NULL DEFAULT 0 CHECK (window_seconds >= 0),
  summary TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  redaction_summary JSONB,
  incident_id UUID REFERENCES incidents(id) ON DELETE SET NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_security_events_observed ON security_events(observed_at DESC);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_security_events_agent_observed ON security_events(agent_id, observed_at DESC);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_security_events_severity_observed ON security_events(severity, observed_at DESC);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_security_events_source_category_observed ON security_events(source, category, observed_at DESC);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_security_events_incident ON security_events(incident_id);
