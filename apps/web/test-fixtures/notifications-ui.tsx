import { closeDom } from "../../../tests/fixtures/home-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { NotificationChannel, NotificationDelivery } from "../../../packages/contracts/src/index";
import { NotificationChannels } from "../components/notification-channels";
import { useNotifications } from "../app/(workspace)/use-notifications";

let currentChannel: NotificationChannel = {
  id: "c0000000-0000-4000-8000-000000000001",
  name: "Ops Slack",
  kind: "slack",
  enabled: true,
  targetHost: "hooks.slack.com",
  eventTypes: ["threshold_breach", "incident_created"],
  lastTestStatus: null,
  lastTestAt: null,
  lastTestErrorCode: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const currentDeliveries: NotificationDelivery[] = [
  {
    id: "d0000000-0000-4000-8000-000000000001",
    channelId: currentChannel.id,
    channelName: currentChannel.name,
    channelKind: currentChannel.kind,
    incidentId: "11111111-1111-4111-8111-111111111111",
    eventType: "incident_created",
    dedupKey: "incident_created:11111111-1111-4111-8111-111111111111",
    payloadSummary: "Manual incident created",
    status: "sent",
    attempts: 1,
    maxAttempts: 3,
    nextAttemptAt: null,
    lastHttpStatus: 200,
    lastErrorCode: null,
    createdAt: "2026-01-01T00:01:00.000Z",
    sentAt: "2026-01-01T00:01:02.000Z",
  },
];

let channelsGetCount = 0;
let heldPollGet: { resolve: () => void; snapshot: NotificationChannel } | null = null;
let holdNextChannelsGet = false;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = init?.method ?? "GET";

  if (url.startsWith("/api/notifications/channels/") && method === "PATCH") {
    const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<NotificationChannel>;
    currentChannel = { ...currentChannel, ...patch };
    return new Response(JSON.stringify({ channel: currentChannel }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (url === "/api/notifications/channels" && method === "GET") {
    channelsGetCount += 1;
    if (holdNextChannelsGet) {
      holdNextChannelsGet = false;
      const snapshot = { ...currentChannel };
      const deferred = Promise.withResolvers<void>();
      heldPollGet = { resolve: deferred.resolve, snapshot };
      await deferred.promise;
      return new Response(JSON.stringify({ channels: [snapshot], encryptionConfigured: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ channels: [currentChannel], encryptionConfigured: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (url.startsWith("/api/notifications/deliveries") && method === "GET") {
    return new Response(JSON.stringify({ deliveries: currentDeliveries }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  throw new Error(`Unexpected fetch ${method} ${url}`);
}) as typeof fetch;

let latestRefresh: (() => Promise<void>) | null = null;

function Harness() {
  const { channels, deliveries, encryptionConfigured, loading, error, refresh } = useNotifications();
  latestRefresh = refresh;
  return (
    <NotificationChannels
      channels={channels}
      deliveries={deliveries}
      encryptionConfigured={encryptionConfigured}
      loading={loading}
      error={error}
      onRefresh={refresh}
    />
  );
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
};

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

try {
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });

  // Open the editor briefly to inspect event checkbox labels, then close.
  const addButton = document.querySelector("button")!;
  await act(async () => {
    addButton.click();
    await flush();
  });
  const editorText = document.querySelector(".provider-editor")?.textContent ?? "";
  const cancelButton = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Cancel")!;
  await act(async () => {
    cancelButton.click();
    await flush();
  });

  const tableAndDeliveryText = container.textContent ?? "";

  // Start an in-flight polling refresh while channel is still enabled=true.
  holdNextChannelsGet = true;
  let pollPromise!: Promise<void>;
  await act(async () => {
    pollPromise = latestRefresh!();
    await flush();
  });
  const getsBeforeMutation = channelsGetCount;

  // Mutate (Disable Ops Slack) while the old poll GET is still in-flight.
  const toggleButton = Array.from(document.querySelectorAll("button")).find(
    (b) => b.getAttribute("aria-label") === "Disable Ops Slack",
  )!;
  let clickDone = false;
  await act(async () => {
    toggleButton.click();
    await flush();
    clickDone = true;
  });

  // Release the stale in-flight poll GET (which carries enabled=true).
  // The hook must queue and run a follow-up GET carrying enabled=false.
  await act(async () => {
    heldPollGet!.resolve();
    await pollPromise;
    await flush();
  });

  const getsAfterMutation = channelsGetCount;
  const afterToggleText = container.textContent ?? "";
  const reenableButton = Array.from(document.querySelectorAll("button")).find(
    (b) => b.getAttribute("aria-label") === "Enable Ops Slack",
  );

  console.log(JSON.stringify({
    editorText,
    tableAndDeliveryText,
    getsBeforeMutation,
    getsAfterMutation,
    clickDone,
    afterToggleText,
    hasEnableButton: Boolean(reenableButton),
  }));
} finally {
  await act(async () => {
    root.unmount();
  });
  await closeDom();
}
