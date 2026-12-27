import { chromium, type Frame, type Page } from "@playwright/test";
import { expect, it } from "vitest";

import { PICKER_SCRIPT } from "../../../../../electron/iframe-picker-script";
import { designLiveCaptureHtml } from "../../design-workspace/design-live-capture";

function capture(page: Page, selector: string) {
  return page.evaluate((target) => {
    const child = window.frames[0];
    return new Promise<{ ok: boolean; snapshot: { html: string; css: string; extractionMode: string } }>((resolve) => {
      function receive(event: MessageEvent) {
        if (event.source !== child || event.data?.type !== "zeros:picker:fork-result" || event.data.requestId !== target) return;
        window.removeEventListener("message", receive);
        resolve(event.data);
      }
      window.addEventListener("message", receive);
      child.postMessage({ type: "zeros:picker:fork-request", selector: target, requestId: target }, "*");
    });
  }, selector);
}

it("captures a heading and the whole live page with an SVG reference", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent("<iframe></iframe>");
    const frame = page.frames()[1];
    await frame.setContent(`<h2>Plans</h2><svg>
      <defs><circle id="dot" r="4"/></defs>
      <use xlink:href="#dot"/><use href="#dot" x="20"/>
    </svg>`);
    await frame.evaluate(PICKER_SCRIPT);
    const heading = await capture(page, "h2");
    expect(heading.ok).toBe(true);
    expect(heading.snapshot.html).toContain("Plans");
    expect(heading.snapshot.html).not.toContain("<svg");

    const result = await capture(page, "body");
    expect(result.ok).toBe(true);
    await page.setContent(result.snapshot.html);
    const uses = page.locator("svg use");
    expect(await uses.count()).toBe(2);
    expect(await uses.first().getAttribute("xlink:href")).toBe("#dot");
    expect(await uses.last().getAttribute("href")).toBe("#dot");
  } finally {
    await browser.close();
  }
});

function appearance(frame: Frame) {
  return frame.locator("main, main *").evaluateAll(elements => elements.map(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const { display, color, backgroundColor } = getComputedStyle(element);
    const before = getComputedStyle(element, "::before");
    const after = getComputedStyle(element, "::after");
    return {
      tag: element.localName, x, y, width, height, display, color, backgroundColor,
      before: [before.content, before.color, before.backgroundColor, before.width, before.height],
      after: [after.content, after.color],
    };
  }));
}

it.each([
  ["http://localhost:4123/", "precision-local"],
  ["http://localhost:4123/linked", "precision-local"],
  ["https://example.test/", "matched"],
  ["https://example.test/linked", "matched"],
])("preserves the layout and colors of a live page at %s", async (url, mode) => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const linked = url.endsWith("/linked");
    const styles = `
      .row { display: flex; gap: 20px; padding: 10px; background: whitesmoke }
      .list { display: grid; gap: 12px }
      .list > i:first-child { color: purple }
      .tag::before { content: "New "; color: green }
      .tag::after { content: "!"; color: orange }
      .dot::before { content: ""; position: absolute; left: 0; top: 4px; width: 10px; height: 10px; background: royalblue }`;
    await page.route("https://static.test/page.css", route => route.fulfill({ contentType: "text/css", body: styles }));
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
      ${linked ? '<link rel="stylesheet" href="https://static.test/page.css">' : `<style>${styles}</style>`}
      <style>
        body { margin: 0; font: 16px sans-serif }
        .row > div { width: 80px; height: 40px; background: crimson; color: white }
        .dot { position: relative; padding-left: 20px }
      </style>
      <main>
        <div class="row"><div>A</div><div>B</div><div>C</div></div>
        <p class="tag">Tag</p><p class="dot">Dot</p>
        <div class="list"><i>1</i><i>2</i></div>
      </main>` }));
    await page.setContent(`<iframe src="${url}" width="900" height="420"></iframe>`);
    const frame = page.frames()[1];
    const original = await appearance(frame);
    expect(original).toHaveLength(10);
    expect(original[5].before[0]).toBe('"New "');
    expect(original[6].before[3]).toBe("10px");
    await frame.evaluate(PICKER_SCRIPT);
    const result = await capture(page, "main");
    expect(result.ok).toBe(true);
    expect(result.snapshot.extractionMode).toBe(mode);
    const html = designLiveCaptureHtml({ ...result.snapshot, url, name: "Plans" });
    await frame.setContent(`<!doctype html>${html}`);
    expect(await appearance(frame)).toEqual(original);
  } finally {
    await browser.close();
  }
});
