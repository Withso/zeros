// @vitest-environment jsdom

import { act, createElement as h, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageContentSegment } from "@zeros/protocol/agent-messages";
import { TextMessage } from "../renderers/text-message";
import type { RendererContext } from "../renderers/types";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { useComposerEditor, type ComposerEditorApi } from "../composer-editor/use-composer-editor";
import { sentMessageImages, stepPreviewIndex, type ImagePreviewItem } from "../image-preview-gallery";

vi.mock("../markdown", () => ({
  renderMarkdownSegments: (text: string) => [{ type: "html", html: text }],
  createStreamingMarkdownRenderer: () => (text: string) => [{ type: "html", html: text }],
  fileRefPath: () => null,
}));
vi.mock("@/renderer/state/workspace-store", async original => ({ ...await original<object>(), useBrowserPickerSelection: () => null }));
vi.mock("../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const image = (name: string): MessageContentSegment => ({
  type: "attachment", name, mimeType: "image/png", kind: "image", thumbnailUri: `data:image/png;base64,${name}`,
});
const video: MessageContentSegment = {
  type: "attachment", name: "clip.mp4", mimeType: "video/mp4", kind: "file", diskPath: ".context/attachments/v/clip.mp4",
};
const sent = (segments: MessageContentSegment[]) => ({
  id: "m", kind: "text" as const, role: "user" as const, createdAt: 1, text: "look", segments,
});

async function renderMessage(segments: MessageContentSegment[], ctx: Partial<RendererContext>) {
  await act(async () => root.render(h(TooltipProvider, null, h(TextMessage, {
    message: sent(segments),
    ctx: { isStreaming: false, attachmentImagesActive: true, attachmentCwd: null, ...ctx } as RendererContext,
  }))));
}

describe("sent image thumbnails", () => {
  it("add one row of thumbnails beside the unchanged pills, with +N on the last", async () => {
    const names = ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png"];
    await renderMessage([{ type: "text", text: "look " }, ...names.map(image), video], { previewImages: vi.fn() });

    const row = host.querySelector("[data-sent-images]")!;
    expect(row.querySelectorAll("img")).toHaveLength(4);
    expect(row.className).toContain("overflow-hidden");
    expect(row.className).not.toContain("flex-wrap");
    expect(row.lastElementChild?.textContent).toBe("+2");
    expect(row.textContent).not.toContain("clip.mp4");
    // Every image and the video keep their pill, each image with its 16px
    // thumbnail, exactly as before.
    const pills = [...host.querySelectorAll("[data-attachment-pill]")];
    expect(pills.map(pill => pill.textContent)).toEqual([...names, "clip.mp4"]);
    expect(pills.filter(pill => pill.querySelector("img"))).toHaveLength(6);
  });

  it("open the preview on the clicked image with every image of the message", async () => {
    const previewImages = vi.fn();
    await renderMessage(["a.png", "b.png", "c.png"].map(image), { previewImages });
    const thumbs = host.querySelectorAll<HTMLButtonElement>("[data-sent-images] button");
    expect(thumbs).toHaveLength(3);
    await act(async () => thumbs[1].click());
    const [items, index] = previewImages.mock.calls[0] as [ImagePreviewItem[], number];
    expect(items.map(item => item.name)).toEqual(["a.png", "b.png", "c.png"]);
    expect(index).toBe(1);
  });

  it("show no thumbnail for an image that cannot be read, nor while the chat is hidden", async () => {
    const unreadable: MessageContentSegment = {
      type: "attachment", name: "gone.png", mimeType: "image/png", kind: "image", diskPath: ".context/attachments/g/gone.png",
    };
    await renderMessage([unreadable], { previewImages: vi.fn() });
    expect(host.querySelector("[data-sent-images]")).toBeNull();
    expect(host.textContent).toContain("gone.png");

    await renderMessage([image("a.png")], { previewImages: vi.fn(), attachmentImagesActive: false });
    expect(host.querySelector("[data-sent-images]")).toBeNull();
  });

  it("list only images, never design frames or files", () => {
    const frame = { workspaceId: "w", directoryId: "d", pageId: "p", frame: "f", label: "Frame" };
    const items = sentMessageImages([
      { kind: "image", name: "a.png", thumbnailUri: "data:a" },
      { kind: "file", name: "clip.mp4", diskPath: "x" },
      { kind: "image", name: "disk.png", diskPath: ".context/attachments/1/disk.png", attachmentId: "1" },
      { kind: "image", name: "frame.png", thumbnailUri: "data:f", designFrame: frame as never },
    ], "/repo");
    expect(items.map(item => item.name)).toEqual(["a.png", "disk.png"]);
    expect(sentMessageImages([{ kind: "image", name: "disk.png", diskPath: "x" }], null)).toEqual([]);
  });
});

describe("the full-screen preview", () => {
  let api: ComposerEditorApi;
  function Composer() {
    api = useComposerEditor({
      agentId: null, agentName: null, agentSupportsImage: true, modelId: null, cwd: null,
      originUrl: null, availableCommands: [], placeholder: "Message", onSubmit: () => {},
      discoverSkills: false, stageIntoContextGraph: false,
    });
    return h(Fragment, null, api.editorContent, api.imagePreviewOverlay);
  }
  const shown = () => document.querySelector<HTMLImageElement>('[aria-label="Image preview"] img')?.getAttribute("src");
  const key = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

  it("steps between a message's images with ← → and holds at the ends", async () => {
    await act(async () => root.render(h(Composer)));
    const items = ["a", "b", "c"].map(name => ({ name, src: `data:${name}` }));
    await act(async () => api.openPreviewGallery(items, 1));
    expect(shown()).toBe("data:b");
    expect(document.body.textContent).toContain("2 / 3");
    await key("ArrowRight");
    expect(shown()).toBe("data:c");
    await key("ArrowRight");
    expect(shown()).toBe("data:c");
    await key("ArrowLeft");
    await key("ArrowLeft");
    await key("ArrowLeft");
    expect(shown()).toBe("data:a");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click());
    expect(shown()).toBe("data:b");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(shown()).toBeUndefined();
  });

  it("keeps a single image without arrows", async () => {
    await act(async () => root.render(h(Composer)));
    await act(async () => api.openPreview("data:one"));
    expect(shown()).toBe("data:one");
    expect(document.querySelector('[aria-label="Next image"]')).toBeNull();
    const arrow = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    await act(async () => { window.dispatchEvent(arrow); });
    expect(arrow.defaultPrevented).toBe(false);
  });

  it("clamps steps to the gallery", () => {
    expect(stepPreviewIndex(0, -1, 3)).toBe(0);
    expect(stepPreviewIndex(2, 1, 3)).toBe(2);
    expect(stepPreviewIndex(5, 0, 3)).toBe(2);
  });
});
