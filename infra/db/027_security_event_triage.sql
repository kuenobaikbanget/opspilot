-- Stage 2: Security dashboard triage workflow.
-- Adds human triage state to security_events, kept strictly distinct from the
-- measured signal itself (severity/source/category stay untouched) and from
-- escalated incidents (incident_id). Triage is a human review annotation:
--   - triage_status: open (default) | acknowledged | dismissed
--   - triaged_at / triaged_by: set when a human acknowledges or dismisses;
--     cleared back to NULL when the event is reopened to 'open'.
--   - triage_note: optional bounded (<= 500 chars) human note, sanitized and
--     redacted per workspace privacy settings before storage; never written to
--     audit_events (only a hasNote boolean is audited).
-- This migration touches ONLY the security_events table.
ALTER TABLE security_events ADD COLUMN IF NOT EXISTS triage_status TEXT NOT NULL DEFAULT 'open'
  CHECK (triage_status IN ('open','acknowledged','dismissed'));
-- statement-breakpoint
ALTER TABLE security_events ADD COLUMN IF NOT EXISTS triaged_at TIMESTAMPTZ;
-- statement-breakpoint
ALTER TABLE security_events ADD COLUMN IF NOT EXISTS triaged_by TEXT;
-- statement-breakpoint
ALTER TABLE security_events ADD COLUMN IF NOT EXISTS triage_note TEXT
  CHECK (triage_note IS NULL OR char_length(triage_note) <= 500);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_security_events_triage_observed ON security_events(triage_status, observed_at DESC);
