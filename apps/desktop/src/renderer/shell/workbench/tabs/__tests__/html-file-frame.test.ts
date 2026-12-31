// @vitest-environment jsdom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { htmlFrameKind } from "../../../../../../shared/html-frame-name";
import { HTML_PREVIEW_CSP } from "../html-preview-document";

async function draw(holdsPolicy: boolean) {
  vi.resetModules();
  if (holdsPolicy) Object.defineProperty(HTMLIFrameElement.prototype, "csp", { configurable: true, value: "" });
  const { HtmlFileFrame } = await import("../html-file-frame");
  const host = document.body.appendChild(document.createElement("div"));
  flushSync(() => createRoot(host).render([1, 2].map(key => createElement(HtmlFileFrame, { key, title: "Preview of a.html", html: "<p>a</p>" }))));
  return [...host.querySelectorAll("iframe")];
}

afterEach(() => { delete (HTMLIFrameElement.prototype as { csp?: string }).csp; });

describe("the frame of an HTML file", () => {
  it("lets scripts in only under a policy of the frame's own that allows none", async () => {
    const [frame, other] = await draw(true);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("csp")).toBe(HTML_PREVIEW_CSP);
    for (const rule of ["script-src 'none'", "frame-src 'none'", "child-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'"])
      expect(HTML_PREVIEW_CSP).toContain(rule);
    expect(frame.srcdoc).toBe("<p>a</p>");
    expect(htmlFrameKind(frame.name)).toBe("file");
    expect(other.name).not.toBe(frame.name);
  });

  it("keeps the sandbox shut where a frame can't have such a policy", async () => {
    const [frame] = await draw(false);
    expect(frame.getAttribute("sandbox")).toBe("");
  });
});
