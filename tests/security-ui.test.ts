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
  // Triage breakdown is part of the summary.
  expect(initial.summary).toContain("Triage: open");
  expect(initial.summary).toContain("Triage: acknowledged");
  expect(initial.summary).toContain("Triage: dismissed");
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

  // Severity badges, triage badges and host labels render per row.
  expect(initial.eventsPanel).toContain("critical");
  expect(initial.eventsPanel).toContain("web-01");
  expect(initial.eventsPanel).toContain("backup-01");
  expect(initial.eventsPanel).toContain("Hub");
  expect(initial.eventsPanel).toContain("12x / 30s");
  expect(initial.eventsPanel).toContain("198.51.100.23");
  expect(initial.eventsPanel).toContain("acknowledged");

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
  // Triage section is present with human-review framing.
  expect(inspected.detailPanel).toContain("Human triage");
  expect(inspected.detailPanel).toContain("Acknowledge");
  expect(inspected.detailPanel).toContain("Dismiss");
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

test("Hub-only host filter uses the server-side scope=hub param", async () => {
  const { filtered, requests } = await scenario("hub-only");

  expect(filtered.rowLabels).toHaveLength(1);
  expect(filtered.rowLabels[0]).toContain("admin_login_failed");
  expect(filtered.eventsPanel).not.toContain("fail2ban_ban:sshd");
  // The filter is pushed to the API as scope=hub — no client-side filtering message.
  expect(requests.some((r: string) => r.includes("scope=hub"))).toBe(true);
  expect(filtered.pageText).not.toContain("client-side");
  expect(filtered.actions[0]).toContain("Hub signal (no host incident)");
});

test("triage workflow: acknowledge with note, then reopen", async () => {
  const { afterAcknowledge, afterReopen, requests } = await scenario("triage");

  // Acknowledge POSTs to the triage endpoint with the note.
  const triagePosts = requests.filter((r: string) => r.includes("/triage"));
  expect(triagePosts.length).toBeGreaterThanOrEqual(2);
  expect(triagePosts[0]).toBe("POST /api/security/events/e0000000-0000-4000-8000-000000000002/triage");

  // After acknowledging, the detail panel shows the acknowledged state + note.
  expect(afterAcknowledge.detailPanel).toContain("acknowledged");
  expect(afterAcknowledge.detailPanel).toContain("Investigating with host owner");
  // Reopen is now offered (not Acknowledge).
  expect(afterAcknowledge.detailPanel).toContain("Reopen");

  // After reopening, the state returns to open and triage metadata is cleared.
  expect(afterReopen.detailPanel).toContain("open");
  expect(afterReopen.detailPanel).toContain("Acknowledge");
});

test("a failed triage update surfaces the error inline", async () => {
  const { after, requests } = await scenario("triage-failure");

  expect(requests).toContain("POST /api/security/events/e0000000-0000-4000-8000-000000000002/triage");
  expect(after.alerts.join(" ")).toContain("Fixture triage outage");
  // The signal keeps its open state.
  expect(after.detailPanel).toContain("open");
});

test("triage status filter is pushed to the API server-side", async () => {
  const { filtered, requests } = await scenario("triage-filter");

  expect(requests.some((r: string) => r.includes("triageStatus=acknowledged"))).toBe(true);
  // Only the acknowledged fixture event (listening_port_opened) matches.
  expect(filtered.rowLabels).toHaveLength(1);
  expect(filtered.rowLabels[0]).toContain("listening_port_opened");
});

test("server-backed pagination navigates pages with range and total", async () => {
  const { initial, afterNext, afterPrevious, requests } = await scenario("pagination");

  // 34 total events (4 fixture + 30 inflated), page size 25.
  expect(initial.pagination).toContain("of 34");
  expect(initial.pagination).toContain("page 1 of 2");

  // Next page requests offset=25.
  expect(requests.some((r: string) => r.includes("offset=25"))).toBe(true);
  expect(afterNext.pagination).toContain("page 2 of 2");
  expect(afterNext.pagination).toContain("26–34");

  // Previous returns to page 1.
  expect(afterPrevious.pagination).toContain("page 1 of 2");
});

test("?event= deep link pre-selects the matching signal", async () => {
  const { initial } = await scenario("deep-link");

  // The fail2ban event (e0000000-...-0002) is pre-selected in the detail panel.
  expect(initial.detailPanel).toContain("fail2ban_ban:sshd");
  expect(initial.detailPanel).toContain("Signal detail");
});

test("partial source IP shows hint and does not send invalid srcIp query until complete", async () => {
  const { partial, valid, requests } = await scenario("partial-src-ip");

  expect(partial.ariaInvalid).toBe("true");
  expect(partial.hint).toContain("Enter a full IPv4 or IPv6 address");
  expect(requests.some((r: string) => r.includes("srcIp=192.0&") || r.endsWith("srcIp=192.0"))).toBe(false);

  expect(valid.ariaInvalid).toBeNull();
  expect(valid.hint).toBeNull();
  expect(requests.some((r: string) => r.includes("srcIp=192.0.2.10"))).toBe(true);
  expect(valid.rowLabels).toHaveLength(1);
  expect(valid.rowLabels[0]).toContain("admin_login_failed");
});

test("summary window change does not refetch or reset events page, and page clamps when total shrinks", async () => {
  const { onPage2, afterHoursRequests, afterHours, afterShrink } = await scenario("pagination-shrink");

  expect(onPage2.pagination).toContain("page 2 of 2");
  // Changing summary window only fetches /api/security/summary?hours=72 and keeps page 2.
  expect(afterHoursRequests).toEqual(["GET /api/security/summary?hours=72"]);
  expect(afterHours.pagination).toContain("page 2 of 2");

  // When total shrinks from 34 to 20, page clamps to 1 of 1 with 1-20 (never 26-20).
  expect(afterShrink.pagination).toContain("Showing 1–20 of 20 · page 1 of 1");
  expect(afterShrink.pagination).not.toContain("26–20");
});

test("changing a filter from page 2 resets to offset=0 in a single events request", async () => {
  const { afterFilterRequests, after } = await scenario("filter-reset");

  const eventRequests = afterFilterRequests.filter((r: string) => r.startsWith("GET /api/security/events"));
  expect(eventRequests).toHaveLength(1);
  expect(eventRequests[0]).toContain("severity=high");
  expect(eventRequests[0]).not.toContain("offset=25");
  expect(after.pagination).toContain("page 1 of");
});

test("?event= deep link fetches and selects a signal on page 2+ and supports triage updates", async () => {
  const { selected, afterTriage, requests } = await scenario("deep-link-page2");

  expect(requests).toContain("GET /api/security/events/e0000000-0000-4000-8000-000000000129");
  expect(selected.detailPanel).toContain("pagination_rule_29");
  expect(selected.detailPanel).toContain("Signal detail");

  expect(requests).toContain("POST /api/security/events/e0000000-0000-4000-8000-000000000129/triage");
  expect(afterTriage.detailPanel).toContain("acknowledged");
});

test("malformed non-UUID ?event= deep link surfaces a notice without calling the events/:id API", async () => {
  const { initial, requests } = await scenario("deep-link-invalid");

  expect(requests.some((r: string) => r.includes("/api/security/events/not-a-uuid"))).toBe(false);
  expect(initial.alerts.join(" ")).toContain("invalid (expected a UUID)");
  expect(initial.detailPanel).toContain("Select a signal");
});

test("?host= deep link pre-filters security events to that host", async () => {
  const { filtered, requests } = await scenario("host-deep-link");

  expect(requests.some((r: string) => r.includes("agentId=a0000000-0000-4000-8000-000000000001"))).toBe(true);
  expect(filtered.rowLabels.length).toBeGreaterThan(0);
  expect(filtered.rowLabels.every((label: string) => !label.includes("admin_login_failed"))).toBe(true);
});

test("switching selected signal clears draft triage note and successful triage refreshes summary", async () => {
  const { beforeSwitch, afterSwitch, afterTriageRequests, after } = await scenario("triage-note-clear");

  expect(beforeSwitch).toBe("Draft note for fail2ban only");
  expect(afterSwitch).toBe("");
  expect(afterTriageRequests.some((r: string) => r.startsWith("POST /api/security/events/e0000000-0000-4000-8000-000000000004/triage"))).toBe(true);
  expect(afterTriageRequests.some((r: string) => r.startsWith("GET /api/security/summary"))).toBe(true);
  expect(after.detailPanel).not.toContain("Draft note for fail2ban only");
});
