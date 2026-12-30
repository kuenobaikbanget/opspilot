"use client";

import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import {
  NOTIFICATION_CHANNEL_KINDS,
  NOTIFICATION_CHANNEL_LIMIT,
  NOTIFICATION_EVENT_TYPES,
  type CreateNotificationChannelRequest,
  type NotificationChannel,
  type NotificationChannelKind,
  type NotificationDelivery,
  type NotificationEventType,
} from "@opspilot/contracts";
import {
  ApiError,
  createNotificationChannel,
  deleteNotificationChannel,
  testNotificationChannel,
  updateNotificationChannel,
} from "../lib/api";
import { AsciiLoading } from "./ascii-card-reveal";
import { Badge, Button, Field, Input, Notice, Panel, Select } from "./ui";

type Props = {
  channels: NotificationChannel[];
  deliveries: NotificationDelivery[];
  encryptionConfigured: boolean;
  loading: boolean;
  error: string;
  onRefresh: () => Promise<void>;
};

type Draft = { name: string; kind: NotificationChannelKind; targetUrl: string; eventTypes: NotificationEventType[]; enabled: boolean };
type Errors = Partial<Record<"name" | "kind" | "targetUrl" | "eventTypes", string>>;

const emptyDraft = (): Draft => ({ name: "", kind: "webhook", targetUrl: "", eventTypes: ["threshold_breach", "config_drift", "endpoint_down", "incident_created", "security_alert"], enabled: true });
const kindLabels: Record<NotificationChannelKind, string> = { webhook: "Generic webhook", slack: "Slack", discord: "Discord" };
const eventLabels: Record<NotificationEventType, string> = {
  threshold_breach: "Threshold breach",
  config_drift: "Config drift",
  endpoint_down: "Endpoint down",
  incident_created: "Other incidents",
  channel_test: "Channel tests (internal)",
  security_alert: "Security alert",
};
const statusTone: Record<string, "success" | "danger" | "warning" | "neutral"> = {
  sent: "success", failed: "danger", pending: "warning", running: "neutral",
};

function LastTest({ channel }: { channel: NotificationChannel }) {
  const test = channel.lastTestStatus;
  if (!test) return <span className="muted">Not tested</span>;
  return <div className="notification-test-result">
    <Badge tone={test === "sent" ? "success" : test === "failed" ? "danger" : "warning"}>{test}</Badge>
    {channel.lastTestAt && <small>Finished <time dateTime={channel.lastTestAt}>{new Date(channel.lastTestAt).toLocaleString()}</time></small>}
    {test === "failed" && channel.lastTestErrorCode && <small>{channel.lastTestErrorCode}</small>}
  </div>;
}

export function NotificationChannels({ channels, deliveries, encryptionConfigured, loading, error, onRefresh }: Props) {
  const [editor, setEditor] = useState<{ channel: NotificationChannel | null } | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [errors, setErrors] = useState<Errors>({});
  const [message, setMessage] = useState("");
  const [actionError, setActionError] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const clear = () => { setDraft(emptyDraft()); setEditor(null); setDeleting(null); };
    window.addEventListener("opspilot-unauthorized", clear);
    return () => {
      mounted.current = false;
      window.removeEventListener("opspilot-unauthorized", clear);
    };
  }, []);
  useEffect(() => { if (editor) editorHeading.current?.focus(); }, [editor]);
  useEffect(() => {
    if (editor || pending !== null || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (trigger.current?.isConnected && !trigger.current.disabled) trigger.current.focus();
    else heading.current?.focus();
  }, [editor, pending]);

  const locked = !encryptionConfigured || !!error || pending !== null;

  function openEditor(channel: NotificationChannel | null, button: HTMLButtonElement) {
    trigger.current = button;
    setDraft(channel
      ? { name: channel.name, kind: channel.kind, targetUrl: "", eventTypes: [...channel.eventTypes], enabled: channel.enabled }
      : emptyDraft());
    setErrors({}); setActionError(""); setMessage(""); setDeleting(null);
    setEditor({ channel });
  }
  function closeEditor() {
    restoreFocus.current = true;
    setDraft(emptyDraft()); setEditor(null); setErrors({});
  }
  function toggleEventType(eventType: NotificationEventType) {
    setDraft(old => ({
      ...old,
      eventTypes: old.eventTypes.includes(eventType)
        ? old.eventTypes.filter(item => item !== eventType)
        : [...old.eventTypes, eventType],
    }));
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!editor || locked) return;
    const next: Errors = {};
    const name = draft.name.trim();
    const targetUrl = draft.targetUrl.trim();
    if (!name || name.length > 80) next.name = "Enter a name between 1 and 80 characters.";
    if (!draft.eventTypes.length) next.eventTypes = "Select at least one event type.";
    const editing = editor.channel !== null;
    if (!editing && !targetUrl) next.targetUrl = "Enter the webhook URL. It is stored encrypted and never shown again.";
    if (targetUrl && (targetUrl.length > 2048 || /[\s\p{Cc}]/u.test(targetUrl))) next.targetUrl = "Enter a URL of at most 2048 characters without whitespace or control characters.";
    setErrors(next);
    if (Object.keys(next).length) {
      document.getElementById(`channel-${Object.keys(next)[0]}`)?.focus();
      return;
    }
    const payload: CreateNotificationChannelRequest = { name, kind: draft.kind, targetUrl, eventTypes: draft.eventTypes, enabled: draft.enabled };
    setPending("save"); setActionError(""); setMessage("");
    try {
      if (editing) {
        const update: Partial<CreateNotificationChannelRequest> = { name, kind: draft.kind, eventTypes: draft.eventTypes, enabled: draft.enabled };
        if (targetUrl) update.targetUrl = targetUrl; // blank keeps the stored URL
        await updateNotificationChannel(editor.channel!.id, update);
        setMessage("Channel saved. If you entered a new webhook URL it replaced the stored one; the stored URL is never re-displayed.");
      } else {
        await createNotificationChannel(payload);
        setMessage("Channel saved. The webhook URL is stored encrypted on the server and is never returned to this browser.");
      }
      if (!mounted.current) return;
      closeEditor();
      await onRefresh();
    } catch (cause) {
      if (!mounted.current) return;
      const apiError = cause instanceof ApiError ? cause : null;
      if (apiError?.code === "invalid_target") setErrors({ targetUrl: "The URL was rejected: only public HTTPS webhook URLs without credentials, query or fragment are allowed." });
      else if (apiError?.code === "credential_unavailable") setActionError("Server encryption is unavailable. Ask the administrator to configure AI_PROVIDER_ENCRYPTION_KEY on the Hub and Worker.");
      else setActionError(cause instanceof Error ? cause.message : "Unable to save the channel.");
    } finally { if (mounted.current) setPending(null); }
  }
  async function runAction(channel: NotificationChannel, action: "test" | "toggle" | "delete") {
    setPending(`${action}:${channel.id}`); setActionError(""); setMessage("");
    try {
      if (action === "test") await testNotificationChannel(channel.id);
      else if (action === "toggle") await updateNotificationChannel(channel.id, { enabled: !channel.enabled });
      else await deleteNotificationChannel(channel.id);
      if (!mounted.current) return;
      if (action === "delete") {
        setDeleting(null);
        if (editor?.channel?.id === channel.id) { setDraft(emptyDraft()); setEditor(null); }
        heading.current?.focus();
        setMessage("Channel deleted. Its queued deliveries were removed with it.");
      } else if (action === "test") setMessage("Test notification queued. The Worker sends a synthetic payload only; watch the deliveries below.");
      else setMessage(`Channel ${channel.enabled ? "disabled" : "enabled"}.`);
      await onRefresh();
    } catch (cause) {
      if (mounted.current) setActionError(cause instanceof Error ? cause.message : "The channel action failed.");
    } finally { if (mounted.current) setPending(null); }
  }

  return <>
    <Panel className="notification-channels" role="region" aria-labelledby="notification-channels-title">
      <div className="panel-head notification-channels-head">
        <div><h2 id="notification-channels-title" ref={heading} tabIndex={-1}>Notification channels</h2><p>Send incident and endpoint alerts to your own HTTPS webhooks. Webhook URLs are stored encrypted; only the host is ever shown.</p></div>
        <Button variant="primary" disabled={locked || loading || channels.length >= NOTIFICATION_CHANNEL_LIMIT} onClick={e => openEditor(null, e.currentTarget)}>Add channel</Button>
      </div>
      {loading && (channels.length || error
        ? <p className="muted" role="status">Refreshing notification channels…</p>
        : <AsciiLoading label="Loading notification channels…" lines={3} />)}
      {error && <Notice tone="danger" role="alert"><p>{error} Previously loaded channels may be stale.</p><Button size="sm" onClick={() => void onRefresh()} disabled={loading}>Retry refresh</Button></Notice>}
      {!loading && !error && !encryptionConfigured && <Notice tone="warning">Server encryption is not configured. Set a valid AI_PROVIDER_ENCRYPTION_KEY on the Hub and Worker to enable channels. No key is entered in this browser.</Notice>}
      {actionError && <Notice tone="danger" role="alert">{actionError}</Notice>}
      {message && <Notice tone="info" role="status">{message}</Notice>}
      <p id="channel-test-disclosure" className="muted small">Test: queues one synthetic notification to this channel. Only public HTTPS destinations are accepted; private, loopback and metadata addresses are blocked server-side.</p>
      {channels.length ? <div className="provider-table-scroll" role="region" aria-label="Notification channels" tabIndex={0} aria-busy={loading}>
        <table className="provider-table"><thead><tr><th scope="col">Name / kind</th><th scope="col">Destination host</th><th scope="col">Events</th><th scope="col">Enabled</th><th scope="col">Last test</th><th scope="col">Actions</th></tr></thead>
          <tbody>{channels.map(channel => <Fragment key={channel.id}><tr>
            <th scope="row"><strong>{channel.name}</strong><small>{kindLabels[channel.kind]}</small></th>
            <td className="provider-endpoint">{channel.targetHost}</td>
            <td><small>{channel.eventTypes.map(event => eventLabels[event] ?? event).join(", ")}</small></td>
            <td><Badge tone="neutral">{channel.enabled ? "Enabled" : "Disabled"}</Badge></td>
            <td><LastTest channel={channel} /></td>
            <td><div className="provider-actions">
              <Button size="sm" disabled={locked} aria-label={`Edit ${channel.name}`} onClick={e => openEditor(channel, e.currentTarget)}>Edit</Button>
              <Button size="sm" disabled={locked || !channel.enabled || pending === `test:${channel.id}`} loading={pending === `test:${channel.id}`} aria-label={`Send test notification to ${channel.name}`} aria-describedby="channel-test-disclosure" onClick={() => void runAction(channel, "test")}>Test</Button>
              <Button size="sm" disabled={locked} loading={pending === `toggle:${channel.id}`} aria-label={`${channel.enabled ? "Disable" : "Enable"} ${channel.name}`} onClick={() => void runAction(channel, "toggle")}>{channel.enabled ? "Disable" : "Enable"}</Button>
              <Button size="sm" variant="danger" disabled={locked} aria-label={`Delete ${channel.name}`} aria-expanded={deleting === channel.id} aria-controls={`channel-delete-${channel.id}`} onClick={() => { setDeleting(channel.id); setActionError(""); }}>Delete</Button>
            </div></td>
          </tr>{deleting === channel.id && <tr><td colSpan={6}><div className="provider-delete-confirm" id={`channel-delete-${channel.id}`}>
            <p>Delete <strong>{channel.name}</strong> ({channel.targetHost})? The stored webhook URL is destroyed and queued deliveries are removed.</p>
            <div className="provider-actions"><Button variant="danger" size="sm" loading={pending === `delete:${channel.id}`} disabled={locked} onClick={() => void runAction(channel, "delete")}>Confirm delete {channel.name}</Button><Button size="sm" disabled={pending !== null} onClick={() => { setDeleting(null); document.querySelector<HTMLButtonElement>(`[aria-controls="channel-delete-${channel.id}"]`)?.focus(); }}>Cancel delete</Button></div>
          </div></td></tr>}</Fragment>)}
        </tbody>
      </table>
    </div> : !loading && !error && <div className="empty">No notification channels yet. Add a channel to receive incident and endpoint alerts on your own webhook.</div>}
      {channels.length >= NOTIFICATION_CHANNEL_LIMIT && <p className="muted small">The {NOTIFICATION_CHANNEL_LIMIT}-channel limit has been reached. Delete an unused channel before adding another.</p>}
      {editor && <form className="provider-editor" onSubmit={save} noValidate>
        <h3 ref={editorHeading} tabIndex={-1}>{editor.channel ? `Edit ${editor.channel.name}` : "Add channel"}</h3>
        <div className="provider-form-grid">
          <Field id="channel-name" label="Name" error={errors.name} required><Input id="channel-name" value={draft.name} maxLength={80} disabled={pending !== null} required aria-invalid={!!errors.name} onChange={e => setDraft(old => ({ ...old, name: e.target.value }))} /></Field>
          <Field id="channel-kind" label="Channel kind" hint="Selects the outbound payload format." required><Select id="channel-kind" value={draft.kind} disabled={pending !== null} required onChange={e => setDraft(old => ({ ...old, kind: e.target.value as NotificationChannelKind }))}>{NOTIFICATION_CHANNEL_KINDS.map(kind => <option key={kind} value={kind}>{kindLabels[kind]}</option>)}</Select></Field>
          <Field id="channel-targetUrl" label="Webhook URL" hint={editor.channel ? "Leave blank to keep the stored URL. Entering a new URL replaces it; the stored URL is never shown again." : "Stored encrypted on the server (AES-256-GCM). Never returned to this browser."} error={errors.targetUrl} required={!editor.channel}><Input id="channel-targetUrl" type="password" autoComplete="off" spellCheck={false} placeholder={editor.channel ? "unchanged" : "https://hooks.slack.com/services/…"} value={draft.targetUrl} maxLength={2048} disabled={pending !== null} required={!editor.channel} aria-invalid={!!errors.targetUrl} onChange={e => setDraft(old => ({ ...old, targetUrl: e.target.value }))} /></Field>
          <Field id="channel-eventTypes" label="Events" hint="Only enabled channels receive these events." error={errors.eventTypes}>
            <div className="channel-event-types" role="group" aria-label="Subscribed event types">
              {NOTIFICATION_EVENT_TYPES.filter(event => event !== "channel_test").map(event => (
                <label key={event} className="channel-event-type"><input type="checkbox" checked={draft.eventTypes.includes(event)} disabled={pending !== null} onChange={() => toggleEventType(event)} /> {eventLabels[event]}</label>
              ))}
            </div>
          </Field>
          <Field id="channel-enabled" label="Enabled" hint="Disabled channels receive nothing and cannot be tested."><input id="channel-enabled" type="checkbox" checked={draft.enabled} disabled={pending !== null} onChange={e => setDraft(old => ({ ...old, enabled: e.target.checked }))} /></Field>
        </div>
        <div className="provider-actions"><Button type="submit" variant="primary" loading={pending === "save"} disabled={locked}>Save channel</Button><Button disabled={pending !== null} onClick={closeEditor}>Cancel</Button></div>
      </form>}
    </Panel>

    <Panel className="notification-deliveries" role="region" aria-labelledby="notification-deliveries-title">
      <div className="panel-head"><div><h2 id="notification-deliveries-title">Recent deliveries</h2><p>Outbound attempts by the Worker. Payloads are redacted before sending and never shown here.</p></div></div>
      {deliveries.length ? <div className="provider-table-scroll" role="region" aria-label="Recent notification deliveries" tabIndex={0}>
        <table className="provider-table"><thead><tr><th scope="col">Channel</th><th scope="col">Event</th><th scope="col">Status</th><th scope="col">Attempts</th><th scope="col">Last result</th><th scope="col">Summary</th><th scope="col">When</th></tr></thead>
          <tbody>{deliveries.map(delivery => <tr key={delivery.id}>
            <th scope="row"><strong>{delivery.channelName}</strong><small>{delivery.channelKind} · {delivery.dedupKey}</small></th>
            <td>{eventLabels[delivery.eventType] ?? delivery.eventType}</td>
            <td><Badge tone={statusTone[delivery.status] ?? "neutral"}>{delivery.status}</Badge></td>
            <td>{delivery.attempts}/{delivery.maxAttempts}</td>
            <td><small>{delivery.lastHttpStatus !== null ? `HTTP ${delivery.lastHttpStatus}` : ""}{delivery.lastErrorCode ? ` ${delivery.lastErrorCode}` : ""}{!delivery.lastHttpStatus && !delivery.lastErrorCode ? "—" : ""}</small></td>
            <td className="notification-summary"><small>{delivery.payloadSummary}</small></td>
            <td><small>{delivery.sentAt ? `sent ${new Date(delivery.sentAt).toLocaleString()}` : new Date(delivery.createdAt).toLocaleString()}</small></td>
          </tr>)}
        </tbody>
      </table>
    </div> : <div className="empty">No deliveries yet. Create a channel and trigger a test or an incident.</div>}
    </Panel>
  </>;
}
