"use client";

import { useCallback, useMemo } from "react";
import { HostWorkspace } from "../../../components/host-workspace";
import { ButtonLink, Notice } from "../../../components/ui";
import { WorkspaceIcon } from "../../../components/workspace-shell";
import { useCitationParam } from "../../../lib/use-citation-param";
import { useWorkspace } from "../workspace";
import { WorkspaceHeader } from "../workspace-header";

export default function HostsPage() {
  const { fleet, fleetError, openIncidents, incidentsError, incidents, hostRefresh, openIncident, refreshFleet, selection, consumeSelection } = useWorkspace();
  // Citation deep links (`/hosts?host=<id>&alert=<metric>`) pre-select the host.
  const hostParam = useCitationParam("host");
  const alertParam = useCitationParam("alert");
  const paramInspection = useMemo(() => (hostParam ? { id: hostParam } : null), [hostParam]);
  const inspectHost = selection?.href === "/hosts" ? selection : paramInspection;
  const onInspectionHandled = useCallback(() => {
    if (selection?.href === "/hosts") consumeSelection(selection);
  }, [selection, consumeSelection]);

  return <>
    <WorkspaceHeader title="Hosts" description="Monitor agent connectivity and resource usage against configured limits." summary="fleet" actions={
      <ButtonLink href="/connect" variant="primary"><WorkspaceIcon name="terminal" />Connect server</ButtonLink>
    } />
    {alertParam && (
      <Notice tone="warning" role="status">
        Active alert condition “{alertParam}” on the linked host — review its measured signals below. A fired alert is a measured signal, not a confirmed root cause.
      </Notice>
    )}
    <HostWorkspace refreshKey={hostRefresh} fleet={fleet} failure={fleetError} openIncidents={openIncidents} incidentsStale={!!incidentsError} incidents={incidents} onOpenIncident={openIncident} inspectHost={inspectHost} onInspectionHandled={onInspectionHandled} onFleetRefresh={refreshFleet} />
  </>;
}
