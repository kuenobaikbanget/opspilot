"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { NotificationChannel, NotificationDelivery } from "@opspilot/contracts";
import { ApiError, listNotificationChannels, listNotificationDeliveries } from "../../lib/api";

export function useNotifications() {
  const [channels, setChannels] = useState<NotificationChannel[]>([]);
  const [deliveries, setDeliveries] = useState<NotificationDelivery[]>([]);
  const [encryptionConfigured, setEncryptionConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const scope = useRef<AbortController | null>(null);
  const pending = useRef<Promise<void> | null>(null);
  const queued = useRef<Promise<void> | null>(null);

  const runRefresh = useCallback((): Promise<void> => {
    const signal = scope.current?.signal;
    if (!signal || signal.aborted) return Promise.resolve();
    setLoading(true);
    let current: Promise<void> | undefined;
    current = (async () => {
      try {
        const [channelsData, deliveriesData] = await Promise.all([
          listNotificationChannels(signal),
          listNotificationDeliveries({ limit: 50 }, signal),
        ]);
        if (signal.aborted) return;
        setChannels(channelsData.channels);
        setEncryptionConfigured(channelsData.encryptionConfigured);
        setDeliveries(deliveriesData);
        setError("");
      } catch (cause) {
        if (!signal.aborted && !(cause instanceof ApiError && cause.status === 401)) {
          setError(cause instanceof Error ? cause.message : "Notification channels could not be loaded.");
        }
      } finally {
        if (current && pending.current === current) pending.current = null;
        if (!signal.aborted && !queued.current) setLoading(false);
      }
    })();
    pending.current = current;
    return current;
  }, []);

  const refresh = useCallback((): Promise<void> => {
    const signal = scope.current?.signal;
    if (!signal || signal.aborted) return Promise.resolve();
    if (pending.current) {
      if (!queued.current) {
        queued.current = pending.current.then(() => {
          queued.current = null;
          if (scope.current?.signal !== signal || signal.aborted) return;
          return runRefresh();
        });
      }
      return queued.current;
    }
    return runRefresh();
  }, [runRefresh]);

  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    void refresh();
    const timer = setInterval(() => void refresh(), 10000);
    return () => { controller.abort(); pending.current = null; queued.current = null; clearInterval(timer); };
  }, [refresh]);

  return { channels, deliveries, encryptionConfigured, loading, error, refresh };
}
