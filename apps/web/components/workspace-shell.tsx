"use client";

import { useCallback, useEffect, useId, useRef, type ComponentRef, type MouseEvent, type ReactNode } from "react";
import type { Host } from "@opspilot/contracts";
import { BrandMark } from "./brand-mark";
import { CommandPalette, type PaletteIncident } from "./command-palette";
import { Button, ButtonLink } from "./ui";
import type { WorkspacePath } from "../lib/workspace-path";

const icons = {
  overview: "M3 3h7v10H3z M14 3h7v5h-7z M14 12h7v9h-7z M3 17h7v4H3z",
  services: "m12 2 10 5-10 5L2 7z M2 12l10 5 10-5 M2 17l10 5 10-5",
  hosts: "M5 3h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M5 14h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2z M7 7h.01 M7 17.5h.01",
  incidents: "M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9 M10 21h4",
  search: "M15.5 15.5 21 21 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0z",
  add: "M12 5v14 M5 12h14",
  settings: "M3 6h3m4 0h11M3 17h11m4 0h3M8 4v4m8 7v4",
  terminal: "m4 6 6 6-6 6 M13 18h7",
  refresh: "M20 7a8 8 0 1 0 .2 9 M20 3v5h-5",
  back: "M20 12H4m6-6-6 6 6 6",
  clock: "M12 6v6l4 2 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z",
  drift: "M14 2H5v20h14V7z M14 2v5h5 M8 12h8 M8 16h5",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  memory: "M12 5v16 M3 3h5l4 2 4-2h5v16h-5l-4 2-4-2H3z",
  bell: "M6 8a6 6 0 0 1 12 0c0 7 3 7 3 9H3c0-2 3-2 3-9 M10.3 21a1.94 1.94 0 0 0 3.4 0",
  providers: "M3 7h4m4 0h10M3 17h10m4 0h4M7 4v6m10 4v6",
  assistant: "M12 3a4 4 0 0 1 4 4v2a4 4 0 0 1-8 0V7a4 4 0 0 1 4-4z M5 11a7 7 0 0 0 14 0 M12 18v3 M8.5 21h7",
  skills: "M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z M4 19a2 2 0 0 1 2-2h13 M9 7h6 M9 11h4",
} as const;

export function WorkspaceIcon({ name }: { name: keyof typeof icons }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

const dock = [
  { href: "/", icon: "overview", label: "Overview" }, { href: "/hosts", icon: "hosts", label: "Hosts" },
  { href: "/services", icon: "services", label: "Services" }, { href: "/incidents", icon: "incidents", label: "Incidents" },
  { href: "/assistant", icon: "assistant", label: "Assistant" },
] as const;

const quickAdd = [
  { href: "/connect", label: "Connect server" },
  { href: "/new-monitor", label: "New monitor" },
] as const;

const opsRoutes = [
  { href: "/drift", icon: "drift", label: "Configuration drift" },
  { href: "/security", icon: "shield", label: "Security signals" },
  { href: "/memory", icon: "memory", label: "Incident memory" },
  { href: "/notifications", icon: "bell", label: "Notification channels" },
  { href: "/providers", icon: "providers", label: "Provider settings" },
  { href: "/skills", icon: "skills", label: "Skills & Persona" },
] as const;

type Props = {
  pathname: string;
  onNavigate: (href: WorkspacePath) => void;
  onInspectHost: (id: string) => void;
  onOpenIncident: (id: string) => void;
  hosts: Host[];
  incidents: PaletteIncident[];
  openIncidents: number | null;
  incidentsStale: boolean;
  busy: boolean;
  onSignOut?: () => void;
  children: ReactNode;
};

export function WorkspaceShell({ pathname, onNavigate, onInspectHost, onOpenIncident, hosts, incidents, openIncidents, incidentsStale, busy, onSignOut, children }: Props) {
  const paletteId = useId();
  const palette = useRef<ComponentRef<typeof CommandPalette>>(null);
  // Native <details> popovers: account menu (header) plus quick-add and operations islands (dock).
  const popovers = useRef<Array<HTMLDetailsElement | null>>([]);
  const registerPopover = (index: number) => (element: HTMLDetailsElement | null) => {
    popovers.current[index] = element;
  };
  const closePopoversExcept = useCallback((except: HTMLDetailsElement | null = null) => {
    for (const element of popovers.current) {
      if (element && element !== except) element.open = false;
    }
  }, []);
  const closePopovers = useCallback(() => {
    closePopoversExcept(null);
  }, [closePopoversExcept]);

  const searchTrigger = {
    "aria-haspopup": "dialog",
    "aria-controls": paletteId,
    "aria-keyshortcuts": "Control+K Meta+K",
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      event.currentTarget.focus({ preventScroll: true });
      palette.current?.open();
    },
  } as const;

  const isSetup = pathname === "/connect" || pathname === "/new-monitor";
  const isOpsRoute = (opsRoutes as readonly { href: string }[]).some(route => route.href === pathname);

  // Popovers close on route navigation.
  useEffect(() => { closePopovers(); }, [pathname, closePopovers]);
  // Popovers close on Escape (restoring focus to <summary> if focus was inside) and on outside pointer presses.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      const active = document.activeElement;
      const focusedPopover = active ? popovers.current.find(element => element?.open && element.contains(active)) : undefined;
      const summary = focusedPopover?.querySelector("summary");
      if (summary && active !== summary) summary.focus({ preventScroll: true });
      closePopovers();
    }
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      for (const element of popovers.current) {
        if (element && (!target || !element.contains(target))) element.open = false;
      }
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [closePopovers]);

  function syncExpanded(event: { currentTarget: HTMLDetailsElement }) {
    const details = event.currentTarget;
    details.querySelector("summary")?.setAttribute("aria-expanded", String(details.open));
    if (details.open) closePopoversExcept(details);
  }

  return (
    <div className="shell" data-setup={isSetup}>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <header className="workspace-header">
        <div className="workspace-header-inner">
          <ButtonLink href="/" variant="ghost" className="workspace-brand" onNavigate={closePopovers}><BrandMark size={25} />opspilot</ButtonLink>
          <span className="workspace-scope"><span aria-hidden="true">/</span> Local workspace</span>
          <div className="workspace-tools">
            <details className="workspace-account" ref={registerPopover(0)} onToggle={syncExpanded}>
              <summary title="Account menu" aria-label="Account menu" aria-expanded="false">AD</summary>
              <div className="workspace-account-menu">
                <ButtonLink href="/sessions" variant="ghost" aria-current={pathname === "/sessions" ? "page" : undefined} onNavigate={closePopovers}>Sessions</ButtonLink>
                {onSignOut && <Button variant="ghost" disabled={busy} onClick={() => { closePopovers(); onSignOut(); }}>Sign out</Button>}
              </div>
            </details>
          </div>
        </div>
      </header>
      {children}
      {!isSetup && <div className="workspace-dock-cluster">
        <nav className="workspace-dock workspace-island" aria-label="Main navigation">
          {dock.map(({ href, icon, label }) => <ButtonLink key={href} href={href} variant="ghost" className={`dock-item${href === "/incidents" && !!openIncidents && !incidentsStale ? " dock-risk" : ""}`} aria-current={pathname === href ? "page" : undefined} onNavigate={closePopovers}>
            <WorkspaceIcon name={icon} /><span>{label}{href === "/incidents" && !!openIncidents && <small className="dock-count" data-cached={incidentsStale}><span aria-hidden="true">{openIncidents}</span><span className="sr-only">{`, ${openIncidents} open${incidentsStale ? " (cached)" : ""}`}</span></small>}</span>
          </ButtonLink>)}
        </nav>
        <div className="workspace-dock-utils workspace-island">
          <Button variant="ghost" className="dock-item dock-search" aria-label="Open command search" {...searchTrigger}>
            <WorkspaceIcon name="search" /><kbd aria-hidden="true">Ctrl K</kbd>
          </Button>
          <details className="workspace-dock-pop" ref={registerPopover(1)} onToggle={syncExpanded}>
            <summary className="dock-item dock-util" aria-label="Quick add" aria-expanded="false" title="Quick add"><WorkspaceIcon name="add" /></summary>
            <div className="dock-pop-menu">
              {quickAdd.map(({ href, label }) => <ButtonLink key={href} href={href} variant="ghost" onNavigate={closePopovers}>{label}</ButtonLink>)}
            </div>
          </details>
          <details className="workspace-dock-pop" ref={registerPopover(2)} onToggle={syncExpanded}>
            <summary className="dock-item dock-util" aria-label="Operations and settings" aria-expanded="false" title="Operations and settings" aria-current={isOpsRoute ? "page" : undefined}><WorkspaceIcon name="settings" /></summary>
            <div className="dock-pop-menu">
              {opsRoutes.map(({ href, icon, label }) => <ButtonLink key={href} href={href} variant="ghost" aria-current={pathname === href ? "page" : undefined} onNavigate={closePopovers}><WorkspaceIcon name={icon} />{label}</ButtonLink>)}
            </div>
          </details>
        </div>
      </div>}
      <CommandPalette id={paletteId} ref={palette} hosts={hosts} incidents={incidents} onInspectHost={onInspectHost} onOpenIncident={onOpenIncident} onNavigate={href => { closePopovers(); onNavigate(href); }} />
    </div>
  );
}
