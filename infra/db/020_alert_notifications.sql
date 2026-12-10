-- Phase 5 (PR 2) — outbound alert notification channels and deliveries.
-- notification_channels stores the webhook target ONLY as an AES-256-GCM envelope
-- (v1.nonce.ciphertext.tag, AAD-bound to the channel id, see packages/ai/src/credentials.ts);
-- target_host is a non-secret display label (URL hostname) for the UI and audits.
-- notification_deliveries is the durable outbound queue consumed by the Worker via
-- FOR UPDATE SKIP LOCKED leases; dedup_key provides bounded flood/cooldown protection.
-- Migration numbering note: 018/019 are already taken on this branch (systemd report unit,
-- host signals), so this file reserves the next free number 020.
CREATE TABLE IF NOT EXISTS notification_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  kind TEXT NOT NULL CHECK (kind IN ('webhook','slack','discord')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  target_ciphertext TEXT NOT NULL,
  target_host TEXT NOT NULL CHECK (char_length(target_host) BETWEEN 1 AND 253),
  event_types TEXT[] NOT NULL CHECK (array_length(event_types, 1) BETWEEN 1 AND 8),
  last_test_status TEXT CHECK (last_test_status IN ('queued','running','sent','failed')),
  last_test_at TIMESTAMPTZ,
  last_test_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_notification_channels_enabled ON notification_channels (enabled) WHERE enabled;
-- statement-breakpoint
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id UUID NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  incident_id UUID REFERENCES incidents(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('threshold_breach','config_drift','endpoint_down','incident_created','channel_test')),
  dedup_key TEXT NOT NULL CHECK (char_length(dedup_key) BETWEEN 1 AND 200),
  payload_summary TEXT NOT NULL CHECK (char_length(payload_summary) <= 1000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ,
  last_http_status INTEGER CHECK (last_http_status IS NULL OR last_http_status BETWEEN 100 AND 599),
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
-- statement-breakpoint
-- Bounded deduplication/cooldown: while a delivery for the same (channel_id, dedup_key)
-- is pending, running or sent, no second row can be enqueued, so alert floods cannot spam.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_deliveries_dedup
  ON notification_deliveries (channel_id, dedup_key)
  WHERE status IN ('pending','running','sent');
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_due
  ON notification_deliveries (status, next_attempt_at, created_at)
  WHERE status = 'pending';
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_channel_time
  ON notification_deliveries (channel_id, created_at DESC);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_incident
  ON notification_deliveries (incident_id)
  WHERE incident_id IS NOT NULL;
