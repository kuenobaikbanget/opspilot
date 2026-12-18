"use client";

import { SkillsManager } from "../../../components/skills-manager";
import { WorkspaceHeader } from "../workspace-header";

export default function SkillsPage() {
  return <>
    <WorkspaceHeader
      title="Skills & Persona"
      description="Define the assistant's Soul (persona + fleet context) and manage skill playbooks as Markdown."
    />
    <SkillsManager />
  </>;
}
