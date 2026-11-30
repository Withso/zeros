// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/renderer/features/agent/markdown";

const attachment = "https://github.com/user-attachments/assets/74d80d17-50ba-44c6-88e1-a77931c9c259";

describe("Review description video", () => {
  it.each([attachment, `[Demo video](${attachment})`])("plays a GitHub attachment inline in a PR description", (markdown) => {
    const doc = new DOMParser().parseFromString(renderMarkdown(markdown, { githubVideos: true }), "text/html");
    const video = doc.querySelector("video");
    expect(video?.getAttribute("src")).toBe(attachment);
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(video?.hasAttribute("autoplay")).toBe(false);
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

  it("keeps a browser fallback for an attachment that requires a GitHub login", () => {
    const doc = new DOMParser().parseFromString(renderMarkdown(attachment, { githubVideos: true }), "text/html");
    const fallback = doc.querySelector("video + a");
    expect(fallback?.getAttribute("href")).toBe(attachment);
    expect(fallback?.getAttribute("target")).toBe("_blank");
    expect(fallback?.hasAttribute("hidden")).toBe(true);
  });
});
