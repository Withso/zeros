import { describe, expect, it } from "vitest";
import { designCanvasLiveUrlProblem } from "@zeros/protocol/design-canvas-items";

import { designLiveCaptureCss, designLiveCaptureHtml, designLiveCaptureSource } from "../design-live-capture";

describe("designLiveCaptureHtml", () => {
  it("keeps markup and styles and marks the root as captured", () => {
    const html = designLiveCaptureHtml({
      html: '<section class="card"><h2>Plans</h2><a href="#pricing">Pricing</a></section>',
      css: ".card { padding: 16px; display: grid; }",
      url: "http://localhost:5173/settings?tab=1",
      name: "Card",
    });
    expect(html.startsWith('<div data-zd-captured="localhost:5173/settings" data-name="Card"><style>')).toBe(true);
    expect(html).toContain("padding: 16px");
    expect(html).toContain('<a href="#pricing">Pricing</a>');
  });

  it("drops anything that runs, embeds or reaches outside the frame", () => {
    const html = designLiveCaptureHtml({
      html: [
        '<div onclick="steal()" data-oid="x1" data-zd-own-style="a" style="color: red; background: url(https://evil.test/a.png)">',
        "<script>steal()</script><iframe src=\"https://evil.test\"></iframe><link rel=\"stylesheet\" href=\"https://evil.test/a.css\">",
        '<img src="http://localhost:5173/logo.png" srcset="a.png 2x" alt="Logo">',
        '<img src="data:image/png;base64,AAAA" alt="Inline">',
        '<a href="https://evil.test">Out</a><form action="https://evil.test"><button formaction="https://evil.test">Go</button></form>',
        "</div>",
      ].join(""),
      css: '@import url("https://evil.test/x.css"); @font-face { font-family: X; src: url(https://evil.test/x.woff2); } .a { color: blue; background-image: url(/bg.png); }',
      url: "http://localhost:3000/",
      name: "Page",
    });
    for (const banned of ["script", "iframe", "<link", "onclick", "evil.test", "data-oid", "data-zd-own-style", "srcset", "localhost:5173", "@import", "@font-face", "/bg.png"])
      expect(html).not.toContain(banned);
    expect(html).toContain('style="color: red"');
    expect(html).toContain('<img alt="Inline">');
    expect(html).toContain('<img alt="Logo">');
    expect(html).toContain("color: blue");
  });

  it("refuses a capture with nothing left, or one too large for a frame", () => {
    expect(() => designLiveCaptureHtml({ html: "<script>x</script>", css: "", url: "http://localhost/", name: "x" })).toThrow(/Nothing/);
    expect(() => designLiveCaptureHtml({ html: `<p>${"x".repeat(400_001)}</p>`, css: "", url: "http://localhost/", name: "x" })).toThrow(/too large/);
  });

  it("drops escaped functions, inline images and SVG animation", () => {
    const html = designLiveCaptureHtml({
      html: '<svg><image><set attributeName="href" to="https://evil.test/x.png"/><animate attributeName="opacity"/></image></svg><p style="background: \\75 rl(https://evil.test/a.png); color: green">Hi</p>',
      css: '.a { background: \\75 rl(https://evil.test/a.png); } .b { background: url("data:image/svg+xml,<svg/>"); color: teal; }',
      url: "http://localhost:3000/",
      name: "Page",
    });
    for (const banned of ["evil.test", "<set", "<animate", "data:image", "\\75"]) expect(html).not.toContain(banned);
    expect(html).toContain("color: green");
    expect(html).toContain("color: teal");
  });

  it("cannot close its own style element", () => {
    expect(designLiveCaptureCss('.a::after { content: "</style><script>x</script>"; }')).not.toContain("</style");
  });
});

describe("live page addresses", () => {
  it("allow only pages on this computer", () => {
    expect(designCanvasLiveUrlProblem("http://localhost:5173/")).toBeNull();
    expect(designCanvasLiveUrlProblem("https://app.localhost/")).toBeNull();
    expect(designCanvasLiveUrlProblem("http://127.0.0.1:8080/x")).toBeNull();
    expect(designCanvasLiveUrlProblem("http://[::1]:3000/")).toBeNull();
    expect(designCanvasLiveUrlProblem("https://example.com/")).toMatch(/this computer/);
    expect(designCanvasLiveUrlProblem("http://localhost.evil.test/")).toMatch(/this computer/);
    expect(designCanvasLiveUrlProblem("http://user:pw@localhost/")).toMatch(/password/);
    expect(designCanvasLiveUrlProblem("file:///etc/passwd")).toMatch(/http/);
    expect(designCanvasLiveUrlProblem("javascript:alert(1)")).toMatch(/http/);
  });

  it("names the capture by host and path", () => {
    expect(designLiveCaptureSource("http://localhost:5173/")).toBe("localhost:5173");
    expect(designLiveCaptureSource("not a url")).toBe("live page");
  });
});
