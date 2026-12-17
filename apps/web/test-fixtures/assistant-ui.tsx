import { closeDom } from "../../../tests/fixtures/home-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { PRIVACY_CONSENT_VERSION, type AiPersonaSettings, type AiProvider, type AiSkillSummary, type ChatThread, type PrivacyConsentSettings } from "../../../packages/contracts/src/index";
import { Workspace } from "../app/(workspace)/workspace";
import { AssistantChat } from "../components/assistant-chat";
import { SkillsManager } from "../components/skills-manager";

const scenario = process.argv[2];

const providerA: AiProvider = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "OpenAI",
  protocol: "openai-compatible",
  baseUrl: "https://api.openai.com/v1",
  defaultModel: "gpt-4o-mini",
  enabled: true,
  revision: 1,
  hasApiKey: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastTest: null,
};

const providerB: AiProvider = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Anthropic",
  protocol: "anthropic",
  baseUrl: "https://api.anthropic.com/v1",
  defaultModel: "claude-sonnet-4-20250514",
  enabled: true,
  revision: 1,
  hasApiKey: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastTest: null,
};

let thread: ChatThread = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  title: "Disk triage",
  hostId: null,
  incidentId: null,
  providerId: providerA.id,
  model: "gpt-4o",
  allowLiveAgentChecks: false,
  createdBy: "admin",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const consent: PrivacyConsentSettings = {
  aiEgressConsentGranted: true,
  consentVersion: PRIVACY_CONSENT_VERSION,
  consentedAt: "2026-01-01T00:00:00.000Z",
  consentedBy: "admin",
  redactPii: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const persona: AiPersonaSettings = {
  displayName: "OpsPilot Assistant",
  personaPrompt: "Be concise.",
  fleetContextMd: "",
  maxToolSteps: 4,
  revision: 1,
  updatedBy: "admin",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const skills: AiSkillSummary[] = [];
const patchBodies: unknown[] = [];

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method ?? "GET").toUpperCase();

  if (url === "/api/hosts") return json({ hosts: [], total: 0, online: 0, limit: 100, observed_at: new Date().toISOString(), stale_after_seconds: 60, thresholds: { cpu_percent: 95, memory_percent: 90, disk_percent: 90 } });
  if (url === "/api/incidents") return json([]);
  if (url === "/api/services") return json({ endpoints: [] });
  if (url === "/api/chat/threads" && method === "GET") return json({ threads: [thread] });
  if (url === `/api/chat/threads/${thread.id}` && method === "GET") return json({ thread, messages: [] });
  if (url === `/api/chat/threads/${thread.id}` && method === "PATCH") {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    patchBodies.push(body);
    thread = {
      ...thread,
      ...(Object.hasOwn(body, "providerId") ? { providerId: body.providerId as string | null } : {}),
      ...(Object.hasOwn(body, "model") ? { model: body.model as string | null } : {}),
      ...(Object.hasOwn(body, "allowLiveAgentChecks") ? { allowLiveAgentChecks: Boolean(body.allowLiveAgentChecks) } : {}),
    };
    return json({ thread });
  }
  if (url === `/api/chat/threads/${thread.id}/messages` && method === "POST") {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`event: status\ndata: ${JSON.stringify({ type: "status", threadId: thread.id, messageId: "m1", status: "started" })}\n\n`));
        controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ type: "error", threadId: thread.id, messageId: "m1", code: "provider_http", message: "Upstream returned 502" })}\n\n`));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  }
  if (url === "/api/assistant/persona" && method === "GET") return json({ persona });
  if (url.startsWith("/api/skills") && method === "GET") return json({ skills });

  throw new Error(`Unexpected fetch ${method} ${url}`);
}) as typeof fetch;

const router: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: "fixture",
};

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
};

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  el.value = value;
  const propsKey = Object.keys(el).find(key => key.startsWith("__reactProps$"));
  const props = propsKey ? (el as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey] : undefined;
  props?.onChange?.({ target: el, currentTarget: el });
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
  el.dispatchEvent(new window.Event("change", { bubbles: true }));
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

try {
  if (scenario === "chat-sse-error" || scenario === "chat-provider-switch") {
    await act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <PathnameContext.Provider value="/assistant">
            <Workspace>
              <AssistantChat
                consent={consent}
                consentLoading={false}
                consentError=""
                onConsentRefresh={() => {}}
                providers={[providerA, providerB]}
                providersLoading={false}
              />
            </Workspace>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      );
      await flush();
    });

    if (scenario === "chat-sse-error") {
      const textarea = document.querySelector<HTMLTextAreaElement>("#assistant-composer")!;
      await act(async () => {
        setNativeValue(textarea, "Check disk");
        await flush();
      });
      const submitBtn = document.querySelector<HTMLButtonElement>('.assistant-composer button[type="submit"]')!;
      await act(async () => {
        submitBtn.click();
        await flush();
      });
      const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map((el) => el.textContent ?? "");
      const liveElements = document.querySelectorAll(".assistant-message--live").length;
      console.log(JSON.stringify({ alerts, liveElements, disabled: submitBtn.disabled }));
    } else {
      const select = document.querySelector<HTMLSelectElement>("#thread-provider")!;
      await act(async () => {
        setNativeValue(select, providerB.id);
        await flush();
      });
      console.log(JSON.stringify({ patchBodies, thread }));
    }
  } else if (scenario === "skills-import-error") {
    await act(async () => {
      root.render(<SkillsManager />);
      await flush();
    });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const badFile = new File(["---\nslug: Bad Slug!\n---\n\nBody"], "bad-skill.md", { type: "text/markdown" });
    Object.defineProperty(input, "files", { value: [badFile], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
    const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map((el) => el.textContent ?? "");
    const editorOpen = Boolean(document.querySelector(".skills-editor"));
    console.log(JSON.stringify({ alerts, editorOpen }));
  } else {
    throw new Error(`Unknown scenario: ${scenario}`);
  }
} finally {
  await act(async () => {
    root.unmount();
  });
  await closeDom();
}
