"use client";

import { SessionManager } from "../../../components/session-manager";
import { WorkspaceHeader } from "../workspace-header";

export default function SessionsPage() {
  return <>
    <WorkspaceHeader
      title="Sessions"
      description="Admin sign-in sessions for this workspace, enforced server-side. Revoking one ends it immediately."
    />
    <SessionManager />
  </>;
}
