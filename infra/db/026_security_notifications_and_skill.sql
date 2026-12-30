-- Stage 2: security alert notifications + the builtin security-triage assistant skill.
-- 1) notification_deliveries.event_type gains 'security_alert' so outbound channels can
--    subscribe to measured security signals (security_events). Host-scoped high/critical
--    events reach channels through incident creation (category 'security_*' maps to
--    'security_alert'); Hub-level events (agent_id IS NULL, e.g. hub_auth bursts) cannot
--    open incidents, so the Hub enqueues 'security_alert' deliveries for them directly
--    (cooldown-deduplicated, see apps/hub/src/notification-enqueue.ts).
-- 2) Seeds the protected builtin 'security-triage' skill (source='builtin', slug protected
--    at the API layer) whose allowed_tools stay strictly inside the read-only allowlist.
-- This migration alters the notification_deliveries event_type CHECK, backfills
-- security_alert onto channels that already received security incidents via
-- incident_created, and seeds one ai_skills row; it creates no tables and modifies
-- no telemetry or signal tables.
ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_event_type_check;
-- statement-breakpoint
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_event_type_check
  CHECK (event_type IN ('threshold_breach','config_drift','endpoint_down','incident_created','channel_test','security_alert'));
-- statement-breakpoint
-- Host-scoped security incidents previously notified as incident_created. After this
-- migration they route to security_alert, so channels that already subscribed to
-- incident_created keep receiving those alerts without a manual edit.
UPDATE notification_channels
SET event_types = array_append(event_types, 'security_alert'),
    updated_at = NOW()
WHERE 'incident_created' = ANY(event_types)
  AND NOT ('security_alert' = ANY(event_types))
  AND COALESCE(array_length(event_types, 1), 0) < 8;
-- statement-breakpoint
INSERT INTO ai_skills(slug,title,description,triggers,content_md,allowed_tools,source,enabled)
VALUES(
  'security-triage',
  'Triage a security alert',
  'Read-only triage of measured security signals (IDS/agent/Hub auth events): summarize what was detected, separate measured signals from AI hypotheses, and point at human-confirmed resolutions.',
  ARRAY['security','ids','intrusion','bruteforce','fail2ban','crowdsec','tamper','port scan','auth failure','security alert'],
  $$## Goal
Triage measured security signals from `security_events` (IDS adapters, opt-in agent collectors and Hub auth monitoring) using read-only tools only.

## Steps
1. Call `get_security_summary` for the trailing window: totals by severity and source, top categories, and how many events escalated to incidents.
2. Call `list_security_events` (optionally filtered by hostId, severity or source) and read the measured signals newest first; cite the event IDs.
3. For events linked to an incident, call `get_incident_detail` for the collected evidence rows.
4. Call `list_active_alerts` and `get_recent_drift` for host context around the event window (temporal context only, never a claimed cause).
5. Call `list_hosts` to confirm which hosts are enrolled and online.

## Output format
- **Measured signals**: bullet list tied to security event IDs. These are detector outputs (rule matches, counts, windows), not conclusions.
- **Hypotheses**: ranked, each explicitly labeled as an AI hypothesis with confidence (low/medium/high) and the measured signals that support or contradict it.
- **Human-confirmed resolutions**: only from resolved incidents / incident memory, quoted explicitly as human-confirmed.
- **Next read-only checks**: propose only tools on the read-only allowlist; never invent shell commands or claim access you do not have.

Never state a security incident as confirmed unless a human-confirmed resolution exists. Never claim an IP, rule, host or count that the tool output did not return; when data is missing, say so.$$,
  ARRAY['list_security_events','get_security_summary','list_hosts','get_incident_detail','list_active_alerts','get_recent_drift'],
  'builtin',
  TRUE
)
ON CONFLICT (slug) DO NOTHING;
