"use client";

import { useState } from "react";
import { DriftTimeline } from "../../../components/drift-timeline";
import { Button } from "../../../components/ui";
import { WorkspaceIcon } from "../../../components/workspace-shell";
import { useWorkspace } from "../workspace";
import { WorkspaceHeader } from "../workspace-header";
import { IncidentWorkspace } from "../incidents/incident-workspace";

export default function DriftPage() {
  const { fleet, incidents, openIncidents, openIncident, refresh } = useWorkspace();
  const [view, setView] = useState<"timeline" | "incidents">("timeline");
  const driftIncidents = incidents.filter((incident) => incident.category === "config_drift");
  const driftOpen = driftIncidents.filter((incident) => incident.status === "open").length;

  if (view === "incidents") {
    return <>
      <div className="drift-view-switch">
        <Button size="sm" variant="ghost" onClick={() => setView("timeline")}><WorkspaceIcon name="back" />Drift timeline &amp; diffs</Button>
      </div>
      <IncidentWorkspace
        incidents={driftIncidents}
        openCount={openIncidents === null ? null : driftOpen}
        title="Configuration drift"
        description="Recorded configuration hash changes. Correlation is not causation."
        queueTitle="Recorded hash changes"
        emptyNoun="drift records"
      />
    </>;
  }

  return <>
    <WorkspaceHeader
      title="Configuration drift"
      description="Observable drift timeline with redacted semantic diffs for allowlisted config files. Correlation is not causation."
      summary={{ open: driftOpen }}
      onRefresh={() => void refresh()}
    />
    <DriftTimeline
      hosts={fleet?.hosts ?? []}
      onOpenIncident={openIncident}
      onViewIncidents={() => setView("incidents")}
      onRefresh={() => void refresh()}
    />
  </>;
}
