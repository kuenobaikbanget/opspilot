"use client";

import { useEffect } from "react";
import { NotificationChannels } from "../../../components/notification-channels";
import { useNotifications } from "../use-notifications";
import { WorkspaceHeader } from "../workspace-header";

export default function NotificationsPage() {
  const { channels, deliveries, encryptionConfigured, loading, error, refresh } = useNotifications();
  const activeTest = channels.some(c => c.lastTestStatus === "queued" || c.lastTestStatus === "running");
  useEffect(() => {
    if (!activeTest) return;
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [activeTest, refresh]);

  return <>
    <WorkspaceHeader title="Notifications" description="Outbound alert channels: encrypted webhook destinations for incidents and endpoint outages. Stored URLs are never re-displayed." />
    <NotificationChannels channels={channels} deliveries={deliveries} encryptionConfigured={encryptionConfigured} loading={loading} error={error} onRefresh={refresh} />
  </>;
}
