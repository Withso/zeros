// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/renderer/features/agent/markdown";
import { ReviewDescriptionMarkdown } from "../review-description-markdown";

const attachment = "https://github.com/user-attachments/assets/74d80d17-50ba-44c6-88e1-a77931c9c259";

describe("Review description video", () => {
  it("plays a bare GitHub attachment URL in its own paragraph", () => {
    const doc = new DOMParser().parseFromString(renderMarkdown(attachment, { githubVideos: true }), "text/html");
    const video = doc.querySelector("video");
    expect(video?.getAttribute("src")).toBe(attachment);
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(video?.hasAttribute("autoplay")).toBe(false);
  });

  it.each([
    `[Demo video](${attachment})`,
    `[${attachment}](${attachment})`,
    `Play ${attachment} to see the flow.`,
    `[![Preview](https://example.test/preview.png)](${attachment})`,
  ])("leaves attachment links alone when they are not standalone bare URLs", (markdown) => {
    const doc = new DOMParser().parseFromString(renderMarkdown(markdown, { githubVideos: true }), "text/html");
    expect(doc.querySelector("video")).toBeNull();
    expect(doc.querySelector("a")?.getAttribute("href")).toBe(attachment);
  });

  it("preserves normal links and rejects author-controlled players", () => {
    const html = renderMarkdown(`[Other](https://example.test/demo.mp4)

<video src="${attachment}" autoplay></video>

https://github.com.example.test/user-attachments/assets/74d80d17-50ba-44c6-88e1-a77931c9c259`, { githubVideos: true });
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelectorAll("a")).toHaveLength(2);
    expect(doc.querySelector("video")).toBeNull();
    expect(renderMarkdown(attachment)).not.toContain("<video");
  });

  it("reveals the original browser link when the inline player fails", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(ReviewDescriptionMarkdown, {
        body: attachment, baseRepositoryPrivate: false,
      })));
      const video = host.querySelector("video")!;
      const fallback = host.querySelector<HTMLAnchorElement>("video + a");
      expect(fallback?.getAttribute("href")).toBe(attachment);
      expect(fallback?.getAttribute("target")).toBe("_blank");
      expect(fallback?.hidden).toBe(true);
      act(() => video.dispatchEvent(new Event("error")));
      expect(fallback?.hidden).toBe(false);
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([true, undefined])("links to attachments when repository privacy is %s", (baseRepositoryPrivate) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(ReviewDescriptionMarkdown, {
        body: attachment, baseRepositoryPrivate,
      })));
      expect(host.querySelector("video")).toBeNull();
      expect(host.querySelector("a")?.getAttribute("href")).toBe(attachment);
    } finally {
      act(() => root.unmount());
    }
  });
});
