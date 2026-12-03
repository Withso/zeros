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

async function mount(
  opts: { live?: boolean; width?: number } = {},
): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({
    viewport: { width: opts.width ?? 1440, height: 1000 },
    reducedMotion: opts.live ? "no-preference" : "reduce",
    hasTouch: (opts.width ?? 1440) < 700,
  });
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
    expect(await page.evaluate(() => "_dsPlace" in window)).toBe(false);
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    expect(await live()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("runs the opening scene only while the window is on screen", async () => {
    const { page, errors } = await mount({ live: true });
    const rows = () => page.locator("#hpChats .tx:not(.gone) > .tool").count();
    await expect.poll(rows, { timeout: 6000 }).toBeGreaterThanOrEqual(2);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(500);
    const hidden = await rows();
    await page.waitForTimeout(6000);
    expect(await rows()).toBe(hidden);
    await page.locator("#heroWin").scrollIntoViewIfNeeded();
    await expect.poll(rows, { timeout: 8000 }).toBeGreaterThan(hidden);
    expect(errors).toEqual([]);
    await page.close();
  }, 40_000);

  it("stops a turn before its next step can edit files", async () => {
    const { page, errors } = await mount({ live: true });
    await expect.poll(() => page.locator("#hpChats .tx:not(.gone) > .tool", { hasText: "Grep" }).count(), { timeout: 8000 }).toBe(1);
    await page.click("#heroSend");
    await expect.poll(() => page.locator("#hpChats .tx:not(.gone) .turn", { hasText: "Stopped" }).count(), { timeout: 8000 }).toBe(1);
    await page.waitForTimeout(1500);
    expect(await page.locator("#hpChats .tx:not(.gone) .tool", { hasText: "Edit" }).count()).toBe(0);
    expect(await page.locator('#hpTabs [data-v="changes"] small').count()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  }, 30_000);

  it("keeps every control reachable on a phone by panning the cropped window", async () => {
    const { page, errors } = await mount({ width: 390 });
    const fit = page.locator("#heroWin").locator("..");
    expect(await fit.evaluate((el) => getComputedStyle(el).overflowX)).toBe("auto");
    await fit.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await page.locator('#hpTabs [data-v="terminal"]').tap();
    expect(await page.textContent("#hpTabs .wt.on")).toBe("Terminal");
    await page.locator("#hpInput").tap();
    await page.keyboard.type("hi");
    await page.locator("#heroSend").tap();
    await expect.poll(() => page.locator("#hpChats .tx:not(.gone) .msg-u", { hasText: "hi" }).count()).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("offers frame attachments only when the workspace has a frame", async () => {
    const { page, errors } = await mount();
    await page.click('#hpList [data-v="rate"]');
    await page.click('[data-a="attach"]');
    expect(await page.locator('.hp-menu [data-v="aframe"]').isDisabled()).toBe(true);
    await page.click('[data-a="attach"]');
    await page.click('#hpList [data-v="checkout"]');
    await page.click('[data-a="attach"]');
    await page.click('.hp-menu [data-v="aframe"]');
    expect(await page.locator("#hpPills .apill").count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps generated designs in the workspace that made them", async () => {
    const { page, errors } = await mount();
    await page.click('#hpList [data-v="checkout"]');
    await page.fill("#hpInput", "Design a Checkout");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.locator('#hpPanes [data-f^="g"]').count()).toBe(1);
    await page.click('#hpList [data-v="auth"]');
    await page.click('#hpTabs [data-v="files"]');
    await page.click('#hpPanes [data-v="design/checkout.html"]');
    expect(await page.textContent("#hpPanes .code")).toMatch(/class="checkout"/);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("scrolls back through a long conversation without being pulled down", async () => {
    const { page, errors } = await mount();
    await page.click('#hpList [data-v="rate"]');
    for (let i = 0; i < 6; i++) {
      await page.fill("#hpInput", `hello ${i}`);
      await page.keyboard.press("Enter");
      await expect.poll(() => page.locator("#hpChats .tx:not(.gone) .msg-u", { hasText: `hello ${i}` }).count()).toBe(1);
    }
    const tx = page.locator("#hpChats .tx:not(.gone)");
    expect(await tx.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await tx.hover();
    await page.mouse.wheel(0, -2000);
    await expect.poll(() => tx.evaluate((el) => el.scrollTop)).toBe(0);
    await page.fill("#hpInput", "hi again");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    expect(await tx.evaluate((el) => el.scrollTop)).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("takes collapsed panels out of the tab order", async () => {
    const { page, errors } = await mount();
    await page.focus('#hpTabs [data-a="wb"]');
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => document.querySelector<HTMLElement>(".hp .wb")!.inert)).toBe(true);
    expect(await page.evaluate(() => document.activeElement?.closest(".ch-h") !== null)).toBe(true);
    await page.click('.hp-chrome [data-a="sb"]');
    expect(await page.evaluate(() => document.querySelector<HTMLElement>(".hp .sb")!.inert)).toBe(true);
    await page.click('.ch-h [data-a="wb"]');
    await page.click('.hp-chrome [data-a="sb"]');
    expect(await page.evaluate(() => [".wb", ".sb"].map((c) => document.querySelector<HTMLElement>(`.hp ${c}`)!.inert))).toEqual([false, false]);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("does not send while an input method is composing", async () => {
    const { page, errors } = await mount();
    await page.click('#hpList [data-v="rate"]');
    await page.fill("#hpInput", "こんにちは");
    await page.evaluate(() => document.getElementById("hpInput")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })));
    expect(await page.inputValue("#hpInput")).toBe("こんにちは");
    expect(await page.locator("#hpChats .tx:not(.gone) .msg-u", { hasText: "こんにちは" }).count()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("holds a locked frame in place", async () => {
    const { page, errors } = await mount();
    await page.click('#hpTabs [data-v="design"]');
    const frame = page.locator('#hpPanes [data-f="button"]');
    const box = (await frame.boundingBox())!;
    await page.mouse.click(box.x + 8, box.y + 8);
    await page.click('.dtb [data-v="lock"]');
    expect(await page.locator(".dz .hd").count()).toBe(0);
    await page.mouse.move(box.x + 8, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 80, { steps: 6 });
    await page.mouse.up();
    expect((await frame.boundingBox())!.x).toBeCloseTo(box.x, 0);
    await page.keyboard.press("Backspace");
    expect(await frame.count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("gives cloud workspaces only the tools cloud supports", async () => {
    const { page, errors } = await mount();
    await page.click('#hpList [data-v="rate"]');
    expect(await page.locator("#hpTabs [data-a=tab]").allTextContents()).toEqual(["Files", "Changes 2", "Agents", "Terminal"]);
    await page.fill("#hpInput", "Check it in the browser");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.locator("#hpChats .tx:not(.gone) .say", { hasText: "need a Local workspace" }).count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps the no-script page inside a narrow viewport", async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 1000 }, javaScriptEnabled: false });
    const vite = readFileSync(new URL("../../../vite.config.ts", import.meta.url), "utf8");
    const noscript = vite.match(/<noscript><style>(.*?)<\/style><\/noscript>/)![1];
    await page.setContent(`<style>${css}${noscript}</style><div class="zh">${HOME_HTML}</div>`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(900);
    await page.close();
  });
});
