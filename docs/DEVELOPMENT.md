# Development Workflow

## Standards

- Package manager / runtime: **Bun** for TypeScript code; Go modules for agent.
- TypeScript: strict mode, shared contracts in `packages/contracts`; do not add global `any` for new API routes.
- Go: simple standard library collectors; no shell invocation; validate all server-provided values locally.
- Git: short commits by vertical slice; include test evidence and user-facing changes in the PR description.
- Feature branches: `feat/agent-enrollment`, `feat/config-drift`, etc.

## Running services

```bash
bun install --frozen-lockfile
bun run db:init
bun run dev                 # Hub, Worker, Web
bun test                    # Bun tests
bun run typecheck           # TypeScript checks
(cd agent && go test ./...)
```

Backend can be run individually with `bun run dev:hub`, `bun run dev:worker`, `bun run dev:web`. Ensure the root `.env` is exported/loaded in each isolated process.

## Isolated worktree development

Child git/Orca worktrees should not run `bun run dev` on the default ports (`3001`/`3100`/`4102`), which can collide with `main` or share worker job polling against the same PostgreSQL database.

```bash
# Full-stack worktree runner (auto-probes free ports starting at 3200/3201; omits Worker by default)
bun run dev:worktree

# Optional flags: explicit ports, host, env file, worker opt-in, or dry-run
bun run dev:worktree -- --web-port 3210 --hub-port 3211 --env-file .env.worktree
bun run dev:worktree -- --with-worker
bun run dev:worktree -- --dry-run

# Mock UI worktree runner (starts Mock API from 4202 + Web from 3200; no .env or PostgreSQL required)
bun run dev:worktree:mock
bun run dev:worktree:mock -- --scenario empty --dry-run
```

- `dev:worktree` overrides `PORT`, `ALLOWED_ORIGIN`, and `HUB_INTERNAL_URL` in child processes so `.env` defaults do not leak across worktrees.
- `@opspilot/worker` is omitted by default because `apps/worker/src/index.ts` polls `DATABASE_URL` with `SKIP LOCKED` and competes with `main`'s worker. Pass `--with-worker` only when testing worker behavior against an isolated database.
- Trapping `SIGINT`, `SIGTERM`, and `SIGHUP` stops all spawned child process groups cleanly.

### Worktree process cleanup and Orca Repo Settings

Use `worktree:cleanup` to stop any lingering processes whose working directory (`cwd`) or command line targets the worktree (Linux `/proc`; safely no-ops on non-Linux, and excludes PID `<= 1`, self, and all ancestor PIDs such as Orca):

```bash
bun run worktree:cleanup -- --dry-run --json
bun run worktree:cleanup -- --path /path/to/worktree
```

Recommended Orca **Repo Settings**:

- **Setup script**: install dependencies only (`bun install --frozen-lockfile`). Do **not** run `bun run dev` on default ports inside child setup.
- **Archive script**: clean up orphaned worktree processes before archiving (`bun run worktree:cleanup`).
- Check for orphaned listeners across worktrees with `orca ports --all`.

## Dashboard mock server

Run these in separate terminals from the repository root:

```bash
# Terminal 1 — synthetic Hub API
bun run dev:mock-dashboard

# Terminal 2 — real dashboard, pointed at the mock
HUB_INTERNAL_URL=http://127.0.0.1:4102 bun run --cwd apps/web dev --hostname 127.0.0.1
```

Open `http://127.0.0.1:3100`. The mock does not require PostgreSQL, the Hub, the Worker, an agent, or credentials. If Web is already running from this checkout, stop it before starting the preview so Next uses the new API target.

| `MOCK_DASHBOARD_SCENARIO` | Preview |
| --- | --- |
| `populated` (default) | Hosts comfortably below, near and above their resource limits, plus stale, offline and unsampled hosts; metric history, systemd observations, endpoint checks, incident evidence and searchable resolution memory |
| `empty` | Empty fleet, endpoint list, incidents, memory and provider settings |
| `incidents-error` | Incident list, detail and memory return 503 while host and endpoint data stay available |

In **Hosts**, compare `mock-safe-01` (**Within limit**), `mock-near-limit-01` (**Near limit**, CPU 84% against 85%), and `mock-edge-01` (**Limit reached**, CPU 94% against 85%).

For example, restart the mock with `MOCK_DASHBOARD_SCENARIO=empty bun run dev:mock-dashboard`, then reload the dashboard. To change the mock's port, set `MOCK_DASHBOARD_PORT` and use the same port in `HUB_INTERNAL_URL`. Changing only the scenario does not require restarting Web.

The mock bypasses login and serves reads only. Mutations (including **Check now**), agent enrollment and live AI calls are not supported. Use the [database demo seed](#local-dashboard-demo-data) with the real Hub for backend-backed testing. Run the mock's HTTP checks with `bun test tests/mock-dashboard.test.ts`.

### Live mock agents against the local Hub

To populate the running `bun run dev` Hub (`http://127.0.0.1:3001`) and database with online, near-limit, exceeded, stale, offline, and unsampled mock servers:

```bash
bun run db:seed:mock     # Seed mock hosts, metrics, systemd reports, incidents and memory once
bun run dev:mock-agents  # Seed and keep local WebSocket mock agents connected to the Hub
```

Both commands refuse `NODE_ENV=production` and non-loopback `DATABASE_URL` or `MOCK_HUB_URL` targets. Run `bun test tests/mock-agents.test.ts` for the safety negatives.

## Web workspace routes

`apps/web/app/(workspace)` shares the session gate, workspace shell, command palette, and polling for fleet, incident, and endpoint summaries. The route owns its detail reads and editor state; opening a host inspector or incident from another route hands off the selection in memory.

| Path | View |
| --- | --- |
| `/` | Overview |
| `/hosts` | Host inventory and history |
| `/services` | Host workloads and endpoint checks |
| `/incidents` | Incident queue and investigation |
| `/drift` | Configuration drift |
| `/memory` | Incident memory |
| `/providers` | Provider settings |
| `/connect` | Connect server setup |
| `/new-monitor` | Add service setup |

The workspace URLs can be loaded or refreshed directly. If signed out, sign-in is shown at the requested URL and opens that view after authentication.

## Visual system and shared primitives

- Semantic CSS tokens: `apps/web/app/tokens.css`, imported once by `globals.css`.
- Shared native React components: `apps/web/components/ui.tsx`.
- Brand mark: `apps/web/components/brand-mark.tsx`.
- Behavior contract and target composition: `docs/UI-UX.md`.
- Backend implementation design: `docs/BACKEND-DESIGN.md` (not the visual specification).

Use shared primitives instead of introducing parallel button/field styles. Connect field hints and errors with `aria-describedby`, use explicit submit button types, and retain written status/provenance labels. Unknown metrics are not zero. Check keyboard focus, reduced motion, and desktop/mobile rendering after visual changes.

For dashboard changes, follow the [Fleet & services target contract](UI-UX.md#fleet-services-dashboard-contract-target) and [staged data/security gates](ROADMAP.md#fleet-services-dashboard-delivery-planned). `docs/UI-UX.md` separates implemented tokens/primitives from the target composition; do not treat the reference screenshot as proof of an API capability. Use the [acceptance scenarios](TESTING.md#fleet-services-dashboard-acceptance-planned) when implementing the target.

## GitHub Actions, releases and packages

| Workflow | Trigger | Responsibility |
| --- | --- | --- |
| `CI — Tests & builds` (`checks.yml`) | Branch pushes, pull requests, manual runs and reusable calls | Bun tests, workspace typechecks, Web production build, Linux Go tests + static amd64/arm64 cross-compile, and a `docker-smoke` job that validates the full compose config, builds all 4 `infra/docker/Dockerfile.*` images locally (`load: true`, never pushed) and smoke-tests container startup |
| `Release — Versioned binaries & images` (`release.yml`) | Push of a `v*` tag **or** manual `workflow_dispatch` with a `tag` input | Validate version/main ancestry, run CI, build agent archives, publish images, then create the GitHub Release |
| `Packages — Publish multi-platform GHCR images` (`packages.yml`) | Reusable call from Release only | Publish Hub, Worker, Web and Agent images for Linux AMD64/ARM64 |
| `Release PR — changelog & SemVer version bump` (`release-pr.yml`) | Push to `main`, manual runs | Release Please opens/updates a Release PR (changelog + `.release-please-manifest.json` version); with `skip-github-release: true` it never creates the GitHub Release itself, and when a Release PR is merged with `RELEASE_TOKEN` configured, it pushes the `v*` tag to trigger `release.yml` automatically |

CI uses Bun 1.4.2 with a frozen lockfile. All actions are pinned to full commit SHAs; update the SHA and version comment together after reviewing upstream changes. Checkout never persists credentials. PR validation has only `contents: read`; it cannot publish or deploy. The `docker-smoke` job also runs with only `contents: read`: it validates `docker compose -f compose.yaml -f compose.tls.yaml --profile full --profile agent config --quiet`, builds every Dockerfile with Buildx into the local daemon only (`load: true`, `push: false` — CI images are never pushed to a registry), and smoke-tests startup: the worker must fail with `DATABASE_URL missing` (and never `Cannot find module`, proving cross-app imports like `../../hub/src/*` are bundled), the hub must log `OpsPilot Hub listening` with dummy env, the web image must print `Ready in` or answer HTTP < 500 on `http://127.0.0.1:3000/`, and the agent image must answer `--help` with `Usage: opspilot-agent [enroll]` inside the non-root Alpine image. The `go` job additionally cross-compiles static (`CGO_ENABLED=0`) `linux/amd64` and `linux/arm64` agent binaries with `-mod=readonly -trimpath -ldflags='-s -w'` into `$RUNNER_TEMP`. Browser checks using synthetic API responses verify UI behavior only, not live authentication, diagnostics or AI integrations.

Configure a GitHub branch rule for `main` requiring pull requests and the **`TypeScript — Tests, types & Web build`** and **`Go agent — Tests`** checks from CI. These replace the old displayed check names `typescript` and `go`; update existing required-check selections when adopting the workflow. Require checks against the latest base branch and disallow bypasses/direct pushes. Workflow YAML alone does not enforce this gate.

### Publish a version

Merge the workflow changes and intended release code into `main` first. Choose an unused SemVer tag; development builds should use a prerelease such as `v0.1.0-rc.1`, not imply production readiness:

```bash
git switch main
git pull --ff-only
git tag -a v0.1.0-rc.1 -m "OpsPilot v0.1.0-rc.1"
git push origin v0.1.0-rc.1
```

Tags must be `vMAJOR.MINOR.PATCH`, optionally with a SemVer prerelease suffix; numeric identifiers cannot have leading zeroes. Build metadata (`+build`) is unsupported, and the version without `v` must fit Docker's 128-character tag limit. The tag commit must be contained in `origin/main`. A tag does not bypass CI. Never move a published tag; use a new version for changed source.

#### Release PRs (Release Please)

`release-pr.yml` runs on every push to `main` (and manually). It uses `googleapis/release-please-action` (SHA-pinned) with `contents: write` + `pull-requests: write`, `skip-github-release: true`, and `include-component-in-tag: false` (so tags are `v<version>`, not `opspilot-v<version>`) to open or update a Release PR that bumps the version in `.release-please-manifest.json` and regenerates `CHANGELOG.md`. The `release-type: simple` strategy deliberately does **not** touch `package.json`, workspace package versions or `bun.lock`, so merging a Release PR cannot break the workspace tests. Conventional Commits control what enters a Release PR: `feat:` (minor) and `fix:` (patch) commits open/update the Release PR, whereas `chore:`, `ci:`, `test:`, `docs:` and `refactor:` commits do not trigger a version bump. Because `skip-github-release: true` skips `manifest.createReleases()` completely, `release.yml` remains the single builder/publisher/signer. Before invoking `release-please-action` on `push`, when a Release PR is merged to `main` (detected via a SemVer bump in `.release-please-manifest.json` from a Release Please commit) and the `RELEASE_TOKEN` repository secret is configured (a scoped PAT or GitHub App token with `contents: write` + `pull_requests: write`), `release-pr.yml` pushes the matching `v<version>` tag using `RELEASE_TOKEN` (which triggers `release.yml` automatically) and swaps the merged PR's label from `autorelease: pending` to `autorelease: tagged` so subsequent Release PRs are never blocked. If `RELEASE_TOKEN` is not configured, create and push the `v*` tag and update the PR label yourself after merging the Release PR (or run `release.yml` via `workflow_dispatch` if a `v*` tag already exists).

#### Manual release via `workflow_dispatch`

`release.yml` also accepts a manual run with a required `tag` input. The `validate` job applies the same strict `vMAJOR.MINOR.PATCH[-prerelease]` check, verifies the tag exists in git (`refs/tags/<tag>`), checks out `refs/tags/<tag>`, and verifies the tag commit is an ancestor of `origin/main` — identical guarantees to a tag push. Downstream jobs (CI gate, binaries, packages, publish) all consume the validated tag/commit outputs, and `packages.yml` accepts either a matching tag push or a `workflow_dispatch` whose dispatched tag input equals the requested version, always re-verifying tag existence and `origin/main` ancestry and building the exact validated commit.

**GitHub `GITHUB_TOKEN` limitation:** tags created by the built-in `GITHUB_TOKEN` do **not** trigger `on: push: tags` workflows. That is why `release-pr.yml` uses the scoped `RELEASE_TOKEN` repository secret when pushing the `v*` tag on Release PR merge (and falls back to `github.token` only for opening PRs when `RELEASE_TOKEN` is unset). If a `v*` tag already exists but was created with `GITHUB_TOKEN`, trigger `release.yml` manually via **Actions → Release → Run workflow** with that `tag`. Tags pushed from a clone or by a PAT do trigger `on: push: tags` normally.

Release assets are `opspilot-agent_<version>_linux_amd64.tar.gz`, the matching `arm64` archive, and `SHA256SUMS`. Each archive contains the executable `opspilot-agent`, `opspilot-agent.service` and `agent.env.example`. Assets are unsigned. GitHub generates release notes; prerelease tags create prereleases without changing GitHub's latest release. Stable tags become latest.

GHCR publishes `ghcr.io/kuenobaikbanget/opspilot-{hub,worker,web,agent}` (forks use their own lowercase owner/repository). `v1.2.3` publishes `1.2.3`, `1.2`, `1` and `latest`; `v0.2.3` omits the `0` alias. Prereleases publish only their full version, never stable aliases. The version comes from the tag, not the private workspace package versions. No npm packages are published.

Only image-publishing jobs get `packages: write`; only the final GitHub Release job gets `contents: write`. Both use the built-in `GITHUB_TOKEN`, not a PAT or production credentials. GitHub Release creation waits for both archives and all images, but publishing is not transactional: failed runs can leave images/aliases already pushed. Inspect a failure before rerunning; already-published releases must not be overwritten.

After first publication, check each package's **Package settings → Manage Actions access** and visibility. GHCR packages default to private, even for public repositories; make them public only deliberately, from a reviewed commit that includes the [MIT license](../LICENSE), and retain applicable third-party notices. Private pulls require package access. See [deployment instructions](DEPLOYMENT.md#published-release-assets-and-container-images) and the [publishing trust boundary](SECURITY.md#release-and-package-publishing).

Nothing deploys automatically. A green release is build/publication evidence, not proof of live DB/auth/WSS/provider integration or production security.

## Definition of done for code changes

- [ ] Update relevant API/DB/contracts/design docs.
- [ ] Add positive and negative tests; include invalid agent payload case.
- [ ] Verify with actual local Hub + one agent + DB.
- [ ] No secrets in test fixtures or logs.
- [ ] Describe metrics impact and backpressure.
- [ ] Preserve read-only tools policy.
- [ ] Verify browser UI in responsive widths.

## First implementation slices (good order)

1. Run DB, Hub health, login, web UI.
2. Enroll Go agent and get first metrics.
3. Confirm threshold incident generated after 2 high samples.
4. Run manual incident + diagnostic evidence.
5. Configure a stored connection in Provider settings with the Hub/Worker master key present; explicitly test, investigate and validate evidence IDs.
6. Resolve incident, query memory and reuse previous resolution in subsequent investigation.
7. Change a deliberately monitored harmless file; verify baseline/change behavior.

For the host-only dashboard slice, follow [the executed smoke coverage](TESTING.md#host-only-slice-verification--2026-11-17): verify first enrollment, selected CPU history, disconnect/historical values, stale samples and reconnect gaps. Host reads poll every 10 seconds; the list is capped at 100 and history at 120, while host totals cover the full fleet. This slice adds no telemetry stream, sampling frequency or metric writes; retention/backpressure remains unchanged and unbounded storage still requires the roadmap work.

## Local dashboard demo data

After initializing the local database, run `bun run db:seed:demo` from the repository root with the same `DATABASE_URL` used by the Hub (Bun loads the root `.env`).

The seed adds six `Demo data` hosts, 365 historical metric samples with a collection gap, five incidents (three open, two resolved), synthetic evidence, completed/failed authored investigation examples and two searchable resolution memories. One host has no measurements. All hosts remain offline because connectivity comes from actual agent sockets, not database status.

The script refuses `NODE_ENV=production` and non-loopback database connections. It inserts atomically under reserved fixture identities, never deletes or overwrites existing records, and a complete existing host set makes reruns a no-op. Partial/colliding fixture identities fail rather than repairing user data. Samples intentionally remain historical; rerunning does not make them live or refresh timestamps.

No agent, diagnostic, HTTP probe or model request is started. Investigation examples have terminal states so the Worker does not execute them. Workload inventory and endpoint checks remain unavailable; this seed does not implement their APIs. Refresh the dashboard and use Incidents, Configuration drift and Incident memory to inspect the persisted examples.

Run the isolated safety negatives with `bun test tests/seed-demo.test.ts`; these reject production and non-loopback targets before connecting to any database.

## BYOK integration tests

Run PostgreSQL 16 disposable, never Compose `pg_data` or a user's database. Set only the dedicated `AI_PROVIDER_TEST_DATABASE_URL` to a loopback PostgreSQL database whose basename starts `opspilot_byok_test`; the helper creates/drops randomized child databases. Without it, DB integration cases explicitly skip; CI provides it. Subprocess tests use `--no-env-file` and allowlisted environments. No paid provider credentials are needed.

```bash
AI_PROVIDER_TEST_DATABASE_URL=postgres://opspilot:opspilot_dev@127.0.0.1:55433/opspilot_byok_test \
  bun --no-env-file test tests/contracts.test.ts tests/seed-demo.test.ts \
  tests/ai-provider-credentials.test.ts tests/ai-provider-http.test.ts \
  tests/ai-provider-adapters.test.ts tests/ai-providers.integration.test.ts \
  tests/ai-provider-migrations.integration.test.ts
bun run typecheck
```

HTTPS fixtures exercise native TLS, lookup pinning, response parsing and real Worker SQL using a dummy CA/credential. Fixture-only code maps an asserted public address to a local listener; this proves the transport contract, not connectivity to a public vendor. Native deadline tests use production 30-second limits with 45-second individual test timeouts.


## Do not overengineer initially

No Redis, NATS, OpenTelemetry backend, Kubernetes Helm chart, advanced agent plugin system, auto-remediation or vector DB until the deterministic core passes test cases. Design for extension, build only what has measured need.

## Dependencies

Bun workspaces install TS frontend dependencies; backend uses built-in Bun HTTP/WebSocket/Postgres for small footprint. `bun.lock` and `agent/go.sum` are committed. Use `bun install --frozen-lockfile` for reproducible installation; update locks intentionally when dependencies change. `go mod tidy` updates Go dependency metadata. The agent targets Linux; use Linux, WSL2, or a Linux container for agent builds and tests rather than native Windows. Keep dependency versions up to date and pin for production.

## Technology References

Primary documentation considered when choosing this starter stack (reviewed as design references, not end-to-end benchmark results):

- Bun workspaces: https://bun.com/docs/pm/workspaces
- Bun workspace scripts / filters: https://bun.com/docs/pm/filter
- Bun HTTP/WebSocket: https://bun.com/docs/runtime/http/websockets
- Bun native SQL: https://bun.com/docs/runtime/sql
- Next.js installation and App Router: https://nextjs.org/docs/app/getting-started/installation
- PostgreSQL indexes: https://www.postgresql.org/docs/current/indexes.html
- Go exec.CommandContext: https://pkg.go.dev/os/exec#CommandContext
- Gorilla WebSocket: https://github.com/gorilla/websocket
- OpenAI API documentation: https://platform.openai.com/docs
- Anthropic Messages API: https://docs.anthropic.com/en/api/messages
- Gemini API: https://ai.google.dev/gemini-api/docs

Versions and model availability change. Verify against upstream documentation when implementing each integration.
