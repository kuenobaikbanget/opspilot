"use client";

import { useCallback, useEffect, useState } from "react";
import { parseThresholdsUpdate } from "@opspilot/contracts";
import type { HostWithLifecycle } from "@opspilot/contracts/host-lifecycle";
import { percent, resources } from "../lib/host-pressure";
import { ApiError, deleteHost, getHostThresholds, resetHostThresholds, revokeAgent, rotateAgentCredential, updateHostThresholds, type HostThresholdsPayload } from "../lib/api";
import { AsciiLoading } from "./ascii-card-reveal";
import { Badge, Button, Field, Input, Notice } from "./ui";

export type ThresholdFieldResult =
  | { ok: true; value: number | null }
  | { ok: false; error: string };

/**
 * Parses one threshold input: empty disables the limit (null); otherwise a finite
 * number in 0-100 is required. Returns the parsed value or a validation error.
 */
export function parseThresholdField(raw: string): ThresholdFieldResult {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: null };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    return { ok: false, error: "Enter a whole or decimal number between 0 and 100, or leave empty to disable the limit." };
  }
  return { ok: true, value: parsed };
}

const conditionTone = { ok: "success", breaching: "warning", breached: "danger", cooldown: "info" } as const;

const lifecycleActions = [
  {
    id: "rotate",
    label: "Rotate credential",
    confirm: "Rotate the agent credential? The old secret stops working immediately.",
    confirmLabel: "Confirm rotate",
    describedBy: "rotate-confirm",
    idleVariant: "secondary",
    blockWhenRevoked: true,
  },
  {
    id: "revoke",
    label: "Revoke agent",
    confirm: "Revoke this agent? It can no longer connect until re-enrolled.",
    confirmLabel: "Confirm revoke",
    describedBy: "revoke-confirm",
    idleVariant: "danger",
    blockWhenRevoked: true,
  },
  {
    id: "delete",
    label: "Delete host",
    confirm: "Delete this host permanently? Its agent, metrics, incidents and evidence are removed.",
    confirmLabel: "Confirm delete",
    describedBy: "delete-confirm",
    idleVariant: "danger",
    blockWhenRevoked: false,
  },
] as const;

type LifecycleAction = (typeof lifecycleActions)[number]["id"];

function PendingAction({
  action,
  pending,
  busy,
  revoked,
  onAsk,
  onConfirm,
  onCancel,
}: {
  action: (typeof lifecycleActions)[number];
  pending: boolean;
  busy: boolean;
  revoked: boolean;
  onAsk: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (pending) {
    return (
      <div className="lifecycle-confirm">
        <span id={action.describedBy}>{action.confirm}</span>
        <Button size="sm" variant="danger" loading={busy} aria-describedby={action.describedBy} onClick={onConfirm}>{action.confirmLabel}</Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    );
  }
  return (
    <Button size="sm" variant={action.idleVariant} disabled={busy || (action.blockWhenRevoked && revoked)} onClick={onAsk}>{action.label}</Button>
  );
}

type HostControlsProps = {
  host: HostWithLifecycle;
  defaults: HostThresholdsPayload["thresholds"];
  onFleetRefresh: () => void;
  onHostDeleted: () => void;
};

/**
 * Per-host threshold overrides and agent/host lifecycle controls. Destructive actions
 * always require an inline confirmation first; the rotated agent secret is held in
 * memory only and cleared on dismiss, host switch (remount via key), unmount, or an
 * `opspilot-unauthorized` event.
 */
export function HostControls({ host, defaults, onFleetRefresh, onHostDeleted }: HostControlsProps) {
  const [thresholds, setThresholds] = useState<HostThresholdsPayload | null>(null);
  const [thresholdsError, setThresholdsError] = useState("");
  const [draft, setDraft] = useState({ cpu_percent: "", memory_percent: "", disk_percent: "" });
  const [fieldError, setFieldError] = useState("");
  const [thresholdBusy, setThresholdBusy] = useState(false);
  const [thresholdNotice, setThresholdNotice] = useState("");
  const [confirm, setConfirm] = useState<LifecycleAction | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [lifecycleError, setLifecycleError] = useState("");
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadThresholds = useCallback(async (hostId: string, signal?: AbortSignal) => {
    try {
      const payload = await getHostThresholds(hostId, signal);
      if (signal?.aborted) return;
      setThresholds(payload);
      setThresholdsError("");
      setDraft({
        cpu_percent: payload.thresholds.cpu_percent === null ? "" : String(payload.thresholds.cpu_percent),
        memory_percent: payload.thresholds.memory_percent === null ? "" : String(payload.thresholds.memory_percent),
        disk_percent: payload.thresholds.disk_percent === null ? "" : String(payload.thresholds.disk_percent),
      });
    } catch (cause) {
      if (!signal?.aborted && !(cause instanceof ApiError && cause.status === 401)) {
        setThresholdsError(cause instanceof Error ? cause.message : "Thresholds could not be loaded.");
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setThresholds(null);
    setThresholdsError("");
    setThresholdNotice("");
    setFieldError("");
    setConfirm(null);
    setRotatedSecret(null);
    void loadThresholds(host.id, controller.signal);
    return () => controller.abort();
  }, [host.id, loadThresholds]);

  // The one-time rotated secret must never survive an auth failure.
  useEffect(() => {
    const clear = () => setRotatedSecret(null);
    window.addEventListener("opspilot-unauthorized", clear);
    return () => window.removeEventListener("opspilot-unauthorized", clear);
  }, []);

  async function saveThresholds() {
    const parsed = (Object.keys(draft) as (keyof typeof draft)[]).map(key => ({ key, result: parseThresholdField(draft[key]) }));
    const invalid = parsed.find(entry => !entry.result.ok);
    if (invalid && !invalid.result.ok) {
      const label = resources.find(resource => resource.key === invalid.key)?.label ?? invalid.key;
      setFieldError(`${label}: ${invalid.result.error}`);
      return;
    }
    const payload: Record<string, number | null> = {};
    for (const entry of parsed) {
      if (entry.result.ok) payload[entry.key] = entry.result.value;
    }
    const update = parseThresholdsUpdate(payload);
    if (!update) {
      setFieldError("Enter a whole or decimal number between 0 and 100, or leave empty to disable the limit.");
      return;
    }
    setFieldError("");
    setThresholdBusy(true);
    setThresholdNotice("");
    try {
      await updateHostThresholds(host.id, update);
      setThresholdNotice("Per-host threshold overrides saved.");
      await loadThresholds(host.id);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setThresholdsError(cause instanceof Error ? cause.message : "Thresholds could not be saved.");
      }
    } finally {
      setThresholdBusy(false);
    }
  }

  async function resetThresholds() {
    setThresholdBusy(true);
    setThresholdNotice("");
    setThresholdsError("");
    try {
      await resetHostThresholds(host.id);
      setThresholdNotice("Overrides removed; workspace defaults apply again.");
      await loadThresholds(host.id);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setThresholdsError(cause instanceof Error ? cause.message : "Thresholds could not be reset.");
      }
    } finally {
      setThresholdBusy(false);
    }
  }

  async function runLifecycle(action: LifecycleAction) {
    setLifecycleBusy(true);
    setLifecycleError("");
    try {
      if (action === "rotate") {
        const result = await rotateAgentCredential(host.id);
        // One-time secret: memory only, never storage/URL; cleared on dismiss/host change/unmount/unauthorized.
        setRotatedSecret(result.agentSecret);
        setCopied(false);
      } else if (action === "revoke") {
        await revokeAgent(host.id);
        onFleetRefresh();
      } else {
        await deleteHost(host.id);
        onHostDeleted();
        return;
      }
      setConfirm(null);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setLifecycleError(cause instanceof Error ? cause.message : "The lifecycle action failed.");
      }
    } finally {
      setLifecycleBusy(false);
    }
  }

  async function copySecret() {
    if (!rotatedSecret) return;
    try {
      await navigator.clipboard?.writeText(rotatedSecret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const overridden = thresholds?.overridden ?? false;
  const conditions = thresholds?.conditions ?? [];
  const thresholdLabel = (key: keyof typeof draft) => resources.find(resource => resource.key === key)?.label ?? key;

  return (
    <section className="inspector-lifecycle" aria-labelledby="host-controls-title">
      <h3 id="host-controls-title">Host controls &amp; thresholds</h3>

      <div className="threshold-editor">
        <div className="threshold-editor-head">
          <h4>Alert thresholds</h4>
          <Badge tone={overridden ? "warning" : "neutral"}>{overridden ? "Per-host override active" : "Workspace defaults"}</Badge>
        </div>
        <p className="tiny muted">
          Effective limits in percent (empty = disabled). Workspace defaults: CPU {percent(defaults.cpu_percent ?? null)} · Memory {percent(defaults.memory_percent ?? null)} · Disk {percent(defaults.disk_percent ?? null)}.
        </p>
        {conditions.length > 0 && (
          <p className="threshold-conditions" aria-label="Persisted alert condition states">
            {conditions.map(condition => (
              <Badge key={condition.metric} tone={conditionTone[condition.state] ?? "neutral"}>
                {condition.metric}: {condition.state}{condition.consecutive > 0 ? ` ×${condition.consecutive}` : ""}
              </Badge>
            ))}
          </p>
        )}
        {thresholdsError && <Notice tone="warning" role="alert">{thresholdsError}</Notice>}
        {thresholdNotice && <Notice tone="success" role="status">{thresholdNotice}</Notice>}
        {fieldError && <Notice tone="danger" role="alert">{fieldError}</Notice>}
        {!thresholds && !thresholdsError ? <AsciiLoading label="Loading thresholds…" lines={2} widths={["90%", "70%"]} />
          : (
            <div className="threshold-fields">
              {(["cpu_percent", "memory_percent", "disk_percent"] as const).map(key => (
                <Field key={key} id={`threshold-${key}`} label={`${thresholdLabel(key)} limit (%)`} hint={`Default ${percent(defaults[key] ?? null)}`}>
                  <Input id={`threshold-${key}`} type="text" inputMode="decimal" value={draft[key]} disabled={thresholdBusy} placeholder="Disabled"
                    aria-label={`${thresholdLabel(key)} threshold percent, empty to disable`}
                    onChange={e => setDraft(current => ({ ...current, [key]: e.target.value }))} />
                </Field>
              ))}
              <div className="threshold-actions">
                <Button size="sm" variant="primary" loading={thresholdBusy} disabled={!thresholds} onClick={() => void saveThresholds()}>Save overrides</Button>
                <Button size="sm" variant="secondary" loading={thresholdBusy} disabled={!thresholds || !overridden} onClick={() => void resetThresholds()}>Reset to defaults</Button>
              </div>
            </div>
          )}
      </div>

      <div className="host-lifecycle-controls">
        <h4>Agent &amp; host lifecycle</h4>
        {lifecycleError && <Notice tone="danger" role="alert">{lifecycleError}</Notice>}
        <p className="tiny muted">These actions are audited server-side and take effect immediately.</p>
        <div className="lifecycle-actions">
          {lifecycleActions.map(action => (
            <PendingAction
              key={action.id}
              action={action}
              pending={confirm === action.id}
              busy={lifecycleBusy}
              revoked={!!host.revoked_at}
              onAsk={() => { setConfirm(action.id); setLifecycleError(""); }}
              onConfirm={() => void runLifecycle(action.id)}
              onCancel={() => setConfirm(null)}
            />
          ))}
        </div>
        {rotatedSecret && (
          <div className="rotated-secret" role="alert">
            <p><strong>New agent credential — shown once.</strong> Copy it now; it cannot be retrieved again and is never stored by this page.</p>
            <code className="rotated-secret-value" aria-label="One-time agent secret">{rotatedSecret}</code>
            <div className="lifecycle-actions">
              <Button size="sm" variant="secondary" onClick={() => void copySecret()}>{copied ? "Copied" : "Copy"}</Button>
              <Button size="sm" variant="ghost" onClick={() => setRotatedSecret(null)}>Dismiss</Button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
