# Interface & UX Design Specification

## Design principles

- **Operational clarity:** show host telemetry, workload state and endpoint checks side by side without conflating them; AI insights are advisory rather than primary source of truth.
- **Evidence is visible:** present both model summary and the diagnostic records it claims to cite.
- **Progressive disclosure:** basic resources first, drill down to diagnostics and memory.
- **Safe defaults:** no auto-remediate button, no raw secret upload, clear provider configuration status.

## Implemented visual system

The canonical visual reference is `apps/web/app/tokens.css` plus the native React primitives in `apps/web/components/ui.tsx`. Global styling lives in `apps/web/app/globals.css` with modular partials in `apps/web/app/styles/`. The backend architecture remains in [docs/BACKEND-DESIGN.md](BACKEND-DESIGN.md).

Color tokens, typography, radii, quarter-rem spacing steps, and layout dimensions are defined in `apps/web/app/tokens.css` rather than duplicated here. (The standalone `/design-system` catalog that used to preview these primitives was removed; the tokens and components remain the source of truth.)

Shared controls use native labels and inputs, visible 2px keyboard focus, attributed errors, disabled/busy feedback and reduced-motion overrides. The workspace has a skip link; navigation wraps on narrow screens.

The dashboard preserves the distinction between measured records, advisory AI hypotheses and human-confirmed resolution. A missing/non-finite measurement is unavailable, not a zero-value bar. Status text accompanies semantic color.

<a id="fleet-services-dashboard-contract-target"></a>

## Monochrome workspace and service monitoring boundary

The supplied Pencil design replaces the earlier rail composition. Layout and typography follow the shared tokens and primitives in `apps/web/app/tokens.css` and `apps/web/components/ui.tsx`. Example devices, endpoints, probe periods and organization data from the reference are not embedded in live views.

1. **Overview:** threshold pressure is at or above the limit, within 5 percentage points below it, or within measured limits. Rank by smallest resource headroom; assessment covers only loaded hosts with comparable current readings. Fleet agent counts use the full-fleet totals, and the offline shortcut shows only offline rows among loaded devices. The watchlist and inspector show measured usage directly beside its configured limit (for example, CPU usage 96.9%, Limit 95%). The ruler plots both on a 0–100% usage scale and hatches only the portion past the limit. Selecting a device also shows the sample time and host history action. Selecting an endpoint in the separate reachability card uses the same inspector for its target, probe location, expected response and latest check, without starting a probe.
2. **Hosts:** the summary counts connected and enrolled agents. The table supports query and status filtering, displays CPU/memory/disk and last contact, and gives a separate resource-risk status. Historical readings stay readable and do not receive live risk color. Host details retain the existing raw resource history, metadata, and related incident link.
3. **Incident investigation:** show open and recently resolved records with an inspector containing recorded timeline and evidence. A host sample is separate from incident-time evidence. Advisory AI and human-confirmed resolutions remain distinct.
4. **Services and setup:** use a separate Services destination and Add service capability state. No configured monitor, probe result or service process state is fabricated. Connect server guides the operator through configuration, pinned installation, and checking the selected agent's connectivity and sample freshness.

### Independent signal contract

| Signal | Source and required context | Meaning / unavailable behavior |
|---|---|---|
| Agent connectivity | Hub connection/last-seen state and timestamp | `Online` or `Offline`; connection is not application health. Retained samples must be labeled historical/stale. |
| Host utilization | Agent sample, units and observation time | CPU, memory and disk describe the host, not the selected service. Missing samples use `—` with `No measurement`; stale samples never look live. |
| Workload process | Supported, explicitly enabled read-only Docker/systemd inventory and collection time | `Running`/`Active`, `Stopped`/`Failed`, or `Unknown`; process state does not prove that an endpoint responds. |
| Workload resources | Per-workload measurement and scope | Separate service CPU/memory from host percentages. Missing capability, denied permission or unsupported runtime is unavailable, not zero. |
| Endpoint reachability | Independent HTTP check from a named probe, target, time, expected response and observed result/error | `Up`, `Down`, `Unknown` or `Not configured`; only a fresh failed check establishes `Down`. Timeout, DNS and TLS failures have explicit reasons. |
| Root cause | Cited investigation or human resolution | Default `No root cause inferred`. Temporal overlap alone is not causality; AI hypotheses and human-confirmed resolutions remain separately labeled. |

`Not configured` means no endpoint is associated with that service. `Unknown` means a configured check has no usable/fresh result. Multiple endpoints show `up / configured` plus failing/unknown counts as needed; details enumerate the checks rather than choosing an arbitrary result. Reachability is always from the displayed probe location, not a promise of global availability.

In Overview, endpoint lists distinguish loading, unavailable and confirmed empty. A configured monitor without a usable result is pending; a result aged 60 seconds or more is stale. The Worker makes a monitor eligible after 15 seconds, so the 60-second freshness window tolerates polling and queue delays without promising a check cadence. Stale results retain their original check time and historical outcome, but do not count as current up or down. Aging is independent of page refresh and fleet sample freshness.

The reference case must remain representable: `web-01` has high host CPU; `storefront-api` is running but its endpoint returns HTTP 503; `backup-01` has an offline agent but two independently successful endpoint checks; `node-exporter` has no configured endpoint. None of these observations establishes a root cause.

### Selection and real actions

- Host selection updates history and metadata by stable identity. If a refresh removes the selection, clear it and explain the removal. Failed refreshes retain labeled cached values.
- Use an accessible control for selection and an explicit current/pressed state. Refresh must not steal focus.
- Search/filter shows matches and a clear action. Distinguish no matching hosts, no enrolled hosts and an API failure.
- `Connect server` uses the existing single-use enrollment API. `Add service` cannot save anything without a validated target, a supported probe and persisted monitor configuration.
- Opening host history or incident detail does not start an AI investigation or a diagnostic.
- Overview's pressure inspector only attaches an incident matching the selected host and resource category. Its advisory card identifies the source incident and opening time; a recorded hypothesis does not assess the current sample. Loading, an unavailable detail read, a successful absence of investigations, and a recorded status are distinct.
- Provider settings report server-side configuration only; no provider keys or enrollment credentials enter public reference examples or ordinary inspector content.

### Charts, freshness and responsive states

- CPU, Memory and Disk history each use a 0–100% scale. The opt-in All view stacks those same raw readings in CPU, Memory, Disk order from bottom to top on a 0–300 scale labeled once in percentage points. Stack height is a display position, not overall host utilization. Hover a column for a tooltip, tap a column, or focus the chart and use Left/Right or Home/End to inspect the actual timestamp and original percentages. The selected sample remains in the readout below the plot. Partial samples plot only known readings and mark missing values as unavailable. Each column is one raw observation at its actual time; missing intervals remain empty. Show the sampled window, timezone and lack of aggregation.
- Display the actual alert rule. The starter uses two consecutive high samples and a 15-minute cooldown; the image's ≥80% for 10 minutes is an example, not an implemented policy. Metric color is not proof that an incident was opened.
- Network stacks RX and TX estimates on the same Mb/s scale, derived from adjacent cumulative non-loopback counters and actual Hub receipt times. Hover or tap a column, or use arrow keys on the chart to inspect the receipt interval and rates. Duplicate timestamps, zero/zero reads, counter resets, invalid counters, and intervals longer than the fleet freshness window are unavailable; a shorter missed sample cannot be distinguished from a slower agent cadence. A valid zero delta is shown as a baseline mark, while cached or offline observations remain historical. OS/capacity, per-service resources and probe metadata remain unavailable until collected.
- Show sample/check timestamps independently. A page refresh timestamp does not make old telemetry or endpoint results fresh; staleness thresholds must come from the implemented collection policy.
- Wide Overview and Incidents use a contextual right pane. In Overview the watchlist and endpoint card share the left column. The full-height inspector pins as one card at the top until the workspace ends, without an internal scrollbar. On narrow screens the watchlist, endpoint card and inspector stack in that order without pinning. The full-width Overview inventory follows. Hosts uses an inventory and inspector side by side on wide screens and stacks them on narrower screens; row selection leaves focus on the row, while the details jump link moves focus to the inspector. Preserve host-table headers, keyboard access, status and freshness in a named horizontal scroll region. Dock destinations keep their labels on mobile.
- Loading, no hosts, no matches, no service selected, unsupported/denied inventory, no endpoint, check pending/stale, offline agent and partial fetch failure each need explicit copy. Do not replace these with the same “All healthy” or “No data” state.

### Delivery boundary

Hosts and Services show one explicitly configured systemd unit on the selected host. The original observation time and freshness are visible; disabled, not reported, unsupported and failed collection are not process states. Broader workload inventory, scheduled HTTP probes and a probe-location registry remain in the [Roadmap](ROADMAP.md#fleet-services-dashboard-delivery-planned). Existing manual endpoint checks remain separate. Never fill missing production APIs with demo records.

## Implemented navigation map

```mermaid
flowchart TD
  A[Login] --> O[Overview]
  O --> H[Hosts: inventory and resource history]
  O --> S[Services and monitor availability]
  O --> I[Incidents and evidence timeline]
  H --> T[Connect server and verify telemetry]
  I --> R[Investigation and resolution]
  O --> U[Operations island: drift, security signals, memory, notifications, provider settings, skills & persona]
  O --> AS[Assistant: streaming chat with measured tool trace]
  AS --> SK[Skills & Persona: soul editor and playbook registry]
  A --> C[Public design system]
```

The slim workspace header shows only the brand link, the local workspace scope pill and the `AD` account menu (Sessions, Sign out). A centered bottom **split island cluster** holds two floating translucent islands: the left island (`nav.workspace-dock`, "Main navigation") shows the five core routes Overview, Hosts, Services, Incidents and Assistant (the Incidents tab carries the open-incident count and risk state; the active tab is an inverted high-contrast monochrome pill), and the right utility island (`.workspace-dock-utils`) holds command search (`Ctrl+K` / `⌘K`), Quick add (Connect server, New monitor) and Operations & settings (Configuration drift, Security signals, Incident memory, Notification channels, Provider settings, Skills & Persona) as upward popovers. The settings trigger is highlighted while one of those six secondary routes is active. `/assistant`, `/skills` and `/security` are also searchable in the command palette. Popovers and the account menu close on route navigation, `Escape` or an outside click. Setup pages (`/connect`, `/new-monitor`) keep the slim header and hide the island cluster, using back links instead. On narrow screens (390–700px) both islands stay inside the viewport: the left island uses compact icon+label tabs and the right island compact icon buttons, all with 44px touch targets.

### Command palette

Open the command search button in the right dock island, or press `Ctrl+K` / `Cmd+K` from any signed-in dashboard view. On narrow screens the search button stays in the right island as an icon-only control. Search loaded hosts by name or ID, loaded incidents by title, and every workspace destination by name or keyword. Use the filters to narrow results. Up to three recently opened host or incident results replace suggestions for the current dashboard session.

Use `↑` / `↓` to select, `Enter` to open, and `Esc` to dismiss and return focus. Host and incident results focus the existing inspector or detail. Quick actions open Connect server, Provider settings, and Incident memory without submitting forms or generating an enrollment token. The **Services** filter links to the Services page, which shows the selected host's configured systemd unit and endpoint checks. It does not search individual units or endpoints.

## Implemented screens / states

### Login
Admin password only, error feedback, warning when keys absent. Login is separate from agent enrollment.

### Overview and Hosts
The Overview compares fresh online resource observations against the limits reported by the Hub. Agent online and offline counts cover the fleet; threshold counts cover only the assessed subset of loaded hosts. Offline rows show last agent contact when known; disconnected, online with a stale sample, online without a sample, and cached do not imply current readings. Hosts keeps historical values and raw timestamped history, not interpolated points. The watchlist inspector opens history for the selected resource. Fleet polling continues outside Hosts, but selected host history fetches and polls only while Hosts is open; leaving aborts any pending history read.

Initial data reads across the dashboard use ASCII skeletons: Overview cards and evidence, Hosts inventory and history, Services probes and systemd, Incidents and Drift, Incident memory, Provider settings, and server setup. Every active skeleton uses the same 1.8-second shimmer cycle and shared clock. Panels show results as soon as their own requests settle; they do not wait for other panels or for the shimmer to finish. Background polls keep available data visible. Every Overview card (summary, devices at risk, endpoint reachability, inspector, inventory) reveals as one full-card `dither` preset at `cinematic` duration and speed 1: card containers are `data-ascii="surface"`, pressure gauges are `data-ascii="media"`, and badges and action buttons are `data-ascii="fade"`. Async regions such as risk services and inspector support decode in their own nested reveals so late data never resizes a reveal in flight. With reduced motion or no Canvas 2D, skeletons are static and loaded content appears without a decode.

### Incident detail
Open and resolved queues share an inspector with host context, a measured evidence timeline, explicit AI investigation and human-confirmed resolution. A latest host sample is not an incident-time measurement; no endpoint impact is inferred.

### Incident memory
Simple FTS query, prior confirmed resolution list. A later UI should show which previous case was retrieved, how similar, and provenance/recency.

### Security signals (`/security`)
Measured security signals from the Hub (`hub_auth`) and opt-in agent collectors (`agent_port_drift`, `agent_fim`, `ids_fail2ban`, `ids_crowdsec`), kept visibly distinct from escalated incidents, AI hypotheses and human-confirmed resolutions. A summary strip (24h/72h/7d window) shows total signals, high/critical count, escalated count, per-triage-state counts (open/acknowledged/dismissed) and a per-source breakdown; an API failure renders an explicit **unavailable** notice — never an implied zero. The filter bar offers host (All hosts / Hub-only / specific host), severity, source, category, triage status, escalation-status, source-IP and rule-name search filters plus Refresh — all applied server-side with bounded, strictly validated query params. Server-backed pagination (Previous/Next with "Showing X–Y of Z · page N of M") replaces client-side slicing. Each row carries severity/source/category/triage badges, rule name, summary, monospace source IP, event count and window, host (or Hub), and a state-appropriate action: **Open incident** when already escalated, **Escalate to incident** for host-scoped signals (inline loading/error, idempotent server-side), or a **Hub signal (no host incident)** badge for Hub-level events, which the API refuses to escalate. Selecting a row opens a detail inspector with the redacted `details` key-value pairs, full summary, timestamps, triage badge + timestamp + note, and an explicit note that the signal is measured evidence, not an AI conclusion. The inspector includes **human triage controls** (Acknowledge / Dismiss / Reopen with an optional ≤500-char note, inline loading/error states) — triage is presented as a human review annotation distinct from both the measured severity and incident escalation. The `?event=<uuid>` deep link pre-selects a signal (same `useCitationParam` pattern as `?drift=`/`?skill=`; non-UUID values are rejected client-side without calling `/api/security/events/:id`), and `?host=<uuid>` pre-filters the list to a single host. Rows are real focusable buttons (no div click traps); the two-panel layout collapses to one column below 960px and stays usable at 390px. The Overview page and the Host workspace inspector each show a compact monochrome **security signals strip** (24h open / high-critical / total counts + link to `/security`, scoped to `/security?host=<uuid>` in the Host workspace via `getSecuritySummary(24, signal, hostId)` with a `security_events` capability indicator) with explicit loading/unavailable states — never fake zeros.

### Enrollment
`Connect server` reviews the Hub address and pinned release. Entering **Install agent** prepares one command automatically; **Regenerate command** requests another. An ASCII indicator waits for a new enrollment in the polled fleet. A new host is a prompt to verify, not proof that it used this command. The operator selects the host and checks its connectivity and fresh telemetry. Expiry and leaving the install step clear the visible command but do not revoke the token or erase shell history/clipboard copies.

### Provider settings
Manage stored provider connections and run explicit synthetic connection tests. Stored keys are never returned to Web. Opening settings or inspecting a host does not call a model.

### Assistant (`/assistant`)
Grok-style streaming chat over the read-only fleet data. A thread sidebar lists chats (New chat optionally scopes to a host/incident, pins a provider/model and sets the per-thread **Allow live agent checks** toggle); the thread header repeats the provider picker, the toggle and a link to `/skills`. When **live agent checks are OFF** only database read tools run; when **ON** the assistant may additionally invoke the bounded, read-only agent diagnostic allowlist. The stream is consumed with `fetch()` + CSRF header + `ReadableStream` SSE parsing (never `EventSource`, which cannot send headers). While a turn runs, a status line shows `Thinking…` / `Loading skill <slug>…` / `Running <tool>…` with a Stop button. Each assistant message is labeled **AI Assistant · Hypothesis** and is visually separated from its expandable **Measured tool trace** block (tool name, ok/error badge, `durationMs`, summary), skills-used badges, clickable citation chips that deep-link straight to the cited item — `host` → `/hosts?host=<id>`, `incident` → `/incidents?incident=<id>`, `alert` → `/hosts?host=<hostId>&alert=<metric>`, `evidence` → `/incidents?evidence=<id>`, `memory` → `/memory?memory=<id>`, `skill` → `/skills?skill=<slug>`, `drift` → `/drift?drift=<id>`, `security_event` → `/security?event=<uuid>` — and the measured token/cost summary when present. Each target page reads the same query parameter on load to pre-select or highlight the linked item (host inspector, incident detail incl. evidence-card highlight, memory card, skill editor, drift entry, security signal detail); ids are validated and `encodeURIComponent`-encoded, and empty or malformed ids fall back to the plain list route. Tool results are measured data; the assistant text is a hypothesis; neither is presented as a human-confirmed resolution. If AI egress consent is not granted, a fail-closed banner blocks the composer and links to `/providers`; a `403 privacy_consent_required` response is surfaced as that same clean consent state, not a generic error.

### Skills & Persona (`/skills`)
The **Persona · Soul** editor edits `displayName`, `personaPrompt` (4000-char limit with counter), `fleetContextMd` (Markdown, 16000 limit) and `maxToolSteps` (1–6), showing the current revision and updated-at. The **skills registry** lists builtin and custom playbooks with FTS search (`?q=`) and an enabled filter, an enabled toggle, triggers and allowed read-only tools. Custom skills can be created/edited (allowed tools are checkboxes limited to `CHAT_READ_ONLY_TOOLS`) and deleted; builtin skills show a disabled Delete with an explanatory tooltip. **Export .md** downloads any skill as a Markdown file with YAML frontmatter (`slug`, `title`, `description`, `triggers`, `allowedTools`); **Import .md** parses that format strictly (malformed frontmatter, invalid slug, or a tool outside the read-only allowlist is a hard error) and prefills the create form before saving via `POST /api/skills`.

## Core UX acceptance tests

1. A user without login sees password form; protected endpoints respond 401.
2. First-time admin can generate token and add a host without database knowledge.
3. Offline host is visibly distinct; no fake 'live' metrics.
4. Investigation is disabled until a provider key is configured.
5. Queued, failed and completed AI reports have different visual states.
6. AI report never presents hypothesis as human-verified resolution.
7. Resolving an incident makes it appear in memory search.
8. Layout remains usable on 700px screens (verify actual browser).

## Future UX work

The complete Fleet & services target remains planned until its workload/endpoint data and safety gates are met; the implemented host-only slice is not proof of those capabilities. Other future work: incident timeline, key management, approval/consent for evidence sharing, notifications, comprehensive keyboard and screen-reader audits, timezone options and localization. Native keyboard controls, visible focus, skip links, invalid-field feedback and reduced-motion handling are already implemented; broader accessibility verification remains future work.

## Brand & Logo Assets

OpsPilot uses the **Horizon Gauge** mark: a cockpit attitude bezel bridged by a 45° horizon chevron representing baseline stability and deterministic system drift (*"Evidence before inference"*). Color values follow the palette tokens in `apps/web/app/tokens.css`.

| Asset / Surface | Location | Purpose |
| --- | --- | --- |
| Symbol (light / dark) | [`opspilot-symbol-color.svg`](assets/logo/opspilot-symbol-color.svg), [`opspilot-symbol-color-dark.svg`](assets/logo/opspilot-symbol-color-dark.svg) | Master standalone vector marks for light and dark surfaces |
| Horizontal lockup (light / dark) | [`opspilot-horizontal-color.svg`](assets/logo/opspilot-horizontal-color.svg), [`opspilot-horizontal-dark.svg`](assets/logo/opspilot-horizontal-dark.svg) | Master wordmark + symbol lockups |
| Inline UI component | [`apps/web/components/brand-mark.tsx`](../apps/web/components/brand-mark.tsx) | React SVG symbol rendered in the workspace header and auth surfaces |
| Web & PWA icons | [`apps/web/public/`](../apps/web/public/) | `favicon.ico`, `favicon.svg`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, `maskable-512.png`, `site.webmanifest` |

### Clear space, sizing, and usage rules

- **Clear space:** keep a minimum clear zone of **1 × bezel wall width** (¼ of symbol width) around the logo on all sides.
- **Minimum sizes:** **16 px** for the symbol/favicon (`favicon.ico` / `favicon.svg`), **112 px wide** for the horizontal lockup.
- **Light-background contrast:** never place `#52D9B7` mint directly on white (`~1.75:1` contrast); use Deep Mint `#0E8A6D` (`~4.28:1`) for the light-mode/print horizon chevron while keeping the rest of the palette aligned with the tokens in `apps/web/app/tokens.css`.
- **Don'ts:** do not stretch, squash, rotate, or alter the 45° horizon angle; do not recolour outside the navy/mint/monochrome palette or add shadows, glows, or gradients; do not rearrange or resize the symbol relative to the `OpsPilot` wordmark, or retype the wordmark in a stock font.
