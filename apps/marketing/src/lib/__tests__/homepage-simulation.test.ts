import { readFileSync } from "node:fs";
import { chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOME_HTML } from "../../home/markup";

const css = readFileSync(new URL("../../home/home.css", import.meta.url), "utf8");
const runtime = readFileSync(new URL("../../home/runtime.js", import.meta.url), "utf8").replace(
  "export function startHome",
  "function startHome",
);

// Counts the intervals and pending timeouts the page holds, so teardown can be checked.
const TRACK_TIMERS = `(() => {
  const live = new Set(), w = window, si = w.setInterval, ci = w.clearInterval, st = w.setTimeout, ct = w.clearTimeout;
  w.setInterval = (fn, ms) => { const id = si(fn, ms); live.add("i" + id); return id; };
  w.clearInterval = (id) => { live.delete("i" + id); ci(id); };
  w.setTimeout = (fn, ms) => { const id = st(() => { live.delete("t" + id); fn(); }, ms); live.add("t" + id); return id; };
  w.clearTimeout = (id) => { live.delete("t" + id); ct(id); };
  w.__live = () => live.size;
})();`;

let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
});

async function mount(): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.setContent(`<style>${css}</style><div class="zh" id="host"></div>`);
  await page.addScriptTag({ content: TRACK_TIMERS });
  await page.addScriptTag({ content: `${runtime}\nwindow.__stop = (() => { const host = document.getElementById("host"); host.innerHTML = ${JSON.stringify(HOME_HTML)}; return startHome(host); })();` });
  await page.locator("#heroWin").scrollIntoViewIfNeeded();
  return { page, errors };
}

describe("homepage hero simulation", () => {
  it("sends what the visitor types and the agent answers it", async () => {
    const { page, errors } = await mount();
    await page.click('#hpList [data-v="rate"]');
    await page.click("#hpInput");
    await page.keyboard.type("Hello there");
    expect(await page.locator("#hpChats .tx:not(.gone) .msg-u", { hasText: "Hello there" }).count()).toBe(0);
    await page.keyboard.press("Enter");
    await expect.poll(() => page.locator("#hpChats .tx:not(.gone) .msg-u", { hasText: "Hello there" }).count()).toBe(1);
    await expect.poll(() => page.locator("#hpChats .tx:not(.gone) .say", { hasText: "Tell me what to build" }).count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("switches to another model, collapses the panel into the summary island and back", async () => {
    const { page, errors } = await mount();
    const before = await page.textContent("#hpModelBtn");
    await page.click("#hpModelBtn");
    expect(await page.textContent("#hpModelBtn")).not.toBe(before);
    await expect.poll(() => page.locator("#hpIsl.gone").count()).toBe(1);
    await page.click('#hpTabs [data-a="wb"]');
    await expect.poll(() => page.locator("#hpIsl:not(.gone)").count()).toBe(1);
    await page.click('#hpIsl [data-v="sim"]');
    expect(await page.textContent("#hpTabs .wt.on")).toBe("Simulator");
    expect(await page.locator("#hpIsl.gone").count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("merges a ready pull request and creates a workspace from the Create page", async () => {
    const { page, errors } = await mount();
    await page.click('#hpList [data-v="rate"]');
    await page.click('#hpHead [data-a="merge"]');
    await expect.poll(() => page.textContent("#hpHead .prb")).toMatch(/Merged/);
    await page.click('[data-a="create"]');
    await page.fill("#hpNew", "Add a health check route");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.textContent("#hpHead .ch-t")).toBe("Add a health check route");
    expect(await page.locator('#hpList [data-a="ws"]').count()).toBe(5);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("edits a frame's gap from the canvas toolbar", async () => {
    const { page, errors } = await mount();
    await page.click('#hpTabs [data-v="design"]');
    const frame = page.locator('#hpPanes [data-f="button"]');
    const box = (await frame.boundingBox())!;
    await page.mouse.click(box.x + 8, box.y + 8);
    await expect.poll(() => page.locator(".dtb").count()).toBe(1);
    const gap = () => frame.locator(".bt-row").evaluate((el) => getComputedStyle(el).columnGap);
    const start = await gap();
    await page.click('.dtb [data-v="g"]');
    expect(await gap()).not.toBe(start);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("stops every timer and listener when it is torn down", async () => {
    const { page, errors } = await mount();
    const live = () => page.evaluate(() => (window as unknown as { __live: () => number }).__live());
    expect(await live()).toBeGreaterThan(0);
    await page.evaluate(() => (window as unknown as { __stop: () => void }).__stop());
    expect(await live()).toBe(0);
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    expect(await live()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });
});
