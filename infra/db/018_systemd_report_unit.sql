-- The opted-in systemd unit is a column on the latest report, not a second host_services row.
-- Workload inventory remains the only writer of host_services. This migration does not drop that table.
ALTER TABLE host_systemd_reports
  ADD COLUMN IF NOT EXISTS unit TEXT,
  ADD COLUMN IF NOT EXISTS state TEXT;
-- statement-breakpoint
ALTER TABLE host_systemd_reports
  DROP CONSTRAINT IF EXISTS host_systemd_reports_unit_check,
  DROP CONSTRAINT IF EXISTS host_systemd_reports_state_check;
-- statement-breakpoint
ALTER TABLE host_systemd_reports
  ADD CONSTRAINT host_systemd_reports_unit_check
    CHECK (unit IS NULL OR unit ~ '^[A-Za-z0-9][A-Za-z0-9_.@-]{0,71}\.service$'),
  ADD CONSTRAINT host_systemd_reports_state_check
    CHECK (state IS NULL OR state IN ('running', 'stopped', 'failed', 'unknown'));
