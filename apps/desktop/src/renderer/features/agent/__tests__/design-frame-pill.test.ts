// @vitest-environment jsdom
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DesignWorkspaceSnapshotWire } from "../../../platform/git";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { TextMessage } from "../renderers/text-message";
import type { RendererContext } from "../renderers/types";
import { inactiveFrameDirectory, resolveFrameJump } from "../design-frame-jump";

const first = {
  workspaceId: "orbit",
  directoryId: "design",
  pageId: "start",
  frame: "a.html",
  frameId: "alpha",
  label: "Welcome",
  pageTitle: "Start here",
};
const second = { ...first, frame: "b.html", frameId: "beta", label: "Details" };
const page = {
  id: "start",
  title: "Start here",
  folder: "",
  frameFiles: ["renamed.html", "b.html"],
};
const catalog = {
  directoryId: "design",
  pages: [page],
  frames: [
    { file: "renamed.html", frameId: "alpha" },
    { file: "b.html", frameId: "beta" },
  ],
} as DesignWorkspaceSnapshotWire;

describe("frame pill destinations", () => {
  it("selects the stable identity on its page and centers its frame", () => {
    expect(
      resolveFrameJump([{ ...first, nodeId: "heading" }], catalog),
    ).toMatchObject({
      pageId: "start",
      targets: [{ frame: "renamed.html", nodeId: "heading" }],
      camera: "center",
    });
  });
  it("fits every surviving target and ignores removed or replaced frames", () => {
    const removed = { ...first, frame: "b.html", frameId: "removed" };
    expect(resolveFrameJump([first, removed, second], catalog)).toMatchObject({
      targets: [{ frame: "renamed.html" }, { frame: "b.html" }],
      camera: "fit",
    });
    for (const item of [
      removed,
      { ...first, pageId: "gone" },
      { ...first, directoryId: "gone" },
    ]) {
      expect(resolveFrameJump([item], catalog)).toBeNull();
    }
  });
});

describe("sent frame pills", () => {
  const file = {
    type: "attachment" as const,
    kind: "text" as const,
    name: "design-a.html.md",
    mimeType: "text/plain",
  };
  function bubble(
    items: (typeof file & { designFrame?: typeof first })[],
    cwd = "/orbit",
  ) {
    return renderToStaticMarkup(
      h(TooltipProvider, {
        children: h(TextMessage, {
          message: {
            kind: "text",
            id: "m",
            createdAt: 1,
            role: "user",
            text: "edit",
            segments: [{ type: "text", text: "edit" }, ...items],
          },
          ctx: { attachmentCwd: cwd, isStreaming: false } as RendererContext,
        }),
      }),
    );
  }
  it("groups Design context while preserving legacy file chips", () => {
    expect(bubble([{ ...file, designFrame: first }])).toContain(">Welcome<");
    const multi = bubble(
      [first, second, first].map((designFrame) => ({ ...file, designFrame })),
    );
    expect(multi).toContain(">3 selected<");
    expect(multi).not.toContain("design-a.html.md");
    expect(bubble([file])).toContain("design-a.html.md");
    expect(
      bubble([{ ...file, designFrame: { ...first, label: "" } }]),
    ).toContain("design-a.html.md");
  });
  it("renders a noninteractive frame pill in cloud", () => {
    const html = bubble(
      [{ ...file, designFrame: first }],
      "cloud://org/workspace/repo",
    );
    expect(html).toContain(">Welcome<");
    expect(html).not.toMatch(/<button[^>]*data-design-frame-jump/);
  });
});

describe("frame pills from another Design directory", () => {
  it("treats a registered directory as inactive, not missing", () => {
    const listing = { directoryIds: { "Product - Design": "design", "Brand - Design": "brand" } };
    expect(resolveFrameJump([first], { ...catalog, directoryId: "brand" })).toBeNull();
    expect(inactiveFrameDirectory([first], { directoryId: "brand" }, listing))
      .toEqual({ directory: "Product - Design", directoryId: "design" });
    // Already active, or no longer registered: nothing to switch to.
    expect(inactiveFrameDirectory([first], { directoryId: "design" }, listing)).toBeNull();
    expect(inactiveFrameDirectory([first], { directoryId: "brand" }, { directoryIds: { "Brand - Design": "brand" } })).toBeNull();
  });
});
