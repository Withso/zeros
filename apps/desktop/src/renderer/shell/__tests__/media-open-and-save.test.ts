// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../shared/ui/primitives/tooltip";

const native = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => undefined),
  listeners: new Map<string, (payload: unknown) => void>(),
  open: vi.fn(),
  read: vi.fn(),
  download: vi.fn(async (_name: string): Promise<string | null> => "/Users/fixture/Downloads/shot.png"),
  reveal: vi.fn(async (_path: string) => {}),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/renderer/platform/runtime", async (original) => ({
  ...await original<typeof import("@/renderer/platform/runtime")>(),
  isNativeRuntime: () => true,
  nativeInvoke: native.invoke,
  nativeListen: async (name: string, handler: (payload: unknown) => void) => {
    native.listeners.set(name, handler);
    return () => native.listeners.delete(name);
  },
}));
vi.mock("@/renderer/platform/files", async (original) => ({
  ...await original<typeof import("@/renderer/platform/files")>(),
  readWorkspaceFile: native.read,
}));
vi.mock("@/renderer/features/agent/file-attachment-transfer", async (original) => ({
  ...await original<typeof import("@/renderer/features/agent/file-attachment-transfer")>(),
  ensureFileAttachment: async () => ({ relativePath: "attachments/stored.mp4" }),
}));
vi.mock("@/renderer/platform/file-media", async (original) => ({
  ...await original<typeof import("@/renderer/platform/file-media")>(),
  openWorkspaceMedia: native.open,
}));
vi.mock("@/renderer/platform/app", async (original) => ({
  ...await original<typeof import("@/renderer/platform/app")>(),
  revealInFinder: native.reveal,
}));
vi.mock("@/renderer/shared/ui/primitives/elements", async (original) => ({
  ...await original<typeof import("@/renderer/shared/ui/primitives/elements")>(),
  toast: native.toast,
}));

import { downloadAttachment } from "../../features/agent/attachment-download";
import { FileMediaPreview } from "../workbench/tabs/file-media-preview";
import { listenForMediaSaves } from "../media-saved-toast";

const local = "/Users/fixture/project";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  native.open.mockImplementation(async () => ({ url: "zeros-media://file/shot", release: vi.fn(), download: native.download }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.replaceChildren();
});

async function renderPreview(cwd: string, streamed: boolean) {
  const actions = document.createElement("div");
  const container = document.createElement("div");
  document.body.append(actions, container);
  const root = createRoot(container);
  await act(async () => root.render(h(TooltipProvider, null, h(FileMediaPreview, {
    kind: "image", cwd, path: "shots/shot.png", active: true, actionsContainer: actions,
    ...(streamed
      ? { mediaSource: { cwd, bytes: 4, media: { version: "v1", mimeType: "image/png" } } }
      : { source: "data:image/png;base64,AAAA" }),
  }))));
  await act(async () => {});
  const button = () => actions.querySelector<HTMLButtonElement>('[aria-label="Open in default app"]');
  return { button, unmount: () => act(() => root.unmount()) };
}

describe("open in default app", () => {
  it("opens a Local workspace image as its workspace item", async () => {
    const view = await renderPreview(local, false);
    try {
      await act(async () => view.button()!.click());
      expect(native.invoke).toHaveBeenCalledExactlyOnceWith("open_media_default", {
        path: "shots/shot.png", root: { kind: "local", folder: local }, item: true,
      });
      expect(native.toast.error).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("opens a cloud image from its synced copy, or saves a copy and opens that", async () => {
    const view = await renderPreview(cloud, true);
    try {
      await act(async () => view.button()!.click());
      expect(native.invoke).toHaveBeenLastCalledWith("open_media_default", {
        path: "shots/shot.png", item: true,
        root: { kind: "cloud", workspaceId: "22222222-2222-4222-8222-222222222222", relativePath: "" },
      });
      expect(native.download).not.toHaveBeenCalled();

      native.invoke.mockImplementation(async (command: string, args?: unknown) => {
        if (command === "open_media_default" && (args as { item?: boolean }).item) throw new Error("This workspace is not synced on this Mac.");
      });
      await act(async () => view.button()!.click());
      expect(native.open).toHaveBeenCalledTimes(2);
      expect(native.download).toHaveBeenCalledExactlyOnceWith("shot.png", expect.objectContaining({ onProgress: expect.any(Function) }));
      expect(native.invoke).toHaveBeenLastCalledWith("open_media_default", { saved: "/Users/fixture/Downloads/shot.png" });
      expect(native.toast.error).not.toHaveBeenCalled();
    } finally {
      native.invoke.mockReset();
      await view.unmount();
    }
  });

  it("hides the action for a cloud file with no stream to save", async () => {
    const view = await renderPreview(cloud, false);
    try {
      expect(view.button()).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});

describe("chat video saves", () => {
  const video = () => ({
    id: "clip", name: "original.mp4", mimeType: "video/mp4", kind: "file" as const,
    size: 4, data: "", delivery: "reference" as const, validation: { ok: true as const },
  });
  const media = { mimeType: "video/mp4", version: "v1" };

  it("streams the stored path with the original name and its own progress", async () => {
    native.read.mockResolvedValue({ bytes: 4, media });
    await downloadAttachment(video(), cloud, new AbortController().signal);
    expect(native.open).toHaveBeenCalledWith({ cwd: cloud, path: "attachments/stored.mp4", bytes: 4, media });
    expect(native.download).toHaveBeenCalledWith("original.mp4", expect.objectContaining({ onProgress: expect.any(Function) }));
  });

  it("releases a source opened after the attachment was retired without starting a save", async () => {
    const controller = new AbortController(), release = vi.fn();
    native.read.mockResolvedValue({ bytes: 4, media });
    native.open.mockImplementationOnce(async () => {
      controller.abort();
      return { release, download: native.download };
    });
    await downloadAttachment(video(), cloud, controller.signal);
    expect(release).toHaveBeenCalledOnce();
    expect(native.download).not.toHaveBeenCalled();
    expect(native.toast.error).not.toHaveBeenCalled();
  });
});

describe("saved notice", () => {
  it("confirms a save with Show in Finder", async () => {
    const off = await listenForMediaSaves();
    native.listeners.get("media-saved")!({ path: "/Users/fixture/Downloads/shot.png" });
    native.listeners.get("media-saved")!({ path: "relative.png" });
    expect(native.toast.success).toHaveBeenCalledTimes(1);
    const [message, options] = native.toast.success.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }];
    expect(message).toBe("Saved shot.png");
    expect(options.action.label).toBe("Show in Finder");
    options.action.onClick();
    expect(native.reveal).toHaveBeenCalledExactlyOnceWith("/Users/fixture/Downloads/shot.png");
    off();
  });
});
