"use client";

import { useCallback, useEffect, useState } from "react";
import { AsciiLoading } from "./ascii-card-reveal";
import { Badge, Button, Notice, Panel } from "./ui";
import { ApiError, listAuthSessions, logoutAllOtherSessions, revokeAuthSession, type AuthSession } from "../lib/api";

type Read = { sessions: AuthSession[] } | { error: string } | null;

/** Pure view-model for one session row: revoked state and whether it may be revoked. */
export function sessionPermissions(session: AuthSession): { revoked: boolean; canRevoke: boolean } {
  const revoked = session.revoked_at !== null;
  // The current session can never be revoked from this list; revoked rows are done.
  return { revoked, canRevoke: !revoked && !session.current };
}

const stamp = (value: string | null) => (value ? new Date(value).toLocaleString() : "Not recorded");

export function SessionManager() {
  const [read, setRead] = useState<Read>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [notice, setNotice] = useState("");

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const sessions = await listAuthSessions(signal);
      if (!signal?.aborted) {
        setRead({ sessions });
        setError("");
      }
    } catch (cause) {
      if (!signal?.aborted && !(cause instanceof ApiError && cause.status === 401)) {
        setRead({ error: cause instanceof Error ? cause.message : "Sessions could not be loaded." });
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function act(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(message);
      setConfirmRevokeId(null);
      setConfirmAll(false);
      await load();
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setError(cause instanceof Error ? cause.message : "The session action failed.");
      }
    } finally {
      setBusy(false);
    }
  }

  const sessions = read && "sessions" in read ? read.sessions : [];
  const active = sessions.filter(s => !sessionPermissions(s).revoked);
  const revoked = sessions.filter(s => sessionPermissions(s).revoked);

  return (
    <Panel className="session-manager" role="region" aria-labelledby="sessions-title">
      <div className="panel-head">
        <div>
          <h2 id="sessions-title">Admin sessions</h2>
          <p className="muted">Server-side sign-in sessions. Revoked sessions are rejected even with a valid cookie.</p>
        </div>
        <div className="session-manager-actions">
          <Button size="sm" disabled={busy} onClick={() => void load()}>Refresh</Button>
          {active.some(s => sessionPermissions(s).canRevoke) && (
            confirmAll ? (
              <>
                <span className="session-confirm-label" id="logout-all-confirm">Sign out every other session?</span>
                <Button size="sm" variant="danger" loading={busy} aria-describedby="logout-all-confirm" onClick={() => void act(() => logoutAllOtherSessions(), "All other sessions were signed out.")}>Confirm sign out</Button>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirmAll(false)}>Cancel</Button>
              </>
            ) : (
              <Button size="sm" variant="secondary" disabled={busy || !active.some(s => sessionPermissions(s).canRevoke)} onClick={() => setConfirmAll(true)}>Sign out all other sessions</Button>
            )
          )}
        </div>
      </div>
      {error && <Notice tone="danger" role="alert">{error}</Notice>}
      {notice && <Notice tone="success" role="status">{notice}</Notice>}
      {!read ? <AsciiLoading label="Loading sessions…" lines={3} />
        : "error" in read ? <Notice tone="warning" role="alert">Sessions unavailable: {read.error}</Notice>
        : sessions.length === 0 ? <p className="empty">No sessions recorded yet.</p>
        : (
          <>
            <ul className="session-list">
              {sessions.map(session => {
                const permissions = sessionPermissions(session);
                return (
                  <li key={session.id} className={`session-card${permissions.revoked ? " session-card--revoked" : ""}`}>
                    <div className="session-card-head">
                      <strong>Session {session.id.slice(0, 8)}</strong>
                      <span className="session-badges">
                        {session.current && <Badge tone="info">Current</Badge>}
                        {permissions.revoked
                          ? <Badge tone="neutral">Revoked</Badge>
                          : <Badge tone="success" dot>Active</Badge>}
                      </span>
                    </div>
                    <dl className="session-facts">
                      <div><dt>Created</dt><dd><time dateTime={session.created_at}>{stamp(session.created_at)}</time></dd></div>
                      <div><dt>Last seen</dt><dd><time dateTime={session.last_seen_at}>{stamp(session.last_seen_at)}</time></dd></div>
                      <div><dt>Expires</dt><dd><time dateTime={session.expires_at}>{stamp(session.expires_at)}</time></dd></div>
                      <div><dt>Revoked</dt><dd>{session.revoked_at ? <time dateTime={session.revoked_at}>{stamp(session.revoked_at)}</time> : "—"}</dd></div>
                      <div><dt>User agent</dt><dd className="session-user-agent">{session.user_agent ?? "Not recorded"}</dd></div>
                      <div><dt>IP</dt><dd>{session.ip ?? "Not recorded"}</dd></div>
                    </dl>
                    {permissions.canRevoke && (
                      confirmRevokeId === session.id ? (
                        <div className="session-confirm">
                          <span id={`revoke-confirm-${session.id}`}>Revoke this session? It is rejected immediately.</span>
                          <Button size="sm" variant="danger" loading={busy} aria-describedby={`revoke-confirm-${session.id}`} onClick={() => void act(() => revokeAuthSession(session.id), "Session revoked.")}>Confirm revoke</Button>
                          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirmRevokeId(null)}>Cancel</Button>
                        </div>
                      ) : (
                        <Button size="sm" variant="secondary" disabled={busy} onClick={() => { setConfirmRevokeId(session.id); setConfirmAll(false); }}>Revoke</Button>
                      )
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="tiny session-counts" role="status">
              {active.length} active · {revoked.length} revoked · {sessions.length} recorded
            </p>
          </>
        )}
    </Panel>
  );
}
