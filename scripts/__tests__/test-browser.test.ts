import { chromium } from "@playwright/test";
import { expect, it } from "vitest";

// Chromium up to 152 loses the answer to `page.evaluate` when it collects garbage right as a step ends. Playwright then says
// "Execution context was destroyed, most likely because of a navigation", in whatever test that hits.
it("gets the answer of a step although the browser collects garbage as it ends", async () => {
  const browser = await chromium.launch({ args: ["--js-flags=--expose-gc"] });
  try {
    const page = await browser.newPage();
    for (let step = 0; step < 5; step++) expect(await page.evaluate(step => {
      const work = new Promise(done => setTimeout(() => done(step), 0));
      queueMicrotask(() => void work.then(() => (globalThis as unknown as { gc(): void }).gc()));
      return work;
    }, step)).toBe(step);
  } finally { await browser.close(); }
}, 30_000);
