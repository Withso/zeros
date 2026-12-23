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
