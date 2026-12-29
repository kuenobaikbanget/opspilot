import { expect, test } from "bun:test";

async function runNotificationsScenario() {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", new URL("../apps/web/test-fixtures/notifications-ui.tsx", import.meta.url).pathname],
    {
      env: { PATH: process.env.PATH || "", NODE_ENV: "development" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(`Notifications UI scenario failed: ${stderr || stdout}`);
  return JSON.parse(stdout) as {
    editorText: string;
    tableAndDeliveryText: string;
    getsBeforeMutation: number;
    getsAfterMutation: number;
    clickDone: boolean;
    afterToggleText: string;
    hasEnableButton: boolean;
  };
}

test("incident_created renders as Other incidents and post-mutation refresh queues behind in-flight polling", async () => {
  const result = await runNotificationsScenario();

  expect(result.editorText).toContain("Other incidents");
  expect(result.editorText).toContain("Security alert");
  expect(result.editorText).not.toContain("Any incident");
  expect(result.tableAndDeliveryText).toContain("Other incidents");
  expect(result.tableAndDeliveryText).not.toContain("Any incident");

  expect(result.getsBeforeMutation).toBe(2);
  expect(result.getsAfterMutation).toBe(3);
  expect(result.afterToggleText).toContain("Disabled");
  expect(result.hasEnableButton).toBe(true);
});
