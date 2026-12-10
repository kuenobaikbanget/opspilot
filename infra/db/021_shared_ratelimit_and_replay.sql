-- Phase 3 (Wave 2): shared PostgreSQL-backed rate limiting, agent WS frame replay
-- protection and agent transport session TTL tracking, so multiple Hub replicas
-- enforce one shared quota without per-process state. Migration 021 (020 is
-- reserved by PR #49 for alert notifications).

-- Fixed-window rate-limit counters shared by all Hub replicas. One row per
-- (bucket key, aligned window start); the Hub increments atomically with an
-- INSERT ... ON CONFLICT upsert, and estimates a sliding window from the current
-- plus the previous window's weighted hits. The worker prunes rows older than
-- one day, so the table stays bounded.
CREATE TABLE IF NOT EXISTS rate_limit_windows (
 bucket_key TEXT NOT NULL CHECK (char_length(bucket_key) BETWEEN 1 AND 200),
 window_start TIMESTAMPTZ NOT NULL,
 hits INTEGER NOT NULL DEFAULT 1 CHECK (hits > 0),
 PRIMARY KEY (bucket_key, window_start)
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_rate_limit_windows_age ON rate_limit_windows (window_start);
-- statement-breakpoint
-- Replay protection for agent WebSocket frames: a (agent_id, msg_id) pair is
-- accepted only once within its TTL, across every Hub replica. The Hub inserts
-- with ON CONFLICT DO NOTHING; an insert that returns no row means the frame is
-- a replay and is dropped. The worker deletes rows past expires_at.
CREATE TABLE IF NOT EXISTS agent_replay_seen (
 agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 msg_id TEXT NOT NULL CHECK (char_length(msg_id) BETWEEN 1 AND 128),
 seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 expires_at TIMESTAMPTZ NOT NULL,
 PRIMARY KEY (agent_id, msg_id)
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_replay_seen_expires ON agent_replay_seen (expires_at);
-- statement-breakpoint
-- Agent transport sessions: one row per upgraded agent WebSocket. The Hub enforces
-- a maximum transport TTL per session (close code 4006, the agent reconnects and
-- re-authenticates) and records which Hub instance owns the socket. Closed and
-- long-expired rows are pruned by the worker's operational retention.
CREATE TABLE IF NOT EXISTS agent_transport_sessions (
 session_id UUID PRIMARY KEY,
 agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 hub_instance TEXT NOT NULL CHECK (char_length(hub_instance) BETWEEN 1 AND 128),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 expires_at TIMESTAMPTZ NOT NULL,
 closed_at TIMESTAMPTZ
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_transport_sessions_expires
 ON agent_transport_sessions (expires_at) WHERE closed_at IS NULL;
