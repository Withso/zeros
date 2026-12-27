import { chromium } from "@playwright/test";
import { expect, it } from "vitest";

import { PICKER_SCRIPT } from "../../../../../electron/iframe-picker-script";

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
    const capture = (selector: string) => page.evaluate((target) => {
      const child = window.frames[0];
      return new Promise<{ ok: boolean; snapshot?: { html: string } }>((resolve) => {
        function receive(event: MessageEvent) {
          if (event.source !== child || event.data?.type !== "zeros:picker:fork-result" || event.data.requestId !== target) return;
          window.removeEventListener("message", receive);
          resolve(event.data);
        }
        window.addEventListener("message", receive);
        child.postMessage({ type: "zeros:picker:fork-request", selector: target, requestId: target }, "*");
      });
    }, selector);

    const heading = await capture("h2");
    expect(heading.ok).toBe(true);
    expect(heading.snapshot?.html).toContain("Plans");
    expect(heading.snapshot?.html).not.toContain("<svg");

    const result = await capture("body");
    expect(result.ok).toBe(true);
    await page.setContent(result.snapshot?.html ?? "");
    const uses = page.locator("svg use");
    expect(await uses.count()).toBe(2);
    expect(await uses.first().getAttribute("xlink:href")).toBe("#dot");
    expect(await uses.last().getAttribute("href")).toBe("#dot");
  } finally {
    await browser.close();
  }
});
