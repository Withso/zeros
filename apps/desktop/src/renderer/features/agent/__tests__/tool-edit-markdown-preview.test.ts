// @vitest-environment jsdom
import { pathToFileURL } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditCard } from "../renderers/tool-edit";
import type { RendererContext } from "../renderers/types";
import { BLANK, useSessionsStore } from "../sessions-store";
import type { AgentToolMessage } from "../use-agent-session";

vi.mock("../renderers/diff-hover-preview", async (original) => ({
  ...(await original<typeof import("../renderers/diff-hover-preview")>()),
  DiffHoverPreview: ({ patch }: { patch: string }) => createElement("pre", { "data-test-patch": true }, patch),
}));

const nativeId = "254302de-f62b-44ff-a3d0-f1d71012cb65";
const planPath = `/fixture/home dir/.gemini/antigravity-cli/brain/${nativeId}/implementation_plan.md`;
// The provider builds the resource URI with pathToFileURL (antigravity/updates.ts).
const planUri = pathToFileURL(planPath).href;
const bytes = "# Count seed lines\n\n1. Read seed.txt.\n2. Report the count.\n";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useSessionsStore.getState().clearAll();
  vi.unstubAllGlobals();
});

// The native write_file lifecycle as captured from the pinned provider: a
// pending edit, then a completed update carrying the diff without oldText and
// the provider-enriched embedded Markdown resource.
function persistedPlanWrite(cwd: string, embedded: boolean): AgentToolMessage {
  const store = useSessionsStore.getState();
  store.setSession("chat", { ...BLANK, cwd, sessionId: "execution", executionId: "execution", messages: [] });
  store.applyBridgeUpdate({ sessionId: "execution", update: {
    sessionUpdate: "tool_call", toolCallId: "write-plan", title: "File", kind: "edit", status: "pending",
  } });
  store.applyBridgeUpdate({ sessionId: "execution", update: {
    sessionUpdate: "tool_call_update", toolCallId: "write-plan", kind: "edit", status: "completed",
    title: `File ${planPath}`,
    rawInput: { Path: planPath, Content: bytes, Overwrite: true,
      ArtifactMetadata: { RequestFeedback: true, Summary: "Two-step plan", UserFacing: true } },
    content: [
      { type: "diff", path: planPath, newText: bytes },
      ...(embedded ? [{ type: "content" as const, content: { type: "resource" as const,
        resource: { uri: planUri, mimeType: "text/markdown", text: bytes } } }] : []),
    ],
  } });
  const tool = useSessionsStore.getState().sessions.chat.messages.find(
    (message): message is AgentToolMessage => message.kind === "tool" && message.toolCallId === "write-plan");
  expect(tool?.status).toBe("completed");
  // Rows reload from SQLite as JSON.
  return JSON.parse(JSON.stringify(tool)) as AgentToolMessage;
}

async function renderExpanded(message: AgentToolMessage, active = true) {
  const ctx = { editBaselines: new Map(), attachmentImagesActive: active } as unknown as RendererContext;
  await act(async () => root.render(createElement(EditCard as never, { message, ctx })));
  const disclosure = host.querySelector<HTMLElement>('[aria-expanded="false"]');
  expect(disclosure).not.toBeNull();
  await act(async () => disclosure!.click());
  expect(host.querySelector("[data-test-patch]")?.textContent).toContain("+# Count seed lines");
}

describe("EditCard embedded Markdown preview", () => {
  it.each(["/personal/project", "/organization/project"])(
    "previews a completed plan write's retained Markdown alongside its diff in %s",
    async (cwd) => {
      await renderExpanded(persistedPlanWrite(cwd, true));
      const preview = host.querySelector<HTMLButtonElement>('button[aria-label="Preview implementation_plan.md"]');
      expect(preview).not.toBeNull();
      await act(async () => preview!.click());
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("Report the count.");
    },
  );

  it("leaves an edit without an embedded resource unchanged", async () => {
    await renderExpanded(persistedPlanWrite("/personal/project", false));
    expect(host.querySelector('button[aria-label^="Preview"]')).toBeNull();
  });

  it("keeps the preview inert on a hidden surface", async () => {
    await renderExpanded(persistedPlanWrite("/personal/project", true), false);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Preview implementation_plan.md"]')?.disabled).toBe(true);
  });

  it("does not offer a preview before the edit completes", async () => {
    const pending = { ...persistedPlanWrite("/personal/project", true), status: "in_progress" as const };
    await renderExpanded(pending);
    expect(host.querySelector('button[aria-label^="Preview"]')).toBeNull();
  });
});
