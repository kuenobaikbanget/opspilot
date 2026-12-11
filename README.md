# OpsPilot

**Independent, self-hosted Linux monitoring and evidence-first AI incident investigation.**

> Stage: **pre-release candidate** — Phases 1–4 are implemented (plus outbound alert notifications), but this is NOT yet production-ready: it is pending an external security audit and remains single-admin/single-Hub. See [Feature status](#feature-status) and [Security](docs/SECURITY.md).

OpsPilot is a **Bun workspaces monorepo / modular monolith**, with separately deployed components:
- **Web** — Next.js App Router dashboard, single-admin sign-in.
- **Hub** — native `Bun.serve` HTTP + WebSocket gateway, monitoring rules, CRUD, enrollment.
- **Worker** — incident investigation queue using PostgreSQL, provider adapters (OpenAI / Gemini / Anthropic).
- **Agent** — Go binary or Docker container, outbound WSS connection, telemetry, allowlisted read-only diagnostics.
- **PostgreSQL** — telemetry, incidents, evidence, config-hash snapshots, audit, resolved-incident memory.

**No Beszel dependency.** No Redis, Kafka, Kubernetes, or automatic remediation needed to develop the MVP.

## Quickstart — local development

Requirements: Linux recommended, current stable **Bun** supporting `Bun.serve` and `Bun.SQL`, **Go 1.27.5+**, **Docker + Compose** for PostgreSQL, and optional Node.js 20.9+ if your local Next.js toolchain requires it.

```bash
cp .env.example .env
# Generate a password hash (do not commit it)
bun run password:hash -- "choose-a-long-admin-password"
# Edit .env: set ADMIN_PASSWORD_HASH to the printed hash; clear ADMIN_PASSWORD.
# Also generate a 32+ character SESSION_SECRET, e.g. openssl rand -hex 32
bun install --frozen-lockfile
docker compose up -d db
# DB initial schema is applied automatically on a FRESH postgres volume.
# For an existing volume / after adding migrations:
bun run db:init
bun run dev
```

Open **http://localhost:3100**. Hub health: **http://localhost:3001/healthz**.

Port note: local `bun run dev` serves the dashboard with `next dev -p 3100` (`apps/web/package.json`), while the production image runs `next start -p 3000`. The Compose template below therefore publishes **3000**, and remote deployments use the public HTTPS origin instead.

Dependency locks (`bun.lock` and `agent/go.sum`) are committed. **CI — Tests & builds** runs Bun tests, workspace typechecks, the Next.js production build and Linux Go tests for branches and pull requests. Version tags run the same checks before release publication.

### Visual system

Visual tokens and shared UI primitives live in `apps/web/app/tokens.css` (imported once by `apps/web/app/globals.css`) and `apps/web/components/ui.tsx`; the live dashboard consumes the same primitives. Backend technical design remains in [docs/BACKEND-DESIGN.md](docs/BACKEND-DESIGN.md).

Dashboard direction: [Fleet & services contract](docs/UI-UX.md#fleet-services-dashboard-contract-target), based on the supplied reference. Host/service tables and a contextual inspector keep agent connectivity, process state and endpoint reachability distinct; see the [delivery gates](docs/ROADMAP.md#fleet-services-dashboard-delivery-planned).

### Enroll a host

Dashboard **Enroll host** offers one copyable command for a headless Linux host with running systemd (amd64/arm64), root or sudo, and the required download/system utilities. The Hub must have explicit HTTPS installation metadata and a pinned compatible published release; see [deployment setup](docs/DEPLOYMENT.md#curl-based-headless-linux-installation).

For development on the Hub machine, run the wizard's command from the root of your trusted OpsPilot checkout as a regular user. It runs a pinned release agent in the foreground without sudo or systemd. See [same-machine HTTP development](docs/DEPLOYMENT.md#same-machine-http-development).

The command contains a one-use token, expires after 10 minutes, and may remain in shell history, clipboard and process arguments. Hiding it or generating another does not revoke earlier tokens. Verify **Online** and fresh measurements in the fleet table; an active local service alone is not connectivity proof.

For local development or manual enrollment when dashboard installation is unconfigured, obtain a token through the authenticated [manual API](docs/API.md), then run from source:

```bash
cd agent
go mod download
OPSPILOT_HUB_URL=http://localhost:3001 \
OPSPILOT_ENROLL_TOKEN='<one-time-token-from-manual-api>' \
OPSPILOT_ALLOWED_SERVICES='nginx,docker,sshd' \
OPSPILOT_CONFIG_FILES='/etc/nginx/nginx.conf' \
go run ./cmd/opspilot-agent
```

The agent atomically saves credentials with mode 0600 at `~/.local/share/opspilot-agent/identity.json` and reuses a valid identity without consuming another token. `opspilot-agent enroll` performs finite enrollment and requires an HTTPS Hub origin; no-argument operation continues monitoring and retains HTTP compatibility for local development. Corrupt identities fail without replacement. See [manual systemd installation](docs/DEPLOYMENT.md#manual-binary-agent-installation-on-ubuntu) and `infra/docker` for alternatives.

### Run first investigation

1. Generate `AI_PROVIDER_ENCRYPTION_KEY` with `openssl rand -base64 32`, securely back it up separately from the database, and supply the same value only to Hub/Worker.
2. Start Hub/Worker, then open **Provider settings**. Add a named connection with its public HTTPS API root, protocol, API key and explicit default model.
3. Save, then explicitly **Test connection** if desired; this sends a synthetic prompt and may incur charges. Saving alone sends nothing upstream.
4. Create/open an incident, select an enabled connection and model, review the destination/evidence disclosure, then **Investigate**. Worker generates a validated advisory hypothesis with evidence citations.
5. Add a human-verified resolution → **Mark resolved**. Existing deployments must follow the [migration/import cutover](docs/DEPLOYMENT.md#ai-provider-cutover); provider environment keys are no longer runtime configuration.

### Try config drift

If `OPSPILOT_CONFIG_FILES` includes a readable, regular file, the agent sends its SHA-256 hash. First sample establishes a baseline. Subsequent different hashes create a `config_drift` incident, without transferring file contents.

## Run all backend services in Compose (experimental template)

Set `ADMIN_PASSWORD_HASH`, a long `SESSION_SECRET` and `AI_PROVIDER_ENCRYPTION_KEY` in `.env`, clear `ADMIN_PASSWORD`, and update `ALLOWED_ORIGIN=http://localhost:3000` for local Compose (`.env.example` defaults to `http://localhost:3100` for `bun run dev`; remote deployments must set their exact `https://...` origin instead), then:

```bash
docker compose --profile full up --build -d
# dashboard on http://localhost:3000 (production `next start -p 3000`); Hub API on localhost:3001
```

For the optional containerized agent, obtain a token through the authenticated manual API first, then:

```bash
OPSPILOT_ENROLL_TOKEN='<one-time-token>' docker compose --profile full --profile agent up --build -d
```

The container agent intentionally has narrower host visibility than a properly permissioned Linux binary. No Docker daemon socket is mounted by default; container monitoring is disabled. Full Compose build is **not verified in this artifact environment**; test in your development machine before relying on it.

## GitHub releases and packages

Pushing a valid version tag such as `v0.1.0-rc.1` on a commit already in `main` runs **Release — Versioned binaries & images**. After CI passes, it builds Linux AMD64/ARM64 agent archives with systemd templates and SHA-256 checksums, publishes four multi-platform images through **Packages — Publish multi-platform GHCR images**, then creates a GitHub Release with generated notes.

Images: `ghcr.io/kuenobaikbanget/opspilot-{hub,worker,web,agent}:<version-without-v>`. Prereleases never update `latest`; stable versions do. Packages start private, and no npm packages or automatic deployments are included. Release binaries are signed/attested with SHA-256 checksums and an SBOM; the production-hardening and [license](LICENSE) requirements still apply.

See [publishing and package-access setup](docs/DEVELOPMENT.md#github-actions-releases-and-packages) and [using published artifacts](docs/DEPLOYMENT.md#published-release-assets-and-container-images). The workflows must first be merged/pushed; these instructions do not mean a release has already been published.

## Feature status

| Capability | Status | Caveat |
| --- | --- | --- |
| Single-admin login | Implemented | Server-side sessions with CSRF protection and rate limiting |
| Agent enrollment + WSS | Implemented | Includes agent credential revoke/rotate |
| CPU / memory / disk / network | Implemented | Linux `/proc` sampling; no TSDB |
| Threshold incidents | Implemented | 2-sample rule, 15-minute database cooldown |
| Config drift | Implemented | SHA-256 baseline plus semantic diffs with regex-based redaction |
| Diagnostic tool dispatch | Implemented | Allowlisted read-only tools; no arbitrary shell |
| AI providers BYOK | Implemented | AES-GCM encrypted provider connections stored in DB; live provider API calls still not covered by automated tests |
| Structured diagnoses | Implemented | schema check + evidence ID validation |
| Incident memory | Implemented | Hybrid PostgreSQL FTS + pgvector retrieval (pgvector conditional, measured on eval set) |
| Incident resolution | Implemented | manual resolution, no auto-remediation |
| Metrics retention / downsampling | Implemented | raw + aggregate retention with downsampling |
| Fleet & services dashboard / workload inventory / HTTP checks | Implemented | Workload inventory and independent HTTP endpoint monitoring with named probe location |
| Releases | Implemented | Signed/attested binaries with SBOM and pinned images |
| Outbound alert notifications | Implemented | Encrypted webhook/Slack/Discord channels, SSRF-safe Worker delivery with retries + dedup; stored URLs never re-displayed |
| Cross-server RCA | Planned | not implemented |
| Hardened production release | Pre-release candidate | pending external security audit; single-admin/single-Hub; regex-based redaction is not complete secret detection; see threat model |

## Repository documents

- [Architecture](docs/ARCHITECTURE.md) — deployment, data/agent/AI diagrams, ADRs, directory tree, and module ownership.
- [Backend technical design](docs/BACKEND-DESIGN.md) — module design and responsibilities.
- [Database](docs/DATABASE.md) — schema and retention strategy.
- [API & agent protocol](docs/API.md) — endpoints, payloads and message contract.
- [AI design](docs/AI-DESIGN.md) — providers, prompts, safety, evaluation, memory.
- [Security](docs/SECURITY.md) — trust boundaries and shipping blockers.
- [UI/UX](docs/UI-UX.md) — implemented screens, brand/logo guidelines, plus the approved Fleet & services target, reference image and behavior contract.
- Visual system — semantic tokens in `apps/web/app/tokens.css` and shared primitives in `apps/web/components/ui.tsx`; target dashboard composition in [UI/UX](docs/UI-UX.md).
- [Deployment](docs/DEPLOYMENT.md) — binary, Compose, reverse proxy.
- [Development](docs/DEVELOPMENT.md) — day-to-day workflows and technology references.
- [Testing](docs/TESTING.md) — tests, incident fixtures, verification history, validation checklist.
- [Roadmap](docs/ROADMAP.md) — milestone plan and definition of done.

## Design priorities

1. **No arbitrary remote shell**. The Hub sends enumerated read-only operations; Agent validates them again.
2. **Evidence before AI**. Rules and telemetry collection work without external LLM APIs.
3. **Local-first deployment**. Users own PostgreSQL, agent credentials, retention, and logs.
4. **Honest diagnosis**. LLM must cite stored evidence IDs, report missing evidence, avoid unsupported certainty.
5. **No secret exfiltration**. The starter redacts common patterns, but this is not complete secret detection; do not feed sensitive production logs to third-party LLMs until controls are tested.

### Licensing
OpsPilot is licensed under the [MIT License](LICENSE). Third-party components remain subject to their own licenses.
