"use client";

import { CreateIncidentForm, IncidentWorkspace } from "./incident-workspace";
import { WorkspaceIcon } from "../../../components/workspace-shell";
import { useWorkspace } from "../workspace";

export default function IncidentsPage() {
  const { incidents, openIncidents } = useWorkspace();
  return (
    <IncidentWorkspace
      incidents={incidents}
      openCount={openIncidents}
      title="From signal to resolution."
      description="Review measured evidence, investigate, and record what fixed the incident."
      queueTitle="Needs attention"
      emptyNoun="incidents"
      followSelection
      headerActions={<a className="workspace-action-link" href="#create-incident"><WorkspaceIcon name="add" />Create incident</a>}
    >
      <CreateIncidentForm />
    </IncidentWorkspace>
  );
}
