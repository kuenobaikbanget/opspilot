-- Phase 4 Wave 2 — evidence retention guard and sanitization metadata.
-- 022 reserves this slot behind 020_alert_notifications.sql and 021_shared_ratelimit_and_replay.sql.
--
-- 1) sanitization_summary stores non-secret sanitization/minimization counters for
--    every evidence row (ANSI escapes / control chars / NUL bytes removed, line and
--    byte counts before/after, truncation flag, tool name). It never contains raw
--    content or matched secrets — same discipline as redaction_summary (017).
ALTER TABLE evidence
 ADD COLUMN IF NOT EXISTS sanitization_summary JSONB
 CHECK (sanitization_summary IS NULL OR jsonb_typeof(sanitization_summary) = 'object');
-- statement-breakpoint
-- 2) Retention guard indexes. The worker's evidence retention pass (EVIDENCE_RETENTION_DAYS)
--    deletes only rows older than the window that belong to a RESOLVED incident with no
--    queued/running investigation. These indexes back that scan and its guard subqueries:
--    the old-row scan, the unresolved-incident lookup and the active-investigation lookup.
CREATE INDEX IF NOT EXISTS idx_evidence_created_at ON evidence(created_at);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_incidents_unresolved ON incidents(id) WHERE status <> 'resolved';
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_investigations_active ON investigations(incident_id) WHERE status IN ('queued','running');
