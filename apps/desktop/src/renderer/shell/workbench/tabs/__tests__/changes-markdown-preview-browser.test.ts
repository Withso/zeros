import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

let browser: Browser;
let server: ViteDevServer;
let listener: Server;
let origin: string;

beforeAll(async () => {
  listener = createHttpServer();
  server = await createServer({
    mode: "ui-smoke",
    logLevel: "error",
    cacheDir: path.resolve("node_modules/.vite-changes-markdown-preview-test"),
    define: { "import.meta.env.VITE_CONTROL_PLANE_URL": JSON.stringify("https://api.example.test") },
    server: { middlewareMode: true, watch: null, hmr: { server: listener } },
  });
  listener.on("request", server.middlewares);
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => { listener.off("error", reject); resolve(); });
  });
  origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  browser = await chromium.launch();
  // The first load compiles the whole page, which can take more than half a minute on a busy runner.
  const page = await browser.newPage();
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-markdown-preview.html`, { timeout: 150_000 });
  await page.close();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (listener?.listening) await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
});

/** The rendered pages and each card header's top, in stream order. */
function cards(page: Page) {
  return page.evaluate(() => {
    const previews = Array.from(document.querySelectorAll<HTMLElement>("[data-testid='changes-markdown-preview']"));
    const headers = Array.from(document.querySelectorAll<HTMLElement>("[data-testid='changes-diff-header']"));
    return {
      previews: previews.map(preview => ({
        heading: preview.querySelector("h1")?.textContent ?? null,
        bottom: preview.getBoundingClientRect().bottom,
      })),
      headers: headers.map(header => ({ path: header.dataset.filePath, top: header.getBoundingClientRect().top })),
    };
  });
}

it.each(["local", "cloud"])("renders new Markdown in Changes and switches a card between Preview and Diff (%s)", async placement => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.stack ?? error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.route("https://**", route => route.abort());
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-markdown-preview.html${placement === "cloud" ? "?cloud" : ""}`);
  const preview = page.locator("[data-testid='changes-markdown-preview']");
  await expect.poll(() => preview.count(), { timeout: 30_000 }).toBe(1);

  // A new file opens rendered; a modified one opens on its diff.
  let state = await cards(page);
  expect(state.previews).toMatchObject([{ heading: "Payments" }]);
  const readme = () => state.headers.find(header => header.path === "README.md")!;
  expect(state.previews[0].bottom).toBeLessThanOrEqual(readme().top);
  expect(await page.getByRole("button", { name: "Show diff of docs/guides/payments.md" }).count()).toBe(1);

  await page.getByRole("button", { name: "Show preview of README.md" }).click();
  await expect.poll(() => preview.count(), { timeout: 10_000 }).toBe(2);
  state = await cards(page);
  expect(state.previews.map(entry => entry.heading)).toEqual(["Payments", "Readme"]);

  await page.getByRole("button", { name: "Show diff of docs/guides/payments.md" }).click();
  await expect.poll(() => preview.count(), { timeout: 10_000 }).toBe(1);
  state = await cards(page);
  expect(state.previews.map(entry => entry.heading)).toEqual(["Readme"]);
  // The page sits under its own header, clear of the next card's.
  expect(state.previews[0].bottom).toBeGreaterThan(readme().top);
  expect(errors).toEqual([]);
  await page.close();
}, 90_000);

it.each(["local", "cloud"])("shows a new SVG as its picture and a modified one as its diff, each with the other a click away (%s)", async placement => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 2200 } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.stack ?? error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.route("https://**", route => route.abort());
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-markdown-preview.html${placement === "cloud" ? "?cloud" : ""}`);
  const cardsShown = page.locator("[data-testid='changes-image-diff']");
  await expect.poll(() => cardsShown.count(), { timeout: 30_000 }).toBe(2);
  const picture = (label: string) => page.getByRole("img", { name: label, exact: true })
    .evaluate((image: HTMLImageElement) => image.decode().then(() => [image.naturalWidth, image.naturalHeight]));
  expect(await picture("Added: badge.svg")).toEqual([120, 80]);
  // A picture that can't be drawn says so; its source is in the diff.
  await expect.poll(() => cardsShown.nth(1).textContent(), { timeout: 10_000 }).toContain("This image couldn't be shown.");
  expect(await page.getByText("Binary file changed").count()).toBe(0);

  await page.getByRole("button", { name: "Show diff of assets/badge.svg" }).click();
  await expect.poll(() => page.getByText("seagreen").count(), { timeout: 10_000 }).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Show preview of assets/badge.svg" }).click();
  expect(await picture("Added: badge.svg")).toEqual([120, 80]);

  await page.getByRole("button", { name: "Show preview of assets/mark.svg" }).click();
  await expect.poll(() => cardsShown.count(), { timeout: 10_000 }).toBe(3);
  expect(await picture("After: mark.svg")).toEqual([120, 80]);
  expect(errors).toEqual([]);
  await page.close();
}, 90_000);

it.each(["local", "cloud"])("keeps a shown picture, and the cards below it, while a refresh reads the file again (%s)", async placement => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 2200 } });
  await page.route("https://**", route => route.abort());
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-markdown-preview.html${placement === "cloud" ? "?cloud" : ""}`);
  const source = () => page.locator("[data-testid='changes-image-diff'] img").first()
    .evaluate((image: HTMLImageElement) => atob(image.src.split(",")[1]));
  const fixture = (call: string) => page.evaluate(`window.changesFixture.${call}`);
  const settled = async () => {
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    return (await cards(page)).headers;
  };
  await expect.poll(() => page.getByText("This image couldn't be shown.").count(), { timeout: 30_000 }).toBe(1);
  const before = await settled();
  // Every frame until the last step: a card that moves or a picture that goes, even once, is kept.
  await page.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { seenFrames: seen });
    const look = () => {
      seen.add(JSON.stringify([
        atob(document.querySelector<HTMLImageElement>("[data-testid='changes-image-diff'] img")?.src.split(",")[1] ?? "").match(/fill="(\w+)"/)?.[1] ?? null,
        Array.from(document.querySelectorAll("[data-testid='changes-diff-header']"), header => header.getBoundingClientRect().top),
      ]));
      requestAnimationFrame(look);
    };
    look();
  });
  const seenFrames = () => page.evaluate(() => [...(window as unknown as { seenFrames: Set<string> }).seenFrames]);

  // Unchanged: nothing moves while the read is open, or after it.
  await fixture("refresh()");
  await expect.poll(() => fixture("waiting()"), { timeout: 10_000 }).toBeGreaterThan(0);
  expect(await settled()).toEqual(before);
  expect(await source()).toContain("seagreen");
  await fixture("release()");
  await expect.poll(() => fixture("waiting()")).toBe(0);
  expect(await settled()).toEqual(before);

  // A read that fails says nothing about the file, so its picture stays.
  await fixture("refresh({ failing: true })");
  await expect.poll(() => fixture("waiting()"), { timeout: 10_000 }).toBeGreaterThan(0);
  await fixture("release()");
  await expect.poll(() => page.getByRole("button", { name: "Retry assets/badge.svg" }).count(), { timeout: 10_000 }).toBe(1);
  expect(await source()).toContain("seagreen");
  await settled();

  // A changed file shows its last picture until the new one is there.
  await fixture("refresh({ fill: 'orchid' })");
  await expect.poll(() => fixture("waiting()"), { timeout: 10_000 }).toBeGreaterThan(0);
  expect(await settled()).toEqual(before);
  await fixture("release()");
  await expect.poll(source, { timeout: 10_000 }).toContain("orchid");
  expect(await settled()).toEqual(before);
  const tops = before.map(header => header.top);
  expect(await seenFrames()).toEqual([JSON.stringify(["seagreen", tops]), JSON.stringify(["orchid", tops])]);

  // One that changed and can't be read must not show the old picture as new.
  await fixture("refresh({ fill: 'tomato', failing: true })");
  await expect.poll(() => fixture("waiting()"), { timeout: 10_000 }).toBeGreaterThan(0);
  await fixture("release()");
  const badge = page.getByRole("img", { name: "Added: badge.svg", exact: true });
  await expect.poll(() => badge.count(), { timeout: 10_000 }).toBe(0);
  await fixture("answer()");
  await page.getByRole("button", { name: "Retry assets/badge.svg" }).click();
  await expect.poll(() => badge.count(), { timeout: 10_000 }).toBe(1);
  expect(await source()).toContain("tomato");
  expect(await page.getByRole("button", { name: "Show diff of assets/badge.svg" }).count()).toBe(1);
  await page.close();
}, 90_000);

it.each(["local", "cloud"])("offers Retry for a picture whose source can't be read although its diff can (%s)", async placement => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 2200 } });
  await page.route("https://**", route => route.abort());
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-markdown-preview.html${placement === "cloud" ? "?cloud" : ""}`);
  await expect.poll(() => page.getByText("goldenrod").count(), { timeout: 30_000 }).toBeGreaterThan(0);
  const retry = page.getByRole("button", { name: "Retry assets/logo.svg" });
  expect(await retry.count()).toBe(0);
  await page.evaluate("window.changesFixture.refresh({ failing: true }); window.changesFixture.release()");
  await page.getByRole("button", { name: "Show preview of assets/logo.svg" }).click();
  await expect.poll(() => retry.count(), { timeout: 10_000 }).toBe(1);
  await expect.poll(() => page.getByText("goldenrod").count(), { timeout: 10_000 }).toBeGreaterThan(0);
  await page.evaluate("window.changesFixture.answer()");
  await retry.click();
  await expect.poll(() => page.getByRole("img", { name: "After: logo.svg", exact: true }).count(), { timeout: 10_000 }).toBe(1);
  expect(await retry.count()).toBe(0);
  await page.close();
}, 90_000);

it.each(["local", "cloud"])("keeps every card when several are folded right after a refresh (%s)", async placement => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 2200 } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://**", route => route.abort());
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-markdown-preview.html${placement === "cloud" ? "?cloud" : ""}`);
  await expect.poll(() => page.getByText("This image couldn't be shown.").count(), { timeout: 30_000 }).toBe(1);
  const paths = (await cards(page)).headers.map(header => header.path);
  // The refresh leaves an update that changes nothing waiting while the folds are drawn.
  for (let round = 0; round < 4; round += 1)
    await page.evaluate(async () => {
      const { changesFixture } = window as unknown as { changesFixture: { refresh: () => void; release: () => void } };
      changesFixture.refresh();
      for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-testid='changes-diff-header'] button[aria-expanded]")).slice(0, 3)) button.click();
      changesFixture.release();
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
  expect(errors).toEqual([]);
  expect((await cards(page)).headers.map(header => header.path)).toEqual(paths);
  await page.close();
}, 90_000);
