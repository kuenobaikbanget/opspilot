/**
 * Allowlisted read-only diagnostic tools executable by enrolled agents.
 *
 * This is a leaf module (no imports from the package index) so that
 * `assistant.ts` can build the chat read-only tool union from it without a
 * circular import. There is deliberately NO generic remote shell execution
 * tool here: every entry is an enumerated, locally validated, read-only,
 * audited and output-bounded diagnostic.
 */
export const ALLOWED_TOOLS = [
  "service_status",
  "listening_ports",
  "docker_status",
  "disk_usage",
  "recent_logs",
  "top_processes",
  "oom_events",
  "docker_logs",
] as const;

/** Union of supported read-only diagnostic tool names. */
export type DiagnosticTool = (typeof ALLOWED_TOOLS)[number];
