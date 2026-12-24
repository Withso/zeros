import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium, type Browser } from "@playwright/test";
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
    cacheDir: path.resolve("node_modules/.vite-changes-diff-reactivate-test"),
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
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-diff-reactivate.html`, { timeout: 150_000 });
  await page.close();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (listener?.listening) await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
});

// Switching workspaces flips a retained Workbench's Changes diff inactive and
// back. With unchanged files the virtualizer must not rebuild and re-measure
// every visible diff: on the Mac that was most of the switch's forced layouts.
it("does not rebuild unchanged diffs when a retained viewer is hidden and shown", async () => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors: string[] = [];
  const otherSockets: string[] = [];
  page.on("websocket", socket => {
    const { host } = new URL(socket.url());
    if (host !== new URL(origin).host) otherSockets.push(host);
  });
  page.on("pageerror", error => errors.push(error.stack ?? error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.on("response", response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-diff-reactivate.html`);
  await page.waitForFunction(() => {
    const fixture = (window as unknown as { reactivateFixture?: { shadowRoots: () => number } }).reactivateFixture;
    return (fixture?.shadowRoots() ?? 0) > 0;
  }, undefined, { timeout: 30_000 });
  const result = await page.evaluate(() => (window as unknown as { reactivateFixture: { cycle: () => Promise<unknown> } }).reactivateFixture.cycle());
  expect(otherSockets).toEqual([]);
  expect(errors).toEqual([]);
  const { hidden, shown } = result as { hidden: { mutations: number; layoutReads: number }; shown: { mutations: number; layoutReads: number } };
  // Before: 82 mutations and 16 layout reads on each flip of 30 unchanged files.
  expect(hidden.layoutReads + shown.layoutReads).toBeLessThanOrEqual(4);
  expect(hidden.mutations + shown.mutations).toBeLessThanOrEqual(8);
  await page.close();
}, 90_000);
