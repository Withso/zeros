// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import { buildHtmlPreviewDocument, HTML_PREVIEW_CSP, resolveHtmlAssetPath } from "../html-preview-document";

const PIXEL = "data:image/png;base64,AAAA";

describe("HTML file preview document", () => {
  it("resolves only plain relative references inside the workspace", () => {
    expect(resolveHtmlAssetPath("site/pages/index.html", "../css/app.css?v=2#x")).toBe("site/css/app.css");
    expect(resolveHtmlAssetPath("index.html", "images/logo%20big.png")).toBe("images/logo big.png");
    expect(resolveHtmlAssetPath("index.html", "../outside.css")).toBeNull();
    for (const reference of ["https://cdn.example/app.css", "//cdn.example/a.css", "/abs.css", "data:text/css,x", "javascript:alert(1)", "#top", ""])
      expect(resolveHtmlAssetPath("site/index.html", reference)).toBeNull();
  });

  it("removes scripts, handlers, frames and navigation and pins a no-network policy", async () => {
    const out = await buildHtmlPreviewDocument(
      `<html><head><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">
        <script>alert(1)</script></head>
        <body onload="alert(2)"><h1 onclick="alert(3)">Offline</h1>
        <a href="https://example.com">out</a><a href="#top">top</a><a href="javascript:alert(4)">js</a>
        <iframe src="https://example.com"></iframe><object data="x"></object><embed src="x">
        <form action="https://evil.example"><button formaction="https://evil.example">Go</button></form>
        <img src="https://tracker.example/p.gif" srcset="https://tracker.example/2x.gif 2x">
        <svg><a xlink:href="https://evil.example"><text>t</text></a><script>alert(5)</script></svg></body></html>`,
      "public/offline.html",
      async () => null,
    );
    expect(out.startsWith("<!doctype html>")).toBe(true);
    expect(out).toContain(`content="${HTML_PREVIEW_CSP}"`);
    expect(HTML_PREVIEW_CSP).toContain("script-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("img-src data:;");
    expect(out).toContain("<h1>Offline</h1>");
    expect(out).toContain('<a href="about:srcdoc#top">top</a>');
    for (const banned of ["<script", "alert(", "onload", "onclick", "https://", "javascript:", "<iframe", "<object", "<embed", "<base", "refresh", "srcset", "formaction", "action="])
      expect(out).not.toContain(banned);
  });

  it("keeps links within the page in the page, and a drawing's own references as they are", async () => {
    // A bare "#there" is resolved against the app's address and would load Zeros itself into the frame.
    const out = await buildHtmlPreviewDocument(
      `<a href=" #there">down</a><map><area href="#map"></map><a>none</a><a href="other.html#x">other</a>
       <svg><defs><linearGradient id="g"></linearGradient><linearGradient id="h" href="#g"></linearGradient></defs>
       <a href="#in"><text>t</text></a><a xlink:href="#old"><text>t</text></a></svg>`,
      "index.html", async () => null);
    expect(out).toContain('<a href="about:srcdoc#there">down</a>');
    expect(out).toContain('<area href="about:srcdoc#map">');
    expect(out).toContain('<a href="about:srcdoc#in">');
    expect(out).toContain('xlink:href="about:srcdoc#old"');
    expect(out).toContain('<linearGradient id="h" href="#g">');
    expect(out).toContain("<a>none</a><a>other</a>");
  });

  it("keeps the pictures in a drawing, and none from elsewhere", async () => {
    const out = await buildHtmlPreviewDocument(
      `<svg><image href="${PIXEL}"/><image xlink:href="${PIXEL}"/><image href="https://x.example/a.png"/><image xlink:href="https://x.example/b.png"/>
       <a href="${PIXEL}"><text>t</text></a></svg>`, "index.html", async () => null);
    expect(out).toContain(`<image href="${PIXEL}">`);
    expect(out).toContain(`<image xlink:href="${PIXEL}">`);
    expect(out).toContain("<a><text>t</text></a>");
    expect(out).not.toContain("https://");
  });

  it("inlines relative stylesheets and embeds relative images through the reader", async () => {
    const loadAsset = vi.fn(async (path: string) =>
      path === "public/css/site.css"
        ? { kind: "css" as const, text: "body{background:url('../img/bg.png') no-repeat}@import url(https://x/y.css);h1{font-family:x}</style><script>alert(1)</script>" }
        : path.startsWith("public/img/") ? { kind: "image" as const, dataUrl: PIXEL } : null,
    );
    const out = await buildHtmlPreviewDocument(
      `<link rel="stylesheet" href="css/site.css"><link rel="stylesheet" href="https://cdn.example/x.css">
       <style>.hero{background-image:url("img/hero.png")} .far{background:url(https://x.example/a.png)}</style>
       <div style="background:url(img/hero.png)">x</div><img src="img/logo.png" alt="A"><img src="missing.png">`,
      "public/offline.html",
      loadAsset,
    );
    expect(loadAsset).toHaveBeenCalledWith("public/css/site.css");
    expect(loadAsset).toHaveBeenCalledWith("public/img/bg.png");
    expect(loadAsset).toHaveBeenCalledWith("public/img/logo.png");
    // The same image is read once however many times it's referenced.
    expect(loadAsset.mock.calls.filter(([path]) => path === "public/img/hero.png")).toHaveLength(1);
    expect(out).toContain(`url(&quot;${PIXEL}&quot;)`.replace(/&quot;/g, '"'));
    expect(out).toContain(`<img src="${PIXEL}" alt="A">`);
    expect(out).toContain("<img>");
    expect(out).not.toContain("<link");
    expect(out).not.toContain("@import");
    expect(out).not.toContain("https://");
    expect(out).not.toContain("<script");
    expect(out).toContain("h1{font-family:x}");
    expect(out).toContain("no-repeat");
  });
});
