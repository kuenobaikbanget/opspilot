import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const SHA256_RE = /^[a-f0-9]{64}$/;
const SHA1_RE = /^[a-f0-9]{40}$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/** Every third-party `uses:` in a workflow must be pinned to a full 40-char commit SHA. */
function actionRefs(workflow: string): string[] {
  const refs: string[] = [];
  for (const line of workflow.split("\n")) {
    const match = /^\s*uses:\s*(\S+)/.exec(line);
    if (match && !match[1].startsWith("./") && !match[1].startsWith("docker://")) refs.push(match[1]);
  }
  return refs;
}

const dockerfiles = readdirSync(join(ROOT, "infra/docker"))
  .filter((name) => name.startsWith("Dockerfile."))
  .map((name) => `infra/docker/${name}`);

test("every Dockerfile FROM image is pinned to an immutable sha256 digest", () => {
  expect(dockerfiles.length).toBeGreaterThanOrEqual(4);
  for (const rel of dockerfiles) {
    const fromLines = read(rel).split("\n").filter((line) => line.startsWith("FROM "));
    expect(fromLines.length).toBeGreaterThanOrEqual(1);
    for (const line of fromLines) {
      const image = line.replace(/^FROM\s+(--platform=\S+\s+)?/i, "").split(/\s+AS\s+/i)[0].trim();
      const digest = (image.split("@")[1] ?? "").replace(/^sha256:/, "");
      expect(digest, `${rel}: ${line}`).toBeDefined();
      expect(SHA256_RE.test(digest ?? ""), `${rel}: digest must be 64 lowercase hex chars, got "${digest}"`).toBe(true);
      // The human-readable tag must be preserved alongside the digest.
      expect(image.includes(":"), `${rel}: keep the human-readable tag before @sha256`).toBe(true);
    }
  }
});

test("compose.yaml service images are pinned to immutable sha256 digests", () => {
  const compose = read("compose.yaml");
  const images = compose.split("\n").filter((line) => /^\s*image:\s*\S/.test(line)).map((line) => line.trim().replace(/^image:\s*/, ""));
  expect(images.length).toBeGreaterThanOrEqual(1);
  for (const image of images) {
    const digest = (image.split("@")[1] ?? "").replace(/^sha256:/, "");
    expect(image.includes("@sha256:"), `compose.yaml image "${image}" must carry @sha256:<digest>`).toBe(true);
    expect(SHA256_RE.test(digest ?? "")).toBe(true);
  }
});

test("compose.tls.yaml service images are pinned to immutable sha256 digests", () => {
  const compose = read("compose.tls.yaml");
  const images = compose.split("\n").filter((line) => /^\s*image:\s*\S/.test(line)).map((line) => line.trim().replace(/^image:\s*/, ""));
  expect(images.length, "compose.tls.yaml must pin its proxy image").toBeGreaterThanOrEqual(1);
  for (const image of images) {
    const digest = (image.split("@")[1] ?? "").replace(/^sha256:/, "");
    expect(image.includes("@sha256:"), `compose.tls.yaml image "${image}" must carry @sha256:<digest>`).toBe(true);
    expect(SHA256_RE.test(digest ?? ""), `compose.tls.yaml image "${image}" digest must be 64 lowercase hex chars`).toBe(true);
  }
});

test("every Dockerfile runs as a non-root USER", () => {
  for (const rel of dockerfiles) {
    const content = read(rel);
    const userLines = content.split("\n").filter((line) => /^USER\s+\S+/i.test(line));
    expect(userLines.length, `${rel} must set a non-root USER instruction`).toBeGreaterThanOrEqual(1);
    for (const line of userLines) {
      const user = line.replace(/^USER\s+/i, "").trim();
      const isRoot = user === "root" || user === "0" || user.startsWith("0:") || user.startsWith("root:");
      expect(isRoot, `${rel}: USER must not be root, got "${user}"`).toBe(false);
    }
  }
});

test("reverse proxies route /api/* directly to the Hub and set security headers", () => {
  const caddy = read("infra/proxy/Caddyfile");
  const apiStart = caddy.indexOf("handle /api/*");
  expect(apiStart, "Caddyfile must have a dedicated /api/* handle").toBeGreaterThan(-1);
  const apiBlock = caddy.slice(apiStart, caddy.indexOf("handle {", apiStart));
  expect(apiBlock).toContain("reverse_proxy hub:3001");
  expect(apiBlock).not.toContain("web:3000");
  expect(caddy).toContain("@agent_ws path /api/agents/connect");
  for (const header of [
    'Strict-Transport-Security "max-age=31536000"',
    'X-Content-Type-Options "nosniff"',
    'X-Frame-Options "DENY"',
    'Referrer-Policy "strict-origin-when-cross-origin"',
    'Permissions-Policy "camera=(), microphone=(), geolocation=()"',
  ]) {
    expect(caddy, `Caddyfile missing ${header}`).toContain(header);
  }

  const nginx = read("infra/proxy/nginx.conf");
  expect(nginx).toContain("location = /api/agents/connect");
  const apiLoc = nginx.indexOf("location /api/");
  expect(apiLoc, "nginx.conf must route /api/ directly to the hub upstream").toBeGreaterThan(-1);
  expect(nginx.slice(apiLoc, apiLoc + 400)).toContain("proxy_pass http://opspilot_hub");
  expect(nginx).toContain("add_header X-Frame-Options DENY always;");
  expect(nginx).toContain('add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;');
  expect(nginx).toContain("add_header Content-Security-Policy");
});

test("hub JSON responses and the Next.js config carry baseline security headers", () => {
  const http = read("apps/hub/src/http.ts");
  expect(http).toContain('"Cache-Control": "no-store"');
  expect(http).toContain('"X-Content-Type-Options": "nosniff"');
  expect(http).toContain('"X-Frame-Options": "DENY"');
  expect(http).toContain('"Referrer-Policy": "strict-origin-when-cross-origin"');
  const nextConfig = read("apps/web/next.config.ts");
  for (const header of ["X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy", "Permissions-Policy", "Content-Security-Policy"]) {
    expect(nextConfig, `next.config.ts missing ${header}`).toContain(header);
  }
});

test("compose.yaml parameterizes POSTGRES_PASSWORD and healthchecks hub/worker/web", () => {
  const compose = read("compose.yaml");
  expect(compose).toContain("POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-opspilot_dev}");
  expect(compose).toContain("postgres://opspilot:${POSTGRES_PASSWORD:-opspilot_dev}@db:5432/opspilot");
  // Split into top-level service blocks (2-space-indented "name:" lines under services:).
  const lines = compose.split("\n");
  const serviceStarts: { name: string; from: number }[] = [];
  let inServices = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^services:/.test(lines[i])) inServices = true;
    else if (inServices && /^[a-z]/.test(lines[i])) inServices = false;
    else if (inServices) {
      const m = /^  ([A-Za-z0-9_-]+):/.exec(lines[i]);
      if (m) serviceStarts.push({ name: m[1], from: i });
    }
  }
  for (const name of ["hub", "worker", "web"]) {
    const start = serviceStarts.find((s) => s.name === name);
    expect(start, `compose.yaml missing service ${name}`).toBeDefined();
    const from = start!.from;
    const to = serviceStarts.find((s) => s.from > from)?.from ?? lines.length;
    const block = lines.slice(from, to).join("\n");
    expect(block.includes("healthcheck:"), `compose.yaml ${name} must define a healthcheck`).toBe(true);
  }
});

const WORKFLOW_FILES = [
  ".github/workflows/checks.yml",
  ".github/workflows/release.yml",
  ".github/workflows/packages.yml",
  ".github/workflows/release-pr.yml",
];

/** Extract a top-level job block (2-space-indented `name:` up to the next job) from a workflow. */
function jobBlock(workflow: string, jobName: string): string {
  const lines = workflow.split("\n");
  const start = lines.findIndex((l) => l === `  ${jobName}:`);
  expect(start, `job "${jobName}" must exist in the workflow`).toBeGreaterThan(-1);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  [A-Za-z0-9_-]+:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

test("every third-party action in all workflow files is pinned to a full 40-char commit SHA", () => {
  for (const rel of WORKFLOW_FILES) {
    const refs = actionRefs(read(rel));
    expect(refs.length, `${rel} should use third-party actions`).toBeGreaterThanOrEqual(2);
    for (const ref of refs) {
      const at = ref.lastIndexOf("@");
      expect(at, `${rel}: "${ref}" must be pinned with @<commit>`).toBeGreaterThan(-1);
      const sha = ref.slice(at + 1).split("#")[0].trim();
      expect(SHA1_RE.test(sha), `${rel}: "${ref}" must use a 40-char commit SHA, got "${sha}"`).toBe(true);
    }
  }
});

test("release.yml builds amd64 and arm64, ships SHA256SUMS, signs, attests and generates SBOMs", () => {
  const release = read(".github/workflows/release.yml");
  for (const arch of ["amd64", "arm64"]) {
    expect(release.includes(arch), `release.yml must build linux/${arch}`).toBe(true);
    expect(release.includes(`linux_${arch}`) || release.includes(`linux/${arch}`)).toBe(true);
  }
  expect(release.includes("SHA256SUMS")).toBe(true);
  expect(release.includes("sha256sum")).toBe(true);
  // Sigstore keyless blob signing with verification bundles.
  expect(release.includes("cosign sign-blob")).toBe(true);
  expect(release.includes("--bundle")).toBe(true);
  expect(release.includes("id-token: write")).toBe(true);
  // SBOM generation and attestations.
  expect(/sbom-action@/.test(release)).toBe(true);
  expect(/attest-build-provenance@/.test(release)).toBe(true);
  expect(/attest-sbom@/.test(release)).toBe(true);
  expect(/spdx/i.test(release)).toBe(true);
  // Signatures, bundles and SBOMs are attached to the GitHub Release.
  expect(release.includes("*.sig")).toBe(true);
  expect(release.includes("*.bundle")).toBe(true);
  expect(release.includes("*.spdx.json")).toBe(true);
});

/** Check whether a release publish job scans tarball archives using sbom-action `file:` rather than `path:`. */
function sbomActionsUseFileForTarballs(publishBlock: string): boolean {
  const sbomBlocks = publishBlock.match(/uses:\s*anchore\/sbom-action@[\s\S]*?(?=\n\s+- name:|\n*$)/g) ?? [];
  if (sbomBlocks.length === 0) return false;
  return sbomBlocks.every(
    (block) => /\n\s+file:\s+[^\n]+\.tar\.gz(?:\s|$)/.test(block) && !/\n\s+path:\s+[^\n]+\.tar\.gz(?:\s|$)/.test(block),
  );
}

test("release.yml publish job configures sbom-action file input, attestations permission, and cosign legacy outputs", () => {
  const publish = jobBlock(read(".github/workflows/release.yml"), "publish");
  expect(publish).toContain("attestations: write");
  expect(sbomActionsUseFileForTarballs(publish)).toBe(true);
  expect(publish).toContain("--new-bundle-format=false");
  expect(publish).toContain("--output-signature");
  expect(publish).toContain("--output-certificate");

  // Negative checks: path: on a .tar.gz fails syft scan dir:, even if another step uses file:.
  expect(
    sbomActionsUseFileForTarballs(
      `      - name: Generate SPDX SBOM amd64\n        uses: anchore/sbom-action@dfcb83b97731532d72be422cbc51ee64adb6fd56\n        with:\n          file: \${{ runner.temp }}/release/opspilot-agent_0.1.0_linux_amd64.tar.gz\n          format: spdx-json\n      - name: Generate SPDX SBOM arm64\n        uses: anchore/sbom-action@dfcb83b97731532d72be422cbc51ee64adb6fd56\n        with:\n          path: \${{ runner.temp }}/release/opspilot-agent_0.1.0_linux_arm64.tar.gz\n          format: spdx-json`,
    ),
  ).toBe(false);
  expect(sbomActionsUseFileForTarballs("      - name: No SBOM step")).toBe(false);
});

test("packages.yml publishes amd64+arm64, embeds and attests SBOMs", () => {
  const packages = read(".github/workflows/packages.yml");
  expect(packages.includes("linux/amd64,linux/arm64")).toBe(true);
  expect(packages.includes("sbom: true")).toBe(true);
  expect(/sbom-action@/.test(packages)).toBe(true);
  expect(packages.includes("cosign attest")).toBe(true);
  expect(packages.includes("id-token: write")).toBe(true);
  expect(packages.includes("steps.digests.outputs.amd64")).toBe(true);
  expect(packages.includes("steps.digests.outputs.arm64")).toBe(true);

  // Caller job in release.yml must also grant id-token: write to packages.yml.
  const release = read(".github/workflows/release.yml");
  const packagesJobBlock = release.slice(release.indexOf("  packages:"), release.indexOf("  publish:"));
  expect(packagesJobBlock.includes("id-token: write")).toBe(true);
});

test("Caddyfile uses valid Caddy v2 output file log syntax and nginx.conf documents template mount", () => {
  const caddy = read("infra/proxy/Caddyfile");
  expect(caddy).toContain("output file /var/log/caddy/opspilot-access.log");
  expect(caddy).not.toContain("format append");
  const nginx = read("infra/proxy/nginx.conf");
  expect(nginx).toContain("/etc/nginx/templates/opspilot.conf.template");
});

test("negative: unpinned tags and mutable references are rejected by the same checks", () => {
  // Guard the guards: the regexes used above must actually reject mutable references.
  expect(SHA1_RE.test("v6")).toBe(false);
  expect(SHA1_RE.test("main")).toBe(false);
  expect(SHA1_RE.test("10e90e3645eae34f1e60eeb005ba3a3d33f178e8")).toBe(true);
  expect(SHA256_RE.test("9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895")).toBe(true);
  expect(SHA256_RE.test("latest")).toBe(false);
  const sample = "      uses: docker/build-push-action@v6";
  const ref = /^\s*uses:\s*(\S+)/.exec(sample)?.[1] ?? "";
  const sha = ref.slice(ref.lastIndexOf("@") + 1);
  expect(SHA1_RE.test(sha)).toBe(false);
});

/** Returns top-level `apps/<name>/src` dependencies referenced via relative `../../<name>/src/...` imports. */
function crossAppSrcImports(appDir: string): string[] {
  const deps = new Set<string>();
  const srcRoot = join(ROOT, "apps", appDir, "src");
  for (const name of readdirSync(srcRoot)) {
    if (!name.endsWith(".ts") && !name.endsWith(".tsx")) continue;
    const text = read(`apps/${appDir}/src/${name}`);
    for (const match of text.matchAll(/from\s+["']\.\.\/\.\.\/([a-z0-9_-]+)\/src\//g)) {
      if (match[1] !== appDir) deps.add(match[1]);
    }
  }
  return [...deps];
}

function dockerfileCopiesAppSrc(dockerfile: string, depApp: string): boolean {
  const copyRe = new RegExp(`^COPY\\s+(?:--[^\\s]+\\s+)*apps/${depApp}(?:/src)?\\s`, "m");
  return copyRe.test(dockerfile);
}

test("Dockerfile.worker copies all cross-app sources imported by worker", () => {
  const workerDockerfile = read("infra/docker/Dockerfile.worker");
  const deps = crossAppSrcImports("worker");
  expect(deps).toContain("hub");
  for (const dep of deps) {
    expect(dockerfileCopiesAppSrc(workerDockerfile, dep), `Dockerfile.worker must COPY apps/${dep}/src`).toBe(true);
  }
  // Negative check: copying only package.json must fail the check.
  expect(dockerfileCopiesAppSrc("COPY apps/hub/package.json apps/hub/package.json\nCOPY apps/worker apps/worker", "hub")).toBe(false);
});

test("compose.yaml persists container agent queue in /data beside identity", () => {
  const compose = read("compose.yaml");
  const start = compose.indexOf("\n  agent:");
  expect(start).toBeGreaterThan(-1);
  const end = compose.indexOf("\nvolumes:", start);
  expect(end).toBeGreaterThan(start);
  const agentBlock = compose.slice(start, end);
  expect(agentBlock).toContain("OPSPILOT_AGENT_STATE_PATH: /data/identity.json");
  expect(agentBlock).toContain("OPSPILOT_QUEUE_PATH: /data/queue.jsonl");
  expect(agentBlock).toContain("agent_data:/data");
});

test("checks.yml docker-smoke validates compose config, builds all 4 Dockerfiles locally and smoke-tests startup", () => {
  const checks = read(".github/workflows/checks.yml");
  const job = jobBlock(checks, "docker-smoke");
  // Least-privilege job shape.
  expect(job).toContain("runs-on: ubuntu-latest");
  expect(job).toContain("timeout-minutes: 20");
  const permAt = job.indexOf("permissions:");
  expect(permAt, "docker-smoke must declare permissions").toBeGreaterThan(-1);
  expect(job.slice(permAt, permAt + 200)).toContain("contents: read");
  expect(job.slice(permAt, permAt + 200)).not.toMatch(/(packages|id-token|contents:\s*write)/);
  expect(job).toContain("persist-credentials: false");
  // Compose configuration is validated with every profile enabled (and seeded from .env.example when .env is absent on CI).
  expect(job).toContain(".env.example");
  expect(job).toContain(
    "docker compose -f compose.yaml -f compose.tls.yaml --profile full --profile agent config --quiet",
  );
  // Buildx is set up with the exact same SHA-pinned action as packages.yml.
  const packages = read(".github/workflows/packages.yml");
  const buildxSha = /docker\/setup-buildx-action@([a-f0-9]{40})/.exec(packages)?.[1];
  expect(buildxSha, "packages.yml must pin docker/setup-buildx-action to a commit SHA").toBeDefined();
  expect(job).toContain(`docker/setup-buildx-action@${buildxSha}`);
  // All four Dockerfiles are built locally (load) and never pushed.
  for (const component of ["hub", "worker", "web", "agent"]) {
    expect(job, `docker-smoke must build Dockerfile.${component}`).toContain(`infra/docker/Dockerfile.${component}`);
  }
  expect((job.match(/load:\s*true/g) ?? []).length, "each of the 4 builds must use load: true").toBeGreaterThanOrEqual(4);
  expect(job, "docker-smoke must never push images").not.toContain("push: true");
  // worker: fails fast on missing DATABASE_URL and bundles all cross-app imports.
  expect(job).toContain("DATABASE_URL missing");
  expect(job).toContain("Cannot find module");
  // hub: starts with dummy env and logs its listening line.
  for (const needle of ["OpsPilot Hub listening", "DATABASE_URL", "NODE_ENV=production", "ADMIN_PASSWORD_HASH", "SESSION_SECRET"]) {
    expect(job, `hub smoke must reference ${needle}`).toContain(needle);
  }
  // web: next start prints Ready in or answers HTTP < 500 on 127.0.0.1:3000.
  expect(job).toContain("Ready in");
  expect(job).toContain("127.0.0.1:3000");
  // agent: --help prints the usage line inside the non-root Alpine image.
  expect(job).toContain("--help");
  expect(job).toContain("Usage: opspilot-agent [enroll]");
});

test("checks.yml go job cross-compiles static linux amd64 and arm64 agent binaries", () => {
  const job = jobBlock(read(".github/workflows/checks.yml"), "go");
  expect(job).toContain("CGO_ENABLED");
  expect(job).toMatch(/GOOS[=:]\s*"?linux"?/);
  expect(job).toContain("amd64");
  expect(job).toContain("arm64");
  expect(job).toContain("go build");
  expect(job).toContain("-mod=readonly");
  expect(job).toContain("-trimpath");
  expect(job).toContain("-ldflags='-s -w'");
  expect(job).toContain("$RUNNER_TEMP");
});

test("release.yml supports workflow_dispatch with strict tag validation, tag checkout and origin/main ancestry", () => {
  const release = read(".github/workflows/release.yml");
  // Tag push trigger is preserved.
  expect(release).toMatch(/push:\s*\n\s+tags:\s*\n\s+-\s+'v\*'/);
  // workflow_dispatch with a required tag input.
  expect(release).toContain("workflow_dispatch:");
  expect(release).toMatch(/workflow_dispatch:\s*\n\s+inputs:\s*\n\s+tag:\s*\n(?:\s+.+\n)+?\s+required:\s*true/);
  // The strict SemVer pattern from the workflow is re-evaluated here (positive + negative).
  const raw = /pattern='([^']+)'/.exec(release)?.[1];
  expect(raw, "release.yml must carry the strict SemVer pattern").toBeDefined();
  // The file stores the bash ERE with doubled backslashes; collapse them for JS RegExp.
  const semver = new RegExp(raw!.replace(/\\\\/g, "\\"));
  for (const ok of ["v1.2.3", "v0.1.0-rc.1", "v10.20.30-alpha.beta.1", "v0.0.0"]) {
    expect(semver.test(ok), `pattern must accept ${ok}`).toBe(true);
  }
  for (const bad of ["1.2.3", "v1.2", "v1.2.3+build.1", "v01.2.3", "v1.2.3.4", "latest", "v1.2.x", "v1.2.3-"]) {
    expect(semver.test(bad), `pattern must reject ${bad}`).toBe(false);
  }
  expect(release).toContain("leading zeroes"); // numeric prerelease identifiers must not have leading zeroes
  // Manual runs must verify the tag exists and check out refs/tags/<tag>.
  expect(release).toMatch(/git rev-parse --verify "refs\/tags\/\$\{?RELEASE_TAG\}?\^\{commit\}"/);
  expect(release).toContain("git checkout --force");
  expect(release).toContain("refs/tags/");
  // Ancestry in origin/main is still enforced for both triggers.
  expect(release).toContain("git merge-base --is-ancestor");
  expect(release).toContain("refs/remotes/origin/main");
  // Downstream jobs consume validated outputs instead of raw github.ref_name.
  expect(release).toContain("version: ${{ needs.validate.outputs.tag }}");
  expect(release).not.toContain("version: ${{ github.ref_name }}");
  expect(release).toContain("ref: ${{ needs.validate.outputs.commit }}");
  expect(release).toContain("RELEASE_TAG: ${{ needs.validate.outputs.tag }}");
});

test("packages.yml keeps strict tag validation and origin/main ancestry across push and workflow_dispatch", () => {
  const packages = read(".github/workflows/packages.yml");
  const validate = jobBlock(packages, "validate");
  // Strict SemVer (with prerelease identifiers) is still enforced on the input.
  expect(validate).toContain("identifier=");
  expect(validate).toContain("build metadata is not supported");
  // The tag must exist in git and be dereferenced to a commit.
  expect(validate).toMatch(/refs\/tags\/\$\{RELEASE_TAG\}\^\{commit\}/);
  // Push runs still require the exact matching tag ref.
  expect(validate).toContain('refs/tags/$RELEASE_TAG');
  expect(validate).toMatch(/push\)/);
  // workflow_dispatch runs require inputs.version to equal the dispatched tag input.
  expect(validate).toMatch(/workflow_dispatch\)/);
  expect(validate).toContain("github.event.inputs.tag");
  // Any other event is rejected (no silent allow).
  expect(validate).toMatch(/\*\)\s*\n\s+echo .::error::Unsupported event/);
  // Ancestry in origin/main is enforced inside the reusable workflow itself.
  expect(validate).toContain("git merge-base --is-ancestor");
  expect(validate).toContain("refs/remotes/origin/main");
  // The publish job builds the validated commit, never a mutable ref.
  const publish = jobBlock(packages, "publish");
  expect(publish).toContain("ref: ${{ needs.validate.outputs.commit }}");
  expect(publish).toContain("org.opencontainers.image.revision=${{ needs.validate.outputs.commit }}");
  // Negative: the old single-event check must not survive as a loosened OR.
  expect(packages).not.toContain('GITHUB_EVENT_NAME" != push ||');
  // The real publish step still pushes images (that is its job) — unchanged.
  expect(packages).toContain("push: true");
});

test("release-pr.yml is SHA-pinned, least-privilege, never creates bare GitHub Releases and auto-tags only merged Release PRs", () => {
  const rel = read(".github/workflows/release-pr.yml");
  // Exact 40-char SHA of googleapis/release-please-action v5.0.0, fetched via `gh api` (never guessed).
  expect(rel).toContain("googleapis/release-please-action@45996ed1f6d02564a971a2fa1b5860e934307cf7");
  // Least-privilege top-level permissions: exactly contents: write + pull-requests: write.
  expect(rel).toMatch(/^permissions:\s*\n\s+contents:\s*write\b[^\n]*\n\s+pull-requests:\s*write\b[^\n]*$/m);
  expect(rel).not.toContain("id-token");
  expect(rel).not.toMatch(/^\s+packages:/m);
  expect(rel).toContain("skip-github-release: true");
  expect(rel).not.toContain("gh release create");
  expect(rel).toContain("token: ${{ secrets.RELEASE_TOKEN || github.token }}");
  // Auto-tagging runs only on push events, checks manifest diff + Release Please commit, validates SemVer, and masks git auth.
  expect(rel).toContain("if: ${{ github.event_name == 'push' }}");
  expect(rel).toContain("git diff --name-only");
  expect(rel).toContain("::add-mask::");
  expect(rel).toContain("http.https://github.com/.extraheader=");
  // Tagging + `autorelease: pending` -> `autorelease: tagged` handoff must run BEFORE
  // release-please-action, otherwise Release Please sees an untagged merged PR and aborts.
  const tagStepAt = rel.indexOf("- name: Tag merged Release PR to trigger release.yml");
  const rpStepAt = rel.indexOf("- name: Create or update the Release PR");
  expect(tagStepAt).toBeGreaterThan(-1);
  expect(rpStepAt).toBeGreaterThan(tagStepAt);
  expect(rel).toContain("autorelease: pending");
  expect(rel).toContain("autorelease: tagged");
  // Removing `autorelease: pending` must check HTTP status (200/204/404) and fail on other errors,
  // never swallowing failures with `|| true` while leaving `autorelease: pending` attached.
  expect(rel).toContain("-w '%{http_code}' -X DELETE");
  expect(rel).toContain("200|204|404)");
  expect(rel).not.toMatch(/labels\/autorelease%3A%20pending"[\s\S]{0,40}\|\|\s*true/);
  expect(rel).toContain("-w '%{http_code}' -X POST");
  expect(rel).toContain("200|201|422)");
  // Triggers: push to main and manual runs.
  expect(rel).toMatch(/push:\s*\n\s+branches:\s*\[\s*main\s*\]/);
  expect(rel).toContain("workflow_dispatch:");
  expect(rel).toContain("persist-credentials: false");
  // Release Please config: simple strategy keeps package.json / workspace versions / bun.lock intact,
  // and include-component-in-tag: false keeps tags as `vX.Y.Z` rather than `opspilot-vX.Y.Z`.
  const config = JSON.parse(read("release-please-config.json"));
  expect(config["skip-github-release"]).toBe(true);
  expect(config["include-component-in-tag"]).toBe(false);
  // Start scanning after the origin/main PR #43 merge (no v0.1.0 tag exists yet),
  // so Release Please does not re-walk all pre-0.1.0 history.
  expect(config["bootstrap-sha"]).toBe("0bd76e92ed2b87a86ad53e67d4ae6b8a35022792");
  expect(SHA1_RE.test(config["bootstrap-sha"])).toBe(true);
  expect(config.packages["."].releaseType ?? config.packages["."]["release-type"]).toBe("simple");
  expect(config.packages["."]["include-component-in-tag"]).toBe(false);
  expect(config.packages["."]["skip-github-release"]).toBe(true);
  expect(JSON.stringify(config)).not.toContain('"node"');
  expect(JSON.stringify(config)).not.toContain("package.json");
  // Release Please (`simple` strategy) bumps .release-please-manifest.json independently without editing package.json.
  const manifest = JSON.parse(read(".release-please-manifest.json"));
  const pkg = JSON.parse(read("package.json"));
  expect(SEMVER_RE.test(manifest["."] ?? "")).toBe(true);
  expect(SEMVER_RE.test(pkg.version ?? "")).toBe(true);
});

test("negative: docker-smoke and release guards reject the unsafe shapes they are meant to block", () => {
  const checks = read(".github/workflows/checks.yml");
  const smoke = jobBlock(checks, "docker-smoke");
  // A push-enabled smoke build would leak CI images; the guard must fail on it.
  expect(smoke.includes("push: true")).toBe(false);
  // A worker image without bundled cross-app imports fails this exact assertion.
  expect(smoke.includes("Cannot find module")).toBe(true); // asserted as a failure condition
  // Mutable action refs are rejected by the shared pinning guard.
  const bad = "      uses: googleapis/release-please-action@v5";
  const ref = /^\s*uses:\s*(\S+)/.exec(bad)?.[1] ?? "";
  expect(SHA1_RE.test(ref.slice(ref.lastIndexOf("@") + 1))).toBe(false);
  // Non-SemVer dispatch tags are rejected by the release.yml pattern (re-checked here).
  const release = read(".github/workflows/release.yml");
  const raw = /pattern='([^']+)'/.exec(release)?.[1] ?? "";
  const semver = new RegExp(raw.replace(/\\\\/g, "\\"));
  expect(semver.test("v1.2.3+meta")).toBe(false);
  expect(semver.test("not-a-tag")).toBe(false);
  // Manifest/package SemVer values omit the `v` prefix and leading zeroes.
  expect(SEMVER_RE.test("v0.2.0")).toBe(false);
  expect(SEMVER_RE.test("0.2.0+meta")).toBe(false);
  expect(SEMVER_RE.test("01.0.0")).toBe(false);
  // Release PR auto-tag gate matches only Release Please commits, never regular PRs or reverts.
  const rel = read(".github/workflows/release-pr.yml");
  const releaseCommitRaw = /grep -Eq '([^']+)'/.exec(rel)?.[1] ?? "";
  expect(releaseCommitRaw.length).toBeGreaterThan(0);
  const releaseCommitRe = new RegExp(releaseCommitRaw);
  expect(releaseCommitRe.test("chore(main): release opspilot 0.2.0")).toBe(true);
  expect(releaseCommitRe.test("Merge pull request #50 from kuenobaikbanget/release-please--branches--main--components--opspilot")).toBe(true);
  expect(releaseCommitRe.test("fix(agent): handle reconnect")).toBe(false);
  expect(releaseCommitRe.test("feat(web): add filter")).toBe(false);
  expect(releaseCommitRe.test("chore(ci): update test")).toBe(false);
  expect(releaseCommitRe.test('Revert "chore(main): release opspilot 0.2.0"')).toBe(false);
});
