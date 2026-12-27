import { expect, test } from "bun:test";

async function scenario(name: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", new URL("../apps/web/test-fixtures/security-ui.tsx", import.meta.url).pathname, name], {
    env: { PATH: process.env.PATH || "", NODE_ENV: "development" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(`Security UI scenario ${name} failed: ${stderr || stdout}`);
  return JSON.parse(stdout);
}

test("security dashboard renders measured signals with honest summary and distinct incident states", async () => {
  const { initial, requests } = await scenario("reference");

  // Summary strip: measured counts over the window, with the source breakdown.
  expect(initial.summary).toContain("Total signals");
  expect(initial.summary).toContain("4");
  expect(initial.summary).toContain("High / critical");
  expect(initial.summary).toContain("3");
  expect(initial.summary).toContain("Escalated to incidents");
  expect(initial.summary).toContain("1");
  for (const source of ["hub_auth", "agent_port_drift", "agent_fim", "ids_fail2ban", "ids_crowdsec"]) {
    expect(initial.summary).toContain(source);
  }

  // Measured-signal framing is explicit; no AI-conclusion language.
  expect(initial.pageText).toContain("measured signals");
  expect(initial.pageText).toContain("not AI conclusions");

  // Row actions keep the three states distinct:
  // hub-level signal (not escalatable), escalated (Open incident), signal-only (Escalate).
  expect(initial.actions[0]).toContain("Hub signal (no host incident)");
  expect(initial.actions[0]).not.toContain("Escalate to incident");
  expect(initial.actions[1]).toContain("Escalate to incident");
  expect(initial.actions[2]).toContain("Open incident");
  expect(initial.actions[3]).toContain("Escalate to incident");

  // Severity badges and host labels render per row.
  expect(initial.eventsPanel).toContain("critical");
  expect(initial.eventsPanel).toContain("web-01");
  expect(initial.eventsPanel).toContain("backup-01");
  expect(initial.eventsPanel).toContain("Hub");
  expect(initial.eventsPanel).toContain("12x / 30s");
  expect(initial.eventsPanel).toContain("198.51.100.23");

  expect(requests.some((r: string) => r.startsWith("GET /api/security/summary?hours=24"))).toBe(true);
  expect(requests.some((r: string) => r.startsWith("GET /api/security/events"))).toBe(true);
});

test("signal detail inspector shows recorded evidence, not conclusions", async () => {
  const { inspected } = await scenario("reference");

  expect(inspected.detailPanel).toContain("fail2ban_ban:sshd");
  expect(inspected.detailPanel).toContain("fail2ban ban in jail sshd: 12 events from 198.51.100.23");
  expect(inspected.detailPanel).toContain("jail");
  expect(inspected.detailPanel).toContain("sshd");
  expect(inspected.detailPanel).toContain("198.51.100.23");
  expect(inspected.detailPanel).toContain("12x over 30s");
  expect(inspected.detailPanel).toContain("Signal only");
  // Explicit measured-evidence note, distinct from AI hypotheses and resolutions.
  expect(inspected.detailPanel).toContain("measured evidence");
  expect(inspected.detailPanel).toContain("not an AI hypothesis");
});

test("escalating a host signal POSTs once, flips the row to Open incident, and opens the incident", async () => {
  const { afterEscalate, afterOpen, requests, navigations } = await scenario("reference");

  const escalatePosts = requests.filter((r: string) => r === "POST /api/security/events/e0000000-0000-4000-8000-000000000002/escalate");
  expect(escalatePosts).toHaveLength(1);

  // The escalated row now offers Open incident instead of Escalate.
  expect(afterEscalate.actions[1]).toContain("Open incident");
  expect(afterEscalate.actions[1]).not.toContain("Escalate to incident");
  // Other rows are untouched.
  expect(afterEscalate.actions[0]).toContain("Hub signal (no host incident)");
  expect(afterEscalate.actions[3]).toContain("Escalate to incident");

  // Open incident navigates to the incident workspace.
  expect(navigations).toContain("/incidents");
  expect(afterOpen.pageText).toContain("Incidents stub");
});

test("loading state is an explicit status, never an implied zero", async () => {
  const { initial } = await scenario("loading");

  expect(initial.statuses.join(" ")).toContain("Loading security signals");
  expect(initial.summary).toBeNull();
  expect(initial.pageText).not.toContain("No security signals recorded yet");
  expect(initial.pageText).not.toContain("Total signals");
});

test("API failure reports unavailable honestly and recovers on refresh", async () => {
  const { failed, recovered } = await scenario("error");

  // Unavailable is stated explicitly; no zero-count summary and no empty-state wording.
  expect(failed.alerts.join(" ")).toContain("Summary unavailable");
  expect(failed.alerts.join(" ")).toContain("Fixture security outage");
  expect(failed.alerts.join(" ")).toContain("Security signals unavailable");
  expect(failed.alerts.join(" ")).toContain("unavailable is not zero");
  expect(failed.summary).toBeNull();
  expect(failed.pageText).not.toContain("No security signals recorded yet");
  expect(failed.pageText).not.toContain("Total signals");

  // Refresh recovers both the summary and the event list.
  expect(recovered.alerts.join(" ")).not.toContain("Summary unavailable");
  expect(recovered.summary).toContain("Total signals");
  expect(recovered.eventsPanel).toContain("fail2ban_ban:sshd");
});

test("a failed escalation surfaces the error inline and re-enables the action", async () => {
  const { after, escalateButtonDisabled, requests } = await scenario("escalate-failure");

  expect(requests).toContain("POST /api/security/events/e0000000-0000-4000-8000-000000000002/escalate");
  expect(after.alerts.join(" ")).toContain("Fixture escalation outage");
  // The row keeps its signal-only state; the button is usable again.
  expect(after.actions[1]).toContain("Escalate to incident");
  expect(after.actions[1]).not.toContain("Open incident");
  expect(escalateButtonDisabled).toBe(false);
});

test("Hub-only host filter keeps only hub-level signals and says so", async () => {
  const { filtered } = await scenario("hub-only");

  expect(filtered.rowLabels).toHaveLength(1);
  expect(filtered.rowLabels[0]).toContain("admin_login_failed");
  expect(filtered.eventsPanel).not.toContain("fail2ban_ban:sshd");
  expect(filtered.pageText).toContain("Hub-only filters the loaded page client-side");
  expect(filtered.actions[0]).toContain("Hub signal (no host incident)");
});
