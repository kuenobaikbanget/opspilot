-- Latest read-only host_signals snapshot per agent. One row, replaced only by a newer observation.
CREATE TABLE host_signal_reports (
 agent_id UUID PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
 session_id UUID NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('ok', 'unavailable')),
 reason TEXT,
 observed_at TIMESTAMPTZ NOT NULL,
 load JSONB,
 os JSONB,
 mounts JSONB,
 interfaces JSONB,
 CHECK (
  (status = 'ok' AND reason IS NULL)
  OR (status = 'unavailable' AND reason IN ('probe_failed', 'output_overflow'))
 ),
 CHECK (CASE jsonb_typeof(load) WHEN 'object' THEN status = 'ok' ELSE load IS NULL END),
 CHECK (CASE jsonb_typeof(os) WHEN 'object' THEN status = 'ok' ELSE os IS NULL END),
 CHECK (CASE jsonb_typeof(mounts)
  WHEN 'array' THEN status = 'ok' AND jsonb_array_length(mounts) <= 16
  ELSE mounts IS NULL END),
 CHECK (CASE jsonb_typeof(interfaces)
  WHEN 'array' THEN status = 'ok' AND jsonb_array_length(interfaces) <= 16
  ELSE interfaces IS NULL END)
);
