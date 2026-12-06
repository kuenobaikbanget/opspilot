import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const SHA256_RE = /^[a-f0-9]{64}$/;
const SHA1_RE = /^[a-f0-9]{40}$/;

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

test("release.yml and packages.yml pin every third-party action to a full commit SHA", () => {
  for (const rel of [".github/workflows/release.yml", ".github/workflows/packages.yml", ".github/workflows/checks.yml"]) {
    const refs = actionRefs(read(rel));
    expect(refs.length, `${rel} should use third-party actions`).toBeGreaterThanOrEqual(3);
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
