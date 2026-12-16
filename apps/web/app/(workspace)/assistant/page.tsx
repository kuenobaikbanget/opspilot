"use client";

import { AssistantChat } from "../../../components/assistant-chat";
import { usePrivacyConsent } from "../use-privacy-consent";
import { useProviders } from "../use-providers";
import { WorkspaceHeader } from "../workspace-header";

export default function AssistantPage() {
  const privacy = usePrivacyConsent();
  const providers = useProviders();
  return <>
    <WorkspaceHeader
      title="Assistant"
      description="Streaming AI chat over read-only fleet data. Tool calls are measured; answers are hypotheses until you confirm them."
    />
    <AssistantChat
      consent={privacy.consent}
      consentLoading={privacy.loading}
      consentError={privacy.error}
      onConsentRefresh={() => void privacy.refresh()}
      providers={providers.providers}
      providersLoading={providers.loading}
    />
  </>;
}
