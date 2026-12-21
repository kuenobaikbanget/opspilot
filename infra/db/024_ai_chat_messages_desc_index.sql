-- 024 adds a descending composite index on chat messages so the sliding history
-- window query (ORDER BY created_at DESC, id DESC per thread) is served by a single
-- backward index scan instead of a sort. The ascending index from 023 stays for
-- oldest-first reads (GET /api/chat/threads/:id). Read-only change; no data touched.
CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_thread_created_desc ON ai_chat_messages(thread_id, created_at DESC, id DESC);
