// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TextMessage } from "../renderers/text-message";
import { EventRow } from "../renderers/event-row";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { RendererContext } from "../renderers/types";
import type { AgentToolMessage } from "../use-agent-session";
import { readWorkspaceFile } from "@/renderer/platform/files";

const runtime = vi.hoisted(() => ({ native: false }));
vi.mock("@/renderer/shell/workspace-files-cache", async (original) => ({
  ...await original<typeof import("@/renderer/shell/workspace-files-cache")>(),
  peekWorkspaceFiles: () => ["reports/summary.md", "src/b.ts"],
}));

vi.mock("@/renderer/platform/files", async (original) => ({
  ...await original<typeof import("@/renderer/platform/files")>(),
  readWorkspaceFile: vi.fn(async () => null),
}));
vi.mock("@/renderer/platform/app", async (original) => ({
  ...await original<typeof import("@/renderer/platform/app")>(),
  canOpenPathLocally: (path: string) => path?.startsWith("/") === true,
}));
vi.mock("@/renderer/platform/runtime", async (original) => ({
  ...await original<typeof import("@/renderer/platform/runtime")>(),
  isNativeRuntime: () => runtime.native,
  nativeInvoke: vi.fn(async () => null),
}));

const local = "/Users/fixture/project";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const writeText = vi.fn(async () => {});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.checkVisibility ??= () => true;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  runtime.native = false;
  document.body.replaceChildren();
});

async function render(element: ReturnType<typeof h>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() => root.render(h(TooltipProvider, null, element)));
  return { container, unmount: () => act(() => root.unmount()) };
}

async function rightClick(target: Element) {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 4, clientY: 4 });
  await act(async () => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}

function menu() {
  return document.querySelector('[role="menu"][aria-label="File actions"]');
}

function items() {
  return [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent);
}

async function choose(label: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row => row.textContent === label)!;
  await act(async () => { item.click(); });
}

function reply(cwd: string, text: string, active = true) {
  const ctx = { isStreaming: false, attachmentCwd: cwd, attachmentImagesActive: active, openFile: vi.fn(), warmFile: vi.fn() } as unknown as RendererContext;
  return h(TextMessage, { message: { id: "reply", kind: "text", role: "agent", createdAt: 1, text }, ctx });
}

describe("chat file link menu", () => {
  it("copies the workspace-relative path the click would open", async () => {
    const view = await render(reply(local, `See [the app](${local}/src/a.ts:12) and \`src/b.ts\`.`));
    try {
      const link = view.container.querySelector(`[data-file-path="${local}/src/a.ts"]`)!;
      expect(await rightClick(link)).toBe(true);
      expect(menu()).not.toBeNull();
      expect(items()).toEqual(["Copy path", "Copy relative path"]);
      await choose("Copy relative path");
      expect(writeText).toHaveBeenCalledExactlyOnceWith("src/a.ts");
      await act(async () => {});
      expect(menu()).toBeNull();

      expect(await rightClick(view.container.querySelector('[data-file-path="src/b.ts"]')!)).toBe(true);
      await choose("Copy path");
      expect(writeText).toHaveBeenLastCalledWith(`${local}/src/b.ts`);
    } finally {
      await view.unmount();
    }
  });

  it("offers only the relative path for an unsynced cloud workspace", async () => {
    const view = await render(reply(cloud, "Open `src/b.ts`."));
    try {
      expect(await rightClick(view.container.querySelector('[data-file-path="src/b.ts"]')!)).toBe(true);
      expect(items()).toEqual(["Copy relative path"]);
    } finally {
      await view.unmount();
    }
  });

  it("downloads a Cloud file named in a reply, not a folder or a Local file", async () => {
    runtime.native = true;
    const view = await render(reply(cloud, "The report is [here](reports/summary.md), with the others in [reports](reports)."));
    try {
      expect(await rightClick(view.container.querySelector('[data-file-path="reports/summary.md"]')!)).toBe(true);
      expect(items()).toEqual(["Copy relative path", "Download"]);
      await choose("Download");
      expect(readWorkspaceFile).toHaveBeenCalledWith(cloud, "reports/summary.md", { includeVideo: true, streamMedia: true });
      expect(await rightClick(view.container.querySelector('[data-file-path="reports"]')!)).toBe(true);
      expect(items()).toEqual(["Copy relative path"]);
    } finally {
      await view.unmount();
    }
    const onThisMac = await render(reply(local, "Open `src/b.ts`."));
    try {
      expect(await rightClick(onThisMac.container.querySelector('[data-file-path="src/b.ts"]')!)).toBe(true);
      expect(items()).toEqual(["Copy path", "Copy relative path"]);
    } finally {
      await onThisMac.unmount();
    }
  });

  it("leaves web links, prose and hidden chats to the default menu", async () => {
    const view = await render(reply(local, "Read [docs](https://example.test/docs) here."));
    try {
      expect(await rightClick(view.container.querySelector("a")!)).toBe(false);
      expect(await rightClick(view.container.querySelector("p")!)).toBe(false);
      expect(menu()).toBeNull();
    } finally {
      await view.unmount();
    }
    const hidden = await render(reply(local, "Open `src/b.ts`.", false));
    try {
      expect(await rightClick(hidden.container.querySelector('[data-file-path="src/b.ts"]')!)).toBe(false);
      expect(menu()).toBeNull();
    } finally {
      await hidden.unmount();
    }
  });

  it("gives a tool row's file pill the same menu", async () => {
    const message = {
      id: "tool", kind: "tool", toolCallId: "tool", title: "read", toolKind: "read", status: "completed",
      createdAt: 0, updatedAt: 0, rawInput: { file_path: "src/nested/same.ts" },
    } as AgentToolMessage;
    const ctx = { attachmentCwd: local, attachmentImagesActive: true, editBaselines: new Map() } as unknown as RendererContext;
    const view = await render(h(EventRow, { message, ctx, detail: h("pre", null, "body") }));
    try {
      expect(await rightClick(view.container.querySelector('[data-file-path="src/nested/same.ts"]')!)).toBe(true);
      await choose("Copy relative path");
      expect(writeText).toHaveBeenCalledExactlyOnceWith("src/nested/same.ts");
    } finally {
      await view.unmount();
    }
  });
});
