"use client";

import { useRouter } from "next/navigation";
import { ServerOnboarding } from "../../../components/server-onboarding";
import { useWorkspace } from "../workspace";
import { WorkspaceNotices } from "../workspace-header";

export default function ConnectPage() {
  const router = useRouter();
  const { fleet, fleetError, refreshFleet } = useWorkspace();
  return <>
    <WorkspaceNotices />
    <ServerOnboarding onBack={() => router.push("/hosts")} fleet={fleet} fleetError={fleetError} onRefresh={refreshFleet} />
  </>;
}
