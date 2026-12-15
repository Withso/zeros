// @vitest-environment jsdom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageContentSegment } from "@zeros/protocol/agent-messages";
import { TextMessage } from "../renderers/text-message";
import type { RendererContext } from "../renderers/types";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

const io = vi.hoisted(() => ({
  read: vi.fn(),
  openMedia: vi.fn(),
  poster: vi.fn(),
  release: vi.fn(),
}));

vi.mock("@/renderer/platform/runtime", async (original) => ({
  ...await original<typeof import("@/renderer/platform/runtime")>(),
  isNativeRuntime: () => true,
}));
vi.mock("@/renderer/shell/workspace-file-data-cache", async (original) => ({
  ...await original<typeof import("@/renderer/shell/workspace-file-data-cache")>(),
  loadWorkspaceFileRead: io.read,
  prefetchWorkspaceFileRead: vi.fn(),
  useWorkspaceFileReadSnapshot: ({ path }: { path: string }) => ({
    data: path.endsWith(".png") ? { kind: "image", bytes: 4, dataUrl: "data:image/png;base64,AAAA" } : undefined,
  }),
}));
vi.mock("@/renderer/platform/file-media", () => ({ openWorkspaceMedia: io.openMedia }));
vi.mock("../composer-editor/video-context-files", () => ({ videoPosterFrame: io.poster }));
vi.mock("../attachment-image-source", () => ({ useAttachmentImageSource: () => null }));
vi.mock("../markdown", () => ({
  renderMarkdownSegments: (text: string) => [{ type: "html", html: text }],
  createStreamingMarkdownRenderer: () => (text: string) => [{ type: "html", html: text }],
  fileRefPath: () => null,
}));

const cwd = "/Users/fixture/project";
const shot: MessageContentSegment = {
  type: "attachment", name: "shot.png", mimeType: "image/png", kind: "image", diskPath: ".context/attachments/1/shot.png",
};
const clip = (name: string): MessageContentSegment => ({
  type: "attachment", name, mimeType: "video/mp4", kind: "file", diskPath: `.context/attachments/2/${name}`,
});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  io.read.mockImplementation(async ({ path }: { path: string }) => {
    if (path.endsWith(".png")) return { kind: "image", bytes: 4, dataUrl: "data:image/png;base64,AAAA" };
    if (path.endsWith("gone.mp4")) return { kind: "error", error: "file no longer exists on disk" };
    return { kind: "video", bytes: 2048, media: { version: "v1", mimeType: "video/mp4" } };
  });
  io.openMedia.mockResolvedValue({ url: "zeros-media://file/clip", release: io.release, download: vi.fn() });
  io.poster.mockResolvedValue("data:image/jpeg;base64,POSTER");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderMessage(segments: MessageContentSegment[], active = true) {
  await act(async () => root.render(h(TooltipProvider, null, h(TextMessage, {
    message: { id: "m", kind: "text", role: "user", createdAt: 1, text: "look", segments },
    ctx: { isStreaming: false, attachmentImagesActive: active, attachmentCwd: cwd } as RendererContext,
  }))));
  await act(async () => {});
}

const pill = (name: string) => host.querySelector<HTMLButtonElement>(`[data-attachment-pill][aria-label="Open ${name}"]`)!;

describe("sent attachment previews", () => {
  it("shows the composer's image preview on a sent image pill", async () => {
    await renderMessage([shot]);
    await act(async () => { pill("shot.png").focus(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
    const preview = document.querySelector("[data-image-hover-preview]");
    expect(preview?.getAttribute("aria-label")).toBe("Image preview for shot.png");
    expect(preview?.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });

  it("shows a saved video's first frame with a play mark, read once per file", async () => {
    await renderMessage([clip("clip.mp4"), clip("clip.mp4")]);
    const posters = host.querySelectorAll("[data-video-poster] img");
    expect(posters).toHaveLength(2);
    expect(posters[0].getAttribute("src")).toBe("data:image/jpeg;base64,POSTER");
    expect(io.openMedia).toHaveBeenCalledTimes(1);
    expect(io.poster).toHaveBeenCalledExactlyOnceWith("zeros-media://file/clip");
    expect(io.release).toHaveBeenCalledTimes(1);
  });

  it("keeps the file icon for a missing video and reads nothing while hidden", async () => {
    await renderMessage([clip("gone.mp4")]);
    expect(pill("gone.mp4").querySelector("[data-video-poster]")).toBeNull();
    expect(io.poster).not.toHaveBeenCalled();

    await renderMessage([clip("hidden.mp4")], false);
    expect(io.read).not.toHaveBeenCalledWith(expect.objectContaining({ path: expect.stringContaining("hidden.mp4") }), expect.anything());
  });
});
