"use client";

import { SecurityEvents } from "../../../components/security-events";
import { useWorkspace } from "../workspace";
import { WorkspaceHeader } from "../workspace-header";

export default function SecurityPage() {
  const { fleet, openIncident } = useWorkspace();
  return <>
    <WorkspaceHeader
      title="Security signals"
      description="Measured security signals from the Hub and opt-in agent collectors (port drift, file integrity, Fail2Ban, CrowdSec). Evidence, not AI conclusions."
    />
    <SecurityEvents hosts={fleet?.hosts ?? []} onOpenIncident={openIncident} />
  </>;
}
