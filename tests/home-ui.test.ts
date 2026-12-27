import { expect, test } from "bun:test";

async function scenario(name: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", new URL("../apps/web/test-fixtures/home-ui.tsx", import.meta.url).pathname, name], {
    env: { PATH: process.env.PATH || "", NODE_ENV: "development" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(`Home UI scenario ${name} failed: ${stderr || stdout}`);
  return JSON.parse(stdout);
}

test("an authenticated host dashboard stays usable when the initial incident read fails", async () => {
  const { initial, related, incidentList } = await scenario("cold-failure");
  expect(initial.protectedVisible).toBe(true);
  expect(initial.loginVisible).toBe(false);
  expect(initial.incidentCount).toContain("Unavailable");
  expect(initial.alerts.join(" ")).toContain("Fixture incident failure");
  expect(related).toContain("Related incident data is unavailable.");
  expect(incidentList).not.toContain("No incidents recorded");
});

test("incident recovery removes its own error without hiding an unrelated action failure", async () => {
  const { failed, recovered } = await scenario("recovery");
  expect(failed.alerts.join(" ")).toContain("Fixture incident failure");
  expect(failed.alerts.join(" ")).toContain("Fixture sign-out failure");
  expect(recovered.protectedVisible).toBe(true);
  expect(recovered.incidentCount).toBe("1");
  expect(recovered.alerts.join(" ")).not.toContain("Fixture incident failure");
  expect(recovered.alerts.join(" ")).toContain("Fixture sign-out failure");
});

test("a failed incident refresh retains labeled cached observations until recovery", async () => {
  const { initial, cached, related, recovered } = await scenario("cached-failure");
  expect(initial.incidentCount).toBe("1");
  expect(cached.incidentCount).toBe("1");
  expect(cached.incidentContext).toContain("cached");
  expect(related).toContain("Fixture CPU incident");
  expect(recovered.incidentCount).toBe("1");
  expect(recovered.incidentContext).not.toContain("cached");
  expect(recovered.alerts).toEqual([]);
});

test("a rejected session shows login without fetching protected dashboard data", async () => {
  const { initial, requests } = await scenario("unauthorized");
  expect(initial.protectedVisible).toBe(false);
  expect(initial.loginVisible).toBe(true);
  expect(requests).toEqual(["/api/auth/me"]);
});

test("a signed-out incident deep link loads no protected data until login, then opens the intended queue and detail", async () => {
  const { initial, initialPath, beforeLogin, signedIn, finalPath, heading, detailHeading } = await scenario("deep-link-login");
  expect(initial.protectedVisible).toBe(false);
  expect(initial.loginVisible).toBe(true);
  expect(initialPath).toBe("/incidents");
  expect(beforeLogin).toEqual(["/api/auth/me"]);
  expect(signedIn.loginVisible).toBe(false);
  expect(finalPath).toBe("/incidents");
  expect(heading).toBe("From signal to resolution.");
  expect(detailHeading).toBe("Fixture CPU incident");
});

test("a failed session check offers recovery without treating the outage as authentication", async () => {
  const { initial, beforeRetry, recovered } = await scenario("session-recovery");
  expect(initial.protectedVisible).toBe(false);
  expect(initial.loginVisible).toBe(false);
  expect(initial.alerts.join(" ")).toContain("Fixture session failure");
  expect(beforeRetry).toEqual(["/api/auth/me"]);
  expect(recovered.protectedVisible).toBe(true);
  expect(recovered.incidentCount).toBe("1");
  expect(recovered.alerts).toEqual([]);
});

test("session expiry removes protected observations instead of reporting an incident outage", async () => {
  const { initial, expired } = await scenario("expired-session");
  expect(initial.protectedVisible).toBe(true);
  expect(expired.protectedVisible).toBe(false);
  expect(expired.loginVisible).toBe(true);
  expect(expired.incidentCount).toBeUndefined();
});

test("when dev auth is disabled, the dashboard opens without login and omits sign out", async () => {
  const { initial, requests } = await scenario("auth-disabled");
  expect(initial.protectedVisible).toBe(true);
  expect(initial.loginVisible).toBe(false);
  expect(initial.signOutVisible).toBe(false);
  expect(requests).toContain("/api/auth/me");
});

test("overview risk card and pressure inspector display the host systemd service and fail truthfully", async () => {
  const ok = await scenario("overview-services");
  expect(ok.riskServices).toContain("mock-edge-proxy.service");
  expect(ok.riskServices).toContain("Running");
  expect(ok.inspectorSystemd).toContain("mock-edge-proxy.service");
  expect(ok.inspectorSystemd).toContain("Fresh");
  expect(ok.serviceRequests).toBe(1);

  const failed = await scenario("overview-services-error");
  expect(failed.riskServices).toContain("Unavailable");
  expect(failed.riskServices).not.toContain("Running");
  expect(failed.inspectorSystemd).toContain("Service status is unavailable.");
});

test("a matching incident whose investigation detail fails is unavailable, not never run", async () => {
  const { advisory, requests } = await scenario("investigation-unavailable");
  expect(requests).toContain("/api/incidents/d0000000-0000-4000-8000-000000000002");
  expect(advisory).toContain("Could not load the incident’s investigation record.");
  expect(advisory).not.toContain("Not run");
});

test("a same-host configuration drift incident is not attached to CPU pressure", async () => {
  const { advisory, requests } = await scenario("unrelated-investigation");
  expect(advisory).toContain("No incident for this resource on this device");
  expect(requests).not.toContain("/api/incidents/d0000000-0000-4000-8000-000000000002");
});

test("host history fetches only in Hosts and aborts when leaving", async () => {
  const { onOverview, onHosts, afterLeaving, historyAborted } = await scenario("host-history-visibility");
  expect(onOverview).toBe(0);
  expect(onHosts).toBe(1);
  expect(afterLeaving).toBe(1);
  expect(historyAborted).toBe(true);
});

test("overview dashboard cards show ASCII skeletons while loading and clear cleanly without canvas 2D", async () => {
  const { loadingState, midState, loadedState } = await scenario("ascii-loading-transition");
  expect(loadingState.summarySkeletons).toBeGreaterThan(0);
  expect(loadingState.riskSkeletons).toBeGreaterThan(0);
  expect(loadingState.inspectorSkeletons).toBeGreaterThan(0);
  expect(loadingState.inspectorLoading).toContain("Loading device details…");
  expect(loadingState.endpointSkeletons).toBeGreaterThan(0);
  expect(loadingState.inventorySkeletons).toBeGreaterThan(0);
  expect(loadingState.animatedSkeletons).toBe(0);
  expect(loadingState.overlays).toBe(0);
  expect(loadingState.asciiMarks.revealSurfaceRoots).toBe(0);
  expect(loadingState.asciiMarks.summarySurface).toBe(0);
  expect(loadingState.asciiMarks.summaryInReveal).toBe(0);
  expect(loadingState.asciiMarks.endpointSurface).toBe(0);
  expect(loadingState.asciiMarks.endpointInReveal).toBe(0);
  expect(loadingState.asciiMarks.inventoryHeadInReveal).toBe(0);
  expect(loadingState.asciiMarks.inventoryRowSurfaces).toBe(0);
  expect(loadingState.asciiMarks.surfacesInReveals).toBe(0);
  expect(loadingState.asciiMarks.riskSurfaces).toBe(0);
  expect(loadingState.asciiMarks.inspectorSurfaces).toBe(0);

  expect(midState.summarySkeletons).toBe(0);
  expect(midState.inspectorHost).toBe("Fixture host");
  expect(midState.inspectorLoading).toBeUndefined();
  expect(midState.endpointSkeletons).toBe(0);
  expect(midState.inventorySkeletons).toBe(0);
  expect(midState.serviceSkeletons).toBeGreaterThan(0);
  expect(midState.serviceStatus).toContain("Service · Loading…");
  expect(midState.advisoryBrailleSkeletons).toBeGreaterThan(0);
  expect(midState.advisoryStatus).toContain("AI hypothesis (advisory)");
  expect(midState.advisoryStatus).toContain("Loading recorded AI analysis…");
  expect(midState.asciiMarks.revealSurfaceRoots).toBe(0);
  expect(midState.asciiMarks.riskSurfaces).toBe(1);
  expect(midState.asciiMarks.riskInReveal).toBe(1);
  expect(midState.asciiMarks.riskGauges).toBe(1);
  expect(midState.asciiMarks.riskFades).toBeGreaterThan(0);
  expect(midState.asciiMarks.inspectorSurfaces).toBe(1);
  expect(midState.asciiMarks.inspectorInReveal).toBe(1);
  expect(midState.asciiMarks.inspectorGauges).toBe(1);
  expect(midState.asciiMarks.aiCardSurface).toBe(0);
  expect(midState.asciiMarks.aiCardInReveal).toBe(0);
  expect(midState.asciiMarks.headerInReveal).toBe(1);
  expect(midState.asciiMarks.headerFades).toBe(2);
  expect(midState.asciiMarks.watchlistHeadInReveal).toBe(1);
  expect(midState.asciiMarks.inventoryColumnsInReveal).toBe(1);
  expect(midState.asciiMarks.pressureAsciiCanvases).toBe(0);

  expect(loadedState.remainingSkeletons).toBe(0);
  expect(loadedState.riskServices).toContain("mock-edge-proxy.service");
  expect(loadedState.advisory).toContain("AI hypothesis (advisory)");
  expect(loadedState.advisory).toContain("Sustained worker load saturated CPU.");
  const marks = loadedState.asciiMarks;
  expect(marks.revealSurfaceRoots).toBe(0);
  expect(marks.surfacesInReveals).toBe(7);
  expect(marks.summarySurface).toBe(1);
  expect(marks.summaryInReveal).toBe(1);
  expect(marks.riskSurfaces).toBe(1);
  expect(marks.riskInReveal).toBe(1);
  expect(marks.riskGauges).toBe(1);
  expect(marks.riskFades).toBeGreaterThanOrEqual(3);
  expect(marks.endpointSurface).toBe(1);
  expect(marks.endpointInReveal).toBe(1);
  expect(marks.inspectorSurfaces).toBe(1);
  expect(marks.inspectorInReveal).toBe(1);
  expect(marks.inspectorGauges).toBe(1);
  expect(marks.inspectorFades).toBeGreaterThanOrEqual(4);
  expect(marks.aiCardSurface).toBe(1);
  expect(marks.aiCardInReveal).toBe(1);
  expect(marks.headerInReveal).toBe(1);
  expect(marks.headerFades).toBe(2);
  expect(marks.watchlistHeadInReveal).toBe(1);
  expect(marks.inventoryColumnsInReveal).toBe(1);
  expect(marks.pressureAsciiCanvases).toBe(0);
  expect(marks.inventoryHeadInReveal).toBe(1);
  expect(marks.inventoryRowSurfaces).toBe(1);
  expect(marks.inventoryRowInReveal).toBe(1);
  expect(marks.inventoryFades).toBeGreaterThanOrEqual(2);
});

test("failed fleet and endpoint reads clear ASCII skeletons and report truthful errors", async () => {
  const { remainingSkeletons, overlays, summaryText, endpointText, inventoryText } = await scenario("ascii-error-safety");
  expect(remainingSkeletons).toBe(0);
  expect(overlays).toBe(0);
  expect(summaryText).toContain("Could not load fleet scope");
  expect(endpointText).toContain("Endpoint reachability unavailable");
  expect(inventoryText).toContain("Device inventory unavailable.");
});

test("incident memory shows ASCII while searching and distinguishes a failed read from a confirmed empty result", async () => {
  const { pending, failed, afterStaleResponse, pendingAgain, empty } = await scenario("ascii-memory");
  expect(pending.pending).toBe(true);
  expect(pending.text).not.toContain("No matching resolved incidents");
  expect(failed.pending).toBe(false);
  expect(failed.text).toContain("Incident memory unavailable: Fixture memory outage");
  expect(afterStaleResponse.text).toContain("Incident memory unavailable");
  expect(afterStaleResponse.text).not.toContain("Old search result");
  expect(pendingAgain.pending).toBe(true);
  expect(empty.pending).toBe(false);
  expect(empty.text).toContain("No matching resolved incidents");
});

test("network history stays cached on retry and isolated by host", async () => {
  const { coldFailure, coldPending, coldFailedAgain, before, after, network, cached, pending, failedAgain, other } = await scenario("host-network-history");
  expect(coldFailure).toContain("refresh failed: Fixture history outage");
  expect(coldFailure).toContain("History unavailable");
  expect(coldPending).toContain("Loading resource history");
  expect(coldPending).not.toContain("Cached history");
  expect(coldPending).not.toContain("refresh failed");
  expect(coldFailedAgain).toContain("refresh failed: Fixture history outage");
  expect(coldFailedAgain).toContain("History unavailable");
  expect(after).toBe(before);
  expect(network).toContain("RX (download): 1 Mb/s");
  expect(network).toContain("TX (upload): 0.5 Mb/s");
  expect(cached).toContain("Cached history below is stale");
  expect(cached).toContain("RX (download): 1 Mb/s");
  expect(pending).toContain("Refreshing history. Cached history below is stale.");
  expect(pending).toContain("Cached");
  expect(pending).not.toContain("refresh failed");
  expect(pending).not.toContain("Latest interval");
  expect(failedAgain).toContain("refresh failed: Fixture history outage");
  expect(other).toContain("Network rates unavailable");
  expect(other).not.toContain("Fixture history outage");
  expect(other).not.toContain("RX (download): 1 Mb/s");
});

test("hosts table omits pp-over-limit jargon, selects All on the left by default, and dense resource history bars stay readable", async () => {
  const {
    cpuCellText,
    cpuCellHasSmall,
    resourceButtons,
    stackedYAxisLabels,
    stackedBarCount,
    svgWidth,
    svgHeight,
    barCount,
    minBarWidth,
    yAxisLabels,
    beforeKey,
    afterKey,
  } = await scenario("host-resource-history");
  expect(cpuCellText).toBe("94% / 85%");
  expect(cpuCellHasSmall).toBe(false);
  expect(resourceButtons).toEqual([
    { label: "All", text: "All", pressed: "true" },
    { label: "CPU", text: "CPU94%", pressed: "false" },
    { label: "Memory", text: "Memory40%", pressed: "false" },
    { label: "Disk", text: "Disk25%", pressed: "false" },
  ]);
  expect(stackedYAxisLabels).toEqual(["0", "100", "200", "300"]);
  expect(stackedBarCount).toBe(360);
  expect(yAxisLabels).toEqual(["0%", "50%", "100%"]);
  expect(barCount).toBe(120);
  expect(svgWidth).toBeGreaterThan(1000);
  expect(svgHeight).toBeGreaterThanOrEqual(200);
  expect(minBarWidth).toBeGreaterThanOrEqual(7);
  expect(beforeKey).toContain("40%");
  expect(afterKey).toContain("41%");
});

test("dense network history chart renders full-height scrollable bars with y-axis and keyboard inspection", async () => {
  const {
    svgWidth,
    svgHeight,
    barCount,
    minBarWidth,
    yAxisLabels,
    beforeKey,
    afterKey,
  } = await scenario("host-network-dense");
  expect(yAxisLabels).toHaveLength(3);
  expect(yAxisLabels[0]).toBe("0");
  expect(barCount).toBe(238);
  expect(svgWidth).toBeGreaterThan(1000);
  expect(svgHeight).toBeGreaterThanOrEqual(200);
  expect(minBarWidth).toBeGreaterThanOrEqual(7);
  expect(beforeKey).toContain("Latest interval");
  expect(afterKey).toContain("Historical");
});

test("overview risk card systemd badge transitions to Stale when HostSystemd stale timer fires", async () => {
  const { initialRisk, initialInspector, afterRisk, afterInspector } = await scenario("overview-services-stale-timer");
  expect(initialRisk).toContain("Running");
  expect(initialRisk).not.toContain("Stale");
  expect(initialInspector).toContain("Fresh");
  expect(afterRisk).toContain("Running · Stale");
  expect(afterInspector).toContain("Stale");
});

test("resource history auto-follows newly arriving samples after selecting the latest bar", async () => {
  const { prevSelected, latestSelected, afterNewSample } = await scenario("host-resource-autofollow");
  expect(prevSelected).toContain("42%");
  expect(latestSelected).toContain("55%");
  expect(afterNewSample).toContain("88%");
});

test("HostSignals marks cached signals stale on refresh failure and recovers on retry", async () => {
  const { initialSignals, afterFailure, recovered } = await scenario("host-signals-refresh-failure");
  expect(initialSignals).toContain("Live measured signal.");
  expect(initialSignals).not.toContain("Host signals are unavailable.");
  expect(afterFailure).toContain("Host signals are unavailable.");
  expect(afterFailure).toContain("Stale measured signal. Not live.");
  expect(afterFailure).not.toContain("Live measured signal.");
  expect(recovered).toContain("Live measured signal.");
  expect(recovered).not.toContain("Host signals are unavailable.");
});

test("HostSignals transitions from live to stale when its client-side stale timer fires", async () => {
  const { initialSignals, afterTimer } = await scenario("host-signals-stale-timer");
  expect(initialSignals).toContain("Live measured signal.");
  expect(initialSignals).not.toContain("Stale measured signal. Not live.");
  expect(afterTimer).toContain("Stale measured signal. Not live.");
  expect(afterTimer).not.toContain("Live measured signal.");
});

test("HostSystemd preserves last observation on refresh, deduplicates subscribers, and ignores stale in-flight responses", async () => {
  const {
    initialRequests,
    whilePending,
    afterSecondClickRequests,
    afterNewerResolved,
    afterStaleResolved,
    afterFailedRefresh,
  } = await scenario("overview-services-refresh");

  expect(initialRequests).toBe(1);
  expect(whilePending.requests).toBe(2);
  expect(whilePending.riskSkeletons).toBe(0);
  expect(whilePending.inspectorSkeletons).toBe(0);
  expect(whilePending.riskServices).toContain("mock-edge-proxy.service");
  expect(whilePending.inspectorSystemd).toContain("mock-edge-proxy.service");

  expect(afterSecondClickRequests).toBe(3);
  expect(afterNewerResolved.riskServices).toContain("refreshed-edge-proxy.service");
  expect(afterNewerResolved.inspectorSystemd).toContain("refreshed-edge-proxy.service");
  expect(afterStaleResolved.riskServices).toContain("refreshed-edge-proxy.service");
  expect(afterStaleResolved.inspectorSystemd).toContain("refreshed-edge-proxy.service");

  expect(afterFailedRefresh.inspectorSystemd).toContain("Service refresh failed.");
  expect(afterFailedRefresh.inspectorSystemd).toContain("Showing the last received observation.");
  expect(afterFailedRefresh.inspectorSystemd).toContain("refreshed-edge-proxy.service");
});

test("AsciiPressureTrack waits in pending state until ancestor AsciiCardReveal surface becomes visible", async () => {
  const { beforeReveal, afterSurfaceVisible } = await scenario("pressure-track-offscreen-reveal");

  expect(beforeReveal.riskCardHidden).toBe(true);
  expect(beforeReveal.riskCardOpacity).toBe("0");
  expect(beforeReveal.riskTrackAnim).toBe("pending");
  expect(beforeReveal.inspectorHidden).toBe(true);
  expect(beforeReveal.inspectorOpacity).toBe("0");
  expect(beforeReveal.inspectorTrackAnim).toBe("pending");

  expect(afterSurfaceVisible.riskTrackAnim).toBe("play");
  expect(afterSurfaceVisible.inspectorTrackAnim).toBe("play");
});

test("split island dock renders the five core routes in the left island with the active page marked", async () => {
  const { before, afterNavigate, after } = await scenario("nav-islands");
  expect(before.cluster).toBe(true);
  expect(before.navLabel).toBe("Main navigation");
  expect(before.navIsland).toBe(true);
  expect(before.coreLinks.map((link: { href: string }) => link.href)).toEqual(["/", "/hosts", "/services", "/incidents", "/assistant"]);
  const labels = before.coreLinks.map((link: { text: string }) => link.text);
  expect(labels[0]).toContain("Overview");
  expect(labels[1]).toContain("Hosts");
  expect(labels[2]).toContain("Services");
  expect(labels[3]).toContain("Incidents");
  expect(labels[4]).toContain("Assistant");
  expect(before.activeHref).toBe("/");
  expect(before.coreLinks.filter((link: { current: string | null }) => link.current === "page").map((link: { href: string }) => link.href)).toEqual(["/"]);
  // Open incidents surface as a risk badge with a count on the Incidents tab.
  expect(before.incidentsRisk).toBe(true);
  expect(before.incidentsCount).toContain("1");
  // Navigating through the island moves aria-current="page".
  expect(afterNavigate.activeHref).toBe("/hosts");
  expect(after.activeHref).toBe("/hosts");
});

test("slim header keeps brand, scope pill and only the account menu; the right island carries search, quick add and operations", async () => {
  const { before } = await scenario("nav-islands");
  expect(before.headerPresent).toBe(true);
  expect(before.headerSettings).toBe(false);
  expect(before.headerJump).toBe(false);
  expect(before.scopePill).toContain("Local workspace");
  expect(before.accountPresent).toBe(true);
  expect(before.accountLinks.map((link: { href: string }) => link.href)).toEqual(["/sessions"]);
  expect(before.accountLinks[0].text).toContain("Sessions");
  expect(before.accountButtons).toContain("Sign out");
  // Right utility island.
  expect(before.utilsIsland).toBe(true);
  expect(before.paletteTrigger).toEqual({ haspopup: "dialog", controls: before.paletteDialogId, keyshortcuts: "Control+K Meta+K", label: "Open command search" });
  const [addPop, opsPop] = before.popovers;
  expect(addPop.trigger).toBe("Quick add");
  expect(addPop.links.map((link: { href: string }) => link.href)).toEqual(["/connect", "/new-monitor"]);
  expect(opsPop.trigger).toBe("Operations and settings");
  expect(opsPop.links.map((link: { href: string }) => link.href)).toEqual(["/drift", "/security", "/memory", "/notifications", "/providers", "/skills"]);
});

test("dock popovers close on Escape, outside click and route navigation", async () => {
  const {
    addOpen,
    afterEscape,
    afterOutside,
    afterToggleSecond,
    afterToggleAccount,
    afterPointerSecond,
    focusInsideBeforeEscape,
    focusRestoredOnEscape,
    escapeOutsideFocus,
    afterNavigate,
  } = await scenario("nav-islands");
  expect(addOpen).toBe(true);
  expect(afterEscape).toBe(false);
  expect(afterOutside).toBe(false);
  expect(afterToggleSecond).toEqual({ addOpen: false, addExpanded: "false", opsOpen: true, opsExpanded: "true" });
  expect(afterToggleAccount).toEqual({ opsOpen: false, opsExpanded: "false", accountOpen: true });
  expect(afterPointerSecond).toEqual({ accountOpen: false });
  expect(focusInsideBeforeEscape).toBe(true);
  expect(focusRestoredOnEscape).toEqual({ opsOpen: false, focusedSummary: true });
  expect(escapeOutsideFocus).toEqual({ addOpen: false, keptOutsideFocus: true });
  expect(afterNavigate.opsOpen).toBe(false);
  expect(afterNavigate.activeHref).toBe("/hosts");
});

test("the operations island highlights the settings trigger on secondary routes", async () => {
  const nav = await scenario("nav-islands-ops");
  expect(nav.activeHref).toBeNull();
  expect(nav.coreLinks.filter((link: { current: string | null }) => link.current === "page")).toEqual([]);
  expect(nav.popovers[1].triggerCurrent).toBe("page");
  expect(nav.popovers[1].links.map((link: { href: string }) => link.href)).toEqual(["/drift", "/security", "/memory", "/notifications", "/providers", "/skills"]);
  expect(nav.popovers[1].links[0].current).toBe("page");
});

test("setup routes hide the bottom island cluster but keep the slim header and account menu", async () => {
  const { connect, newMonitor } = await scenario("nav-setup");
  for (const view of [connect, newMonitor]) {
    expect(view.cluster).toBe(false);
    expect(view.navLabel).toBeNull();
    expect(view.coreLinks).toEqual([]);
    expect(view.utilsIsland).toBe(false);
    expect(view.paletteTrigger).toBeNull();
    expect(view.headerPresent).toBe(true);
    expect(view.accountPresent).toBe(true);
    expect(view.accountLinks.map((link: { href: string }) => link.href)).toEqual(["/sessions"]);
  }
});

test("hydrated AsciiCardReveal does not re-hide and replay ASCII over already-painted SSR content unless revealOnHydrate is enabled", async () => {
  const { defaultHydrate, lazyHydrate, explicitRevealOnHydrate } = await scenario("ascii-hydrate-no-flash");
  expect(defaultHydrate.hadSsrOverlay).toBe(false);
  expect(defaultHydrate.hasOverlayAfterHydrate).toBe(true);
  expect(defaultHydrate.surfaceHiddenAttr).toBe(false);
  expect(defaultHydrate.surfaceOpacity).toBe("");
  expect(defaultHydrate.lazyPending).toBe(false);

  expect(lazyHydrate.surfaceHiddenAttr).toBe(false);
  expect(lazyHydrate.surfaceOpacity).toBe("");
  expect(lazyHydrate.lazyPending).toBe(false);

  expect(explicitRevealOnHydrate.surfaceHiddenAttr).toBe(true);
  expect(explicitRevealOnHydrate.surfaceOpacity).toBe("0");
});

test("RiskCard rides cached HostSystemd data inside its own reveal instead of nesting a second AsciiCardReveal", async () => {
  const result = await scenario("overview-cached-systemd-no-nested-reveal");
  expect(result.riskItemHasReveal).toBe(true);
  expect(result.nestedServiceHasReveal).toBe(false);
  expect(result.nestedServiceHasOverlay).toBe(false);
  expect(result.riskServicesText).toContain("mock-edge-proxy.service");
});
