# Deployment & Operational Guide

## Development (recommended first)

1. Install current Bun, Go 1.27.5+, Docker Compose.
2. Copy `.env.example` to `.env` (never commit).
3. Generate Argon2id admin hash with `bun run password:hash -- "..."`; set `ADMIN_PASSWORD_HASH` and clear `ADMIN_PASSWORD`.
4. Set `SESSION_SECRET` >=32 random bytes/characters (`openssl rand -hex 32`).
5. `bun install` → `docker compose up -d db` → `bun run db:init` → `bun run dev`.
6. Visit `http://localhost:3100` (local `bun run dev` runs `next dev -p 3100`; the Compose template below instead serves the production `next start -p 3000` build on `http://localhost:3000`), generate token, start agent.

Use `bun run dev` from **repository root** so root `.env` is loaded as intended; if launching workspaces separately, ensure environment variables are exported or pass `--env-file` explicitly.

## Full Docker Compose template (test before production)

```bash
cp .env.example .env
# Fill ADMIN_PASSWORD_HASH, SESSION_SECRET and AI_PROVIDER_ENCRYPTION_KEY
# Ensure ADMIN_PASSWORD is empty, COOKIE_SECURE=false, and set ALLOWED_ORIGIN=http://localhost:3000
# for local Compose (.env.example defaults to http://localhost:3100 for `bun run dev`).
# For remote deployments, set COOKIE_SECURE=true and ALLOWED_ORIGIN to your exact https://... origin.
docker compose --profile full up --build -d
```

Services: `db`, one-shot `migrate`, `hub`, `worker`, `web`. Hub/Worker wait for successful migrations; Web receives no env_file/master. DB and app ports bind to loopback. For remote exposure, publish **only** reverse-proxy HTTPS endpoint, use `COOKIE_SECURE=true`, and correct `ALLOWED_ORIGIN` (public origin). The Next.js `/api` rewrite points to `http://hub:3001` inside Compose and is built with that origin. Validate reverse proxy `Upgrade` for WSS and origin policy.


## AI provider cutover

For a new installation, generate `AI_PROVIDER_ENCRYPTION_KEY` with `openssl rand -base64 32`, share it with Hub/Worker, then add connections through Provider settings. Keep the master backup separate from DB backups. Saving is not a connection test. HTTPS public API roots only; private gateways and Responses-only OpenAI endpoints are unsupported.

For an existing deployment:

1. Back up PostgreSQL; securely generate/back up the new master.
2. Stop old Hub/Worker binaries before changing schema.
3. Run `bun run db:init` with the new runner (Compose full profile runs its one-shot `migrate` service).
4. If importing old credentials, explicitly export legacy `OPENAI_API_KEY/OPENAI_MODEL`, `ANTHROPIC_API_KEY/ANTHROPIC_MODEL`, `GEMINI_API_KEY/GEMINI_MODEL` into the import process and run `bun --no-env-file run ai:import-env`. Both the package command and its nested importer disable automatic `.env` loading. The script neither reads nor edits `.env`, makes no network/model request, and does not run automatically at startup. Identical reruns are no-ops; collisions roll back the whole import.
5. Start new Hub/Worker/Web and verify connection metadata, then explicitly test the chosen connection/model.
6. Remove legacy provider variables from the deployment once import is verified.

Do not run old binaries against the migrated schema. Legacy completed/failed reports retain results and unrecorded model/base URL; legacy pending jobs fail with a migration notice and must be started again. There is no master rotation/recovery automation: restore the original key or replace provider credentials manually under a replacement master.

## Published release assets and container images

[GitHub release `v0.1.0-rc.2`](https://github.com/kuenobaikbanget/opspilot/releases/tag/v0.1.0-rc.2) publishes both Linux archives and `SHA256SUMS`. Pin a reviewed compatible release; the remote installer requires the finite `opspilot-agent enroll` command. Publishing a release is a deliberate maintainer action, not part of running an install command.

After a successful [tagged release](DEVELOPMENT.md#publish-a-version), archives are named `opspilot-agent_VERSION_linux_amd64.tar.gz` and `opspilot-agent_VERSION_linux_arm64.tar.gz` (VERSION omits the tag's leading `v`). Each contains `opspilot-agent`, `opspilot-agent.service` and `agent.env.example`; `SHA256SUMS` accompanies them. Checksums verify integrity under HTTPS/GitHub trust, not independent publisher authentication.

GHCR provides `ghcr.io/kuenobaikbanget/opspilot-hub`, `opspilot-worker`, `opspilot-web` and `opspilot-agent`, each for Linux AMD64/ARM64. Use the version without `v` as the image tag, for example `ghcr.io/kuenobaikbanget/opspilot-web:0.1.0-rc.1`. Stable releases also publish mutable version aliases and `latest`; prereleases do not. Pin a reviewed image digest for deployment.

The checked-in Compose file still builds from local source. To use published images without changing its service/environment/volume configuration, add an `image: ghcr.io/kuenobaikbanget/opspilot-<component>:<version>` entry to each app service in a local Compose override, then pass that override with `-f` and use `up --no-build`. Keep PostgreSQL separate. The Web image's `/api` rewrite is built for `http://hub:3001`; preserve the `hub` service name. Changing `HUB_INTERNAL_URL` only at runtime does not rebuild that rewrite.

First publication creates packages with private visibility; private pulls require GitHub package access and registry login. Review package visibility/access deliberately before distribution. These images retain the starter's deployment/security limitations; publication is not a production-readiness guarantee.

## Curl-based headless Linux installation

Configure the **Hub server environment**, then restart Hub:

| Variable | Requirement |
|---|---|
| `OPSPILOT_PUBLIC_HUB_URL` | Explicit HTTPS origin reachable and trusted by target hosts; host and optional port only, no credentials, nonroot path, query or fragment. A trailing `/` is canonicalized away. |
| `OPSPILOT_AGENT_VERSION` | Exact existing reviewed release tag `vMAJOR.MINOR.PATCH`, optionally a valid SemVer prerelease; no build metadata or `latest`. Must contain the new `enroll` command. |
| `OPSPILOT_AGENT_REPOSITORY` | Optional safe GitHub `owner/repository`, default `kuenobaikbanget/opspilot`; not a URL or arbitrary download host. |

These values are never inferred from browser location, Host/Forwarded headers, `ALLOWED_ORIGIN` or `HUB_INTERNAL_URL`. Missing/invalid settings yield 503 from authenticated `/api/agents/install-config` and the public installer, not monitoring or manual token issuance. Loopback development has its own command and does not serve the HTTPS installer. Syntax validation is not a release-availability check; the Hub does not query GitHub at runtime. Ensure the public proxy serves `/api/*` and WSS with valid trusted TLS.

Target prerequisites: Linux with **systemd actually running**, amd64 (`x86_64`/`amd64`) or arm64 (`aarch64`/`arm64`), root or sudo, CA trust, `/usr/sbin/nologin`, and `bash`, `curl`, `tar`, `sha256sum`, `install`, `cmp`, `mktemp`, `systemctl`, `useradd`, `groupadd`, `getent`, `runuser`, `env`, `chown`, `chmod` and standard coreutils. No Go toolchain, checkout, browser or inbound agent port is needed. Dependencies are not installed automatically; no Docker/journal group access is granted.

Sign in → **Enroll host**, review the configured Hub/release, generate the command, then choose **Copy install command**. The HTTPS command is one Bash line, even if the wizard wraps it on screen: `curl -q -fsSL --proto '=https' --connect-timeout 10 -m 120 '<hubUrl>/api/agents/install.sh' | bash -s -- --token '<token>'`. SSH to the intended host and paste it unchanged. The bootstrap pipes the Hub-configured installer straight into Bash; the installer executes nothing unless the transfer is complete, because it only invokes `main "$@"` on its final line, so a truncated download fails as a syntax error. The installer validates its inputs before requesting root through sudo if needed; a nonroot piped run serializes the installer to a private 0600 temporary script beside the 0600 token handoff, both removed on exit or signal. An existing root session does not need sudo. It never pipes curl into a privileged shell. HTTPS-only downloads retain certificate checks and have 10-second connect / 120-second total timeouts.

**The command contains a one-time token and may remain in shell history, the clipboard and process arguments.** It expires after 10 minutes and is usable once. Hiding, closing or creating another command does not revoke earlier tokens or erase external copies. Do not share it, log it or include it in screenshots.

The installer selects the archive with `uname` on the target host. It downloads the pinned release directly from GitHub, verifies exactly one matching SHA-256 entry and exactly the three expected regular archive files before installation mutations, and rejects symlink targets. It installs:

| Location | Ownership / mode |
|---|---|
| `/usr/local/bin/opspilot-agent` | root / 0755 |
| `/etc/opspilot/agent.env` | root / 0600, root-owned directory 0750 |
| `/etc/systemd/system/opspilot-agent.service` | root / 0644 |
| `/var/lib/opspilot` | dedicated `opspilot` user/group / 0700 |
| `/var/lib/opspilot/identity.json` | `opspilot` / atomic 0600 |

Finite enrollment runs as `opspilot`; the transient token is absent from the env file and unit and is unset after enrollment. The sandboxed nonroot unit is enabled and started only after enrollment succeeds, to survive SSH logout and reboot. Its explicit `StateDirectoryMode=0700` preserves private directory permissions when systemd prepares state at each start. An existing account must be nonroot with primary group `opspilot`; its memberships/home/shell are not changed.

Only missing files are installed. Same-version reruns require existing binary/unit/env to be byte-identical; conflicts stop with `Existing OpsPilot installation differs; refusing to overwrite`. There is no upgrade, force or uninstall mode. Never remove an existing identity to retry: a valid saved identity is reused without consuming a new token, while a corrupt one fails unchanged. Interrupted installs retain identity/files and remove only private download temporaries.

If enrollment fails, the installer does not start the service. If the Hub consumed a token but the response/identity was lost, obtain a fresh dashboard token; there is no fabricated recovery or automatic orphan-record deletion. For startup failures use `sudo systemctl status opspilot-agent` and `sudo journalctl -u opspilot-agent` without dumping secret-bearing environment. Local `is-active` success is not WSS proof: verify the host is **Online** and has recent, increasing measurements in the dashboard.

## Same-machine HTTP development

Use the same **Connect server** wizard for an ephemeral local agent, not a remote, Tailscale or container-host installation. Use a separate local database and environment. Put these settings in the isolated Hub env file:

```dotenv
NODE_ENV=development
OPSPILOT_DEV_LOOPBACK_INSTALL=true
OPSPILOT_PUBLIC_HUB_URL=http://127.0.0.1:3211
OPSPILOT_AGENT_VERSION=v0.1.0-rc.2
```

Supply the usual local database and admin credentials in that file, migrate the isolated database, then run:

```bash
bun --no-env-file run tools/dev-worktree.ts --web-port 3210 --hub-port 3211 --env-file .env.worktree
```

Use available ports and keep `--hub-port` equal to the origin port: the worktree runner sets the Hub's `PORT` from `--hub-port`, overriding any `PORT` in the env file. For a direct Hub launch, set `PORT` to the origin port instead. Omitting the URL port means 80, not the default Hub port. `localhost`, alternate IP forms and non-loopback addresses are not accepted.

The Hub binds to `127.0.0.1` with the development opt-in. Keep the worktree runner's default Web host (`127.0.0.1`); do not use `--host 0.0.0.0`, an external proxy, or a port forward in this mode. A loopback Hub bind does not protect routes exposed through a proxy. Keep the existing HTTPS origin and leave the flag off in remote deployments.

Sign in at `http://127.0.0.1:3210`, then generate and copy the command. Run it in Bash **from the root of the trusted OpsPilot checkout on the Hub machine, as a regular user**. The command invokes `infra/install/agent-dev.sh` from that checkout; it does not download a script over HTTP. It needs amd64/arm64 Linux, direct HTTPS access to GitHub release assets, trusted CA certificates, `curl`, `tar`, `awk`, `sha256sum`, and standard coreutils. The helper verifies the pinned archive checksum and runs only the agent binary in the foreground. No Go build, sudo, systemd or production identity is used.

Keep the terminal open while verifying **Online** and recent telemetry. **Ctrl+C** stops the agent and removes its private temporary binary/downloads and identity on normal exit. A new run requires a new token and enrolls a new identity; the previous host and telemetry records remain in the development database. Abrupt termination (for example `SIGKILL`) can leave the private temporary directory behind.

## Manual binary agent installation on Ubuntu

```bash
cd agent
make build
sudo install -m 0755 bin/opspilot-agent /usr/local/bin/opspilot-agent
sudo groupadd --system opspilot
sudo useradd --system --gid opspilot --home-dir /var/lib/opspilot --shell /usr/sbin/nologin opspilot
sudo install -d -m 0700 -o opspilot -g opspilot /var/lib/opspilot
sudo install -d -m 0750 -o root -g root /etc/opspilot
sudo install -m 0600 ../infra/systemd/agent.env.example /etc/opspilot/agent.env
# Edit agent.env: HTTPS Hub URL, allowlisted services/config files; omit enrollment token.
# First obtain a token through the authenticated manual API (docs/API.md).
# Replace the Hub origin below with your configured HTTPS origin.
sudo runuser -u opspilot -- env OPSPILOT_HUB_URL=https://hub.example.com \
  OPSPILOT_AGENT_STATE_PATH=/var/lib/opspilot/identity.json \
  OPSPILOT_ENROLL_TOKEN='<one-time-token>' /usr/local/bin/opspilot-agent enroll
sudo cp ../infra/systemd/opspilot-agent.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now opspilot-agent
sudo journalctl -u opspilot-agent -n 50 --no-pager
```

For an existing dedicated account/group, inspect and reuse them rather than rerunning creation commands; never ignore account-creation errors. `enroll` requires an HTTPS origin and exits after saving/reusing a valid identity; unsupported arguments fail with usage. No-argument monitoring retains HTTP for local development only. The dedicated user may not be able to read Nginx config or journal: fix permissions **narrowly**, not by running as root. Keep the token out of the env/unit and never remove an identity as a retry mechanism. This manual route remains usable when dashboard installation metadata is unavailable.

### Optional systemd unit status

In the agent's local `/etc/opspilot/agent.env`, set `OPSPILOT_SYSTEMD_UNIT=nginx.service` (use the exact existing unit name). Empty/unset disables collection. One literal ASCII `.service` name up to 80 characters is supported; no lists, paths, globs or arguments. `OPSPILOT_ALLOWED_SERVICES` still controls only the existing diagnostics. Restart **`opspilot-agent`**, not the monitored unit, to apply the change. Older agents keep sending ordinary telemetry, but both agent and Hub must support v1 status to display it. Keep the host clock synchronized.

Check **Services → Host** or the selected **Hosts** inspector; normal sampling remains on its own interval. No extra access is needed on systems permitting the unprivileged read. If `/usr/bin/systemctl` or a booted system manager is absent, or policy denies the query, the dashboard shows unsupported/unavailable rather than `Stopped`. Do not add root, sudo, bus mounts or new group access to make status work in a container.

## Optional IDS & security monitoring

The Go agent can additionally collect **measured security signals** — listening-port drift, file-integrity changes, Fail2Ban actions and CrowdSec alerts — and report them to the Hub as `security_events` frames (see `docs/API.md` → *Agent → Hub security events v1*). Every collector is **strictly opt-in, read-only and bounded**; nothing here blocks, bans or modifies anything on the host. The agent advertises the ack-gated `security_events` capability only when at least one collector below is enabled, and emits frames only after the Hub acknowledges it. Signals appear in the **Security signals** (`/security`) dashboard next to the Hub's own `hub_auth` events.

| Variable | Default | Effect |
|---|---|---|
| `OPSPILOT_SECURITY_PORT_DRIFT` | `false` | `true` watches `/proc/net/tcp` + `/proc/net/tcp6` for new listening sockets. The first scan only establishes the baseline (no startup alerts); later scans alert on newly opened ports (wildcard binds high, loopback binds low). |
| `OPSPILOT_SECURITY_FIM_PATHS` | empty | Comma-separated **absolute** paths (max 20) of regular files ≤1 MiB to hash with SHA-256. Symlinks, directories, devices and oversized files are never read; file contents never leave the host — only hash prefixes and paths are reported. First scan baselines; later changes/removals alert. |
| `OPSPILOT_SECURITY_FAIL2BAN_LOG` | empty | Absolute path of a Fail2Ban log (e.g. `/var/log/fail2ban.log`) to tail read-only. Starts at EOF (no historical replay), handles rotation/truncation, and aggregates matching `Ban`/`Found` lines per jail+IP within each poll. |
| `OPSPILOT_SECURITY_CROWDSEC_URL` | empty | CrowdSec Local API base URL — **loopback `http(s)://` only** (e.g. `http://127.0.0.1:8080`); anything else disables the collector with a logged warning. Redirects are refused, responses are size-capped, and alerts are deduplicated by an id cursor. |
| `OPSPILOT_SECURITY_CROWDSEC_API_KEY` | empty | LAPI key sent as `X-Api-Key` on loopback only; it is never logged. Both URL and key must be set for the collector to run. |
| `OPSPILOT_SECURITY_INTERVAL_SECONDS` | `30` | Collector poll/flush interval, clamped to 10–300 seconds. |
| `OPSPILOT_SECURITY_QUEUE_PATH` | `<agent state dir>/security-events.queue.jsonl` | Bounded durable queue buffering collected events across socket disconnects and restarts (max 500 events, drop-oldest, 14-minute expiry so the Hub never rejects stale frames, 0600 atomic writes, symlinks refused). `none` falls back to a bounded in-memory queue. |
| `OPSPILOT_SECURITY_STATE_PATH` | `<agent state dir>/security-baseline.json` | Persistent FIM/port-drift baseline (0600 atomic JSON, symlinks refused, 256 KiB cap) so files tampered with or ports opened **while the agent was down** are detected on the first scan after restart. Stores only socket keys and SHA-256 hashes — never API keys, log lines or file contents. `none` disables persistence. |

Durability notes:

- **Collection never stops on disconnect.** The security collectors run on their own ticker independent of the Hub socket; events detected while disconnected are buffered into the durable queue and flushed only after `hello_ack` negotiates `security_events` (an ack that omits it flushes nothing, and unsent batches stay queued for the next reconnect).
- **Baselines survive restarts.** The first run ever still baselines silently (no startup alert storm) and persists the baseline; every later restart diffs the first scan against the persisted baseline, so offline changes alert immediately instead of silently becoming the new normal.
- Both files live alongside `OPSPILOT_AGENT_STATE_PATH` by default; keep that directory on persistent, access-restricted storage (the systemd unit already uses `StateDirectory`).

Least-privilege notes:

- **Fail2Ban log access:** the sandboxed `opspilot` service user normally cannot read `/var/log/fail2ban.log`. On Debian/Ubuntu, add it to the `adm` group instead of running the agent as root: `sudo usermod -aG adm opspilot` (log files under `/var/log` are typically `root:adm` 0640). Restart `opspilot-agent` afterwards. Grant the narrowest read access that works; never relax the unit sandbox.
- **Real client IPs behind proxies/CDNs:** when Nginx/Caddy/Traefik sits behind a tunnel or CDN, Fail2Ban and CrowdSec see the proxy's address (often `127.0.0.1`) unless real-IP restoration is configured. On Nginx set `set_real_ip_from <proxy/CIDR>;` plus `real_ip_header CF-Connecting-IP;` (Cloudflare) or `real_ip_header X-Forwarded-For;` with a trusted `set_real_ip_from` list; on Caddy configure `trusted_proxies` and the equivalent client-IP headers. Only trust proxies you control — a spoofable header lets attackers hide their address.
- **Detection, not prevention:** OpsPilot is read-only detection and triage. Active blocking (IPS) belongs in the host firewall (nftables/iptables), Fail2Ban itself, or CrowdSec bouncers — never in OpsPilot. Escalated signals open incidents for human review; low/medium signals never open incidents automatically.

## Container agent

```bash
# Obtain an enrollment token through the authenticated manual API (docs/API.md), then
OPSPILOT_ENROLL_TOKEN='<one-time-token>' \
  docker compose --profile full --profile agent up --build -d
```

This is intentionally a *limited capability* agent: `/proc` read-only mount may allow CPU/RAM/network telemetry; disk path `/` reflects container filesystem, and systemd/journal may not exist. No default Docker daemon socket mount. To monitor host disk, configure explicit read-only mount and set `OPSPILOT_DISK_PATH` to its mount point; review security implications.

## TLS reverse proxy (reference deployment)

Publish **only** a TLS-terminating reverse proxy; Hub, Web, Worker and PostgreSQL stay on the internal/loopback network. Reference configs live in `infra/proxy/` and the overlay in `compose.tls.yaml`:

```bash
# 1. Put your certificate + key at infra/proxy/certs/fullchain.pem and privkey.pem (key 0600, root-owned)
# 2. Set OPSPILOT_DOMAIN in .env to a name covered by the certificate SAN
# 3. Hub env: COOKIE_SECURE=true, ALLOWED_ORIGIN=https://$OPSPILOT_DOMAIN, and OPSPILOT_PUBLIC_HUB_URL=https://$OPSPILOT_DOMAIN
docker compose -f compose.yaml -f compose.tls.yaml --profile full up -d
```

- **Caddy** (`infra/proxy/Caddyfile`): serves `https://$OPSPILOT_DOMAIN`, proxies `/api/agents/connect` straight to `hub:3001` and everything else to `web:3000`, enforces TLS 1.2/1.3 only, and forwards `Host`, `X-Forwarded-Proto: https`, `X-Forwarded-For` plus `Upgrade`/`Connection` for WebSocket.
- **Nginx** (`infra/proxy/nginx.conf`): equivalent `443 ssl` server with `ssl_protocols TLSv1.2 TLSv1.3`, `map $http_upgrade $connection_upgrade`, the same forwarding headers, long read timeouts on the WSS location, and an HTTP→HTTPS redirect on port 80. Mount it as `/etc/nginx/conf.d/opspilot.conf` with certs at `/etc/nginx/certs/`.
- Agents then connect with `OPSPILOT_HUB_URL=https://$OPSPILOT_DOMAIN` (the agent maps `https://` to `wss://` for `/api/agents/connect`). When the proxy terminates TLS with a **private CA**, install that CA on agent hosts and set `OPSPILOT_CA_CERT_FILE=/etc/opspilot/ca.pem`; the agent loads the system roots (which already honor `SSL_CERT_FILE`/`SSL_CERT_DIR`) plus that bundle and always verifies the server certificate — there is no insecure-skip mode. Enrollment (`/api/agents/enroll`) uses the same trust bundle.
- The Hub never derives a public origin from `Host`/`X-Forwarded-*` headers; it only reads explicit env config, and with `COOKIE_SECURE=true` it issues `Secure` session cookies. Forwarded headers are accepted but never treated as credentials.

## Metrics retention tuning

Worker retention is policy-bounded: raw `metric_samples` are kept `METRIC_RAW_RETENTION_HOURS` (default 168, clamp 1–8760), then rolled up per hour into `metric_samples_hourly` and deleted in the same transaction; rollups expire after `METRIC_ROLLUP_RETENTION_DAYS` (default 90, clamp 1–3650). Each pass processes at most one 6-hour window so the poll loop stays bounded. Tune via env on the Worker; see `docs/SECURITY.md` → Data retention.

## Backup / restore

- Use the checked-in tooling instead of ad-hoc `pg_dump` (never copy a mutable DB volume live):
  ```bash
  # Backup: compressed custom-format archive + SHA-256 sidecar (never overwrites)
  DATABASE_URL=postgres://... tools/backup-db.sh ./backups
  # Restore drill into a FRESH database (refuses non-empty targets unless --clean):
  tools/restore-db.sh ./backups/opspilot-<ts>.dump --target-url postgres://.../restore_drill
  # Verify: checksum, archive structure, then schema/row-count comparison
  bun run tools/validate-backup-restore.ts verify-checksum ./backups/opspilot-<ts>.dump
  bun run tools/validate-backup-restore.ts verify-archive ./backups/opspilot-<ts>.dump
  bun run tools/validate-backup-restore.ts compare "$SOURCE_URL" "$TARGET_URL"
  ```
  `restore-db.sh` always verifies the `.sha256` sidecar and `pg_restore --list` integrity **before** touching the target; a tampered or corrupt archive is rejected. Run a restore drill on a disposable database at least quarterly and after any schema change.
- **At-rest encryption (recommended for production):** set `BACKUP_ENCRYPTION_KEY` (64 hex chars, base64 of 32 bytes, or an >=8-char passphrase) or `BACKUP_ENCRYPTION_KEY_FILE` (a file holding one, e.g. `openssl rand -base64 32 > backup.key`; exactly one of the two may be set). `backup-db.sh` then writes `opspilot-<ts>.dump.enc` (authenticated AES-256-GCM via `tools/backup-crypto.ts`, Bun runtime required — set `BUN_BIN` if `bun` is not on `PATH`): the plaintext dump is staged in a mode-0600 temp file and removed, the `.enc` file is mode 0600, and the `.sha256` sidecar covers the ciphertext. `BACKUP_ENCRYPT=1` forces encryption and fails closed when no valid key is set; a set-but-empty key variable also fails closed. Restore:
  ```bash
  BACKUP_ENCRYPTION_KEY_FILE=./backup.key tools/restore-db.sh ./backups/opspilot-<ts>.dump.enc \
    --target-url postgres://.../restore_drill [--require-encrypted]
  ```
  `restore-db.sh` verifies the sidecar over the `.enc` bytes, decrypts into a mode-0600 temp file that is removed on exit, runs `pg_restore --list` on the decrypted archive, and fails closed on a missing/empty key, wrong key or tampered ciphertext before the target is touched. `--require-encrypted` refuses plain `.dump` archives; plain `.dump` archives remain restorable without a key for backward compatibility.
- **Key management:** back the backup key up separately from the encrypted archives and the database — without it the archives are unrecoverable, and a leaked key plus a leaked archive defeats the encryption. Store the key with restrictive file modes (0600), never in git, logs, URLs or screenshots.
- Protect backup storage and verify restore in a disposable environment.
- Back up `agent` identity securely and document rotation; secret reuse after cloning hosts is dangerous.
- Back up `AI_PROVIDER_ENCRYPTION_KEY` separately; a DB backup without its original master cannot decrypt provider credentials.
- Config drift snapshot table only holds hashes, **not configuration backup**.

## Operator monitoring (TLS certificates and PostgreSQL disk)

OpsPilot monitors its *managed hosts* (agent telemetry thresholds, disk usage diagnostics, endpoint checks), but it does **not** watch its own deployment infrastructure. Operators must monitor, with alerts well before impact:

- **TLS certificate expiry** for the reverse-proxy certificate (`infra/proxy/certs/fullchain.pem` / whatever your CA issues for `$OPSPILOT_DOMAIN`). An expired certificate takes the dashboard, Hub API, WSS agent connections and curl onboarding down at once. Check expiry out-of-band — e.g. a cron/systemd timer running `openssl x509 -enddate -noout -in fullchain.pem` (or `certbot certificates`), or your monitoring stack's TLS-check probe against `https://$OPSPILOT_DOMAIN` — and alert at least 14 days (warning) and 7 days (critical) before `notAfter`. Automate renewal (e.g. certbot renew hooks) and verify the proxy reloads the new cert; after every renewal, confirm `curl -fsS https://$OPSPILOT_DOMAIN/healthz`-style probes and agent WSS reconnects.
- **PostgreSQL disk usage** on the database host/volume. Retention bounds table growth but never caps disk: monitor free space on the volume holding `pg_data` (e.g. `df` on the host, or `SELECT pg_database_size(current_database())` plus volume-level checks) and alert at ~80% used (warning) and ~90% (critical). OpsPilot's own `disk` threshold incidents cover *agent hosts*; add the DB host itself to your monitoring (the agent can monitor the machine it runs on). On alert, prune/verify retention windows (`METRIC_*`, `AUDIT_RETENTION_DAYS`, `CONFIG_SNAPSHOT_RETENTION_DAYS`), take a fresh backup, and only then consider expanding the volume. Also alert on failed/slow backup jobs and on restore-drill failures.
- **Backup freshness:** alert when no successful backup exists within your RPO (e.g. daily backups → alert after 36h), and keep the restore-drill cadence (quarterly and after schema changes) on the calendar.

## Environment variables

Hub: `DATABASE_URL`, `PORT`, `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`, `ALLOWED_ORIGIN`, `COOKIE_SECURE`, `ALERT_*`, `AI_PROVIDER_ENCRYPTION_KEY`, and optional onboarding settings `OPSPILOT_PUBLIC_HUB_URL`, `OPSPILOT_AGENT_VERSION`, `OPSPILOT_AGENT_REPOSITORY`, `OPSPILOT_DEV_LOOPBACK_INSTALL` described above. Worker: `DATABASE_URL`, `AI_PROVIDER_ENCRYPTION_KEY`, `INVESTIGATION_POLL_MS`, `METRIC_RAW_RETENTION_HOURS`, `METRIC_ROLLUP_RETENTION_DAYS`. Web: `HUB_INTERNAL_URL` (server-side Next rewrite, never the public agent origin or master/provider keys). Agent: `OPSPILOT_HUB_URL`, transient `OPSPILOT_ENROLL_TOKEN`, `OPSPILOT_CA_CERT_FILE` (extra PEM CA bundle for private-proxy TLS), `OPSPILOT_AGENT_STATE_PATH`, `OPSPILOT_ALLOWED_SERVICES`, `OPSPILOT_CONFIG_FILES`, `OPSPILOT_ENABLE_DOCKER`, `OPSPILOT_PROC_ROOT`, `OPSPILOT_DISK_PATH`, `OPSPILOT_INTERVAL_SECONDS`, plus the opt-in security collectors `OPSPILOT_SECURITY_PORT_DRIFT`, `OPSPILOT_SECURITY_FIM_PATHS`, `OPSPILOT_SECURITY_FAIL2BAN_LOG`, `OPSPILOT_SECURITY_CROWDSEC_URL`, `OPSPILOT_SECURITY_CROWDSEC_API_KEY`, `OPSPILOT_SECURITY_INTERVAL_SECONDS` (see [Optional IDS & security monitoring](#optional-ids--security-monitoring)). Backup/restore tools: `DATABASE_URL`, `BACKUP_DIR`, `PG_DUMP_BIN`, `PG_RESTORE_BIN`, `PSQL_BIN` (point at a matching-version binary or a wrapper), plus optional at-rest encryption `BACKUP_ENCRYPTION_KEY` / `BACKUP_ENCRYPTION_KEY_FILE` / `BACKUP_ENCRYPT` and `BUN_BIN` (see [Backup / restore](#backup--restore)). Note the port split: local `bun run dev` serves Web on **3100** (`next dev -p 3100`), while the Compose/production web image runs `next start -p 3000` on **3000** — set `ALLOWED_ORIGIN` accordingly (`.env.example` uses the dev origin `http://localhost:3100`).

## Before external deployment

- Add certificate monitoring and correct proxy WSS upgrade — see [Operator monitoring](#operator-monitoring-tls-certificates-and-postgresql-disk) for TLS certificate expiry alerting requirements.
- Restrict admin dashboard to VPN/Tailscale or trusted reverse proxy until auth hardening.
- Pin container image digests, lock dependencies, scan images.
- Add disk usage alerts for PostgreSQL — see [Operator monitoring](#operator-monitoring-tls-certificates-and-postgresql-disk); enable data retention and backup validation (encrypt backups at rest and rehearse restores).
- Do not place production secrets in logs sent to LLM providers without policy, consent and tested redaction.
