// The address field of a page on another computer at different widths, laid out by a real browser: the address keeps its room,
// and the computer's name gives way.
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

const LONG = "studio-linux-workstation";
// The dev server serves only the renderer's own folders.
const FIXTURE = path.resolve("apps/desktop/src/renderer/harnesses/browser-address-width.tsx");
const fixture = `
import "/styles/zeros-tokens.css";
import "/styles/semantic-tokens.css";
import "/styles/globals.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserChrome } from "/apps/desktop/src/renderer/shell/workbench/tabs/browser-tab";
import { TooltipProvider } from "/apps/desktop/src/renderer/shared/ui/primitives/tooltip";
const no = () => {};
const webview = { state: { currentUrl: "", canGoBack: true, canGoForward: false, isLoading: false, faviconDataUrl: null }, back: no, forward: no, reload: no, stop: no, hardReload: no, designModeActive: false, setDesignMode: no };
function Fixture() {
  const [{ width, url, name, reconnecting }, show] = useState({ width: 600, url: "http://localhost:5173/", name: "m1", reconnecting: false });
  window.show = show;
  return <TooltipProvider><div id="column" className="bg-bg1 text-fg1" style={{ width }}>
    <BrowserChrome webview={webview} elsewhere={{ name, reconnecting }} displayUrl={url} onNavigate={no} electron designModeAvailable={false} annotateNoteCount={0} localToolsEnabled={false}
      canvasMode={false} onToggleCanvasMode={no} floating={false} canFloat onToggleFloat={no} deviceToolbar={false} deviceToolbarUnavailable={null} onToggleDeviceToolbar={no}
      windowUnavailable={null} onOpenWindow={no} devToolsUnavailable={null} onOpenDevTools={no} appearance={undefined} onAppearanceChange={no} onRequestClear={no} />
  </div></TooltipProvider>;
}
createRoot(document.getElementById("root")).render(<Fixture />);
`;

let browser: Browser, server: ViteDevServer, listener: Server, page: Page;
const errors: string[] = [];
beforeAll(async () => {
  listener = createHttpServer();
  server = await createServer({
    mode: "ui-smoke",
    logLevel: "error",
    cacheDir: path.resolve("node_modules/.vite-browser-address-width-test"),
    define: { "import.meta.env.VITE_CONTROL_PLANE_URL": JSON.stringify("https://api.example.test") },
    server: { middlewareMode: true, watch: null, hmr: { server: listener } },
    plugins: [{
      name: "browser-address-width",
      enforce: "pre",
      resolveId: (id) => id === "/browser-address-width.tsx" ? FIXTURE : undefined,
      load: (id) => id === FIXTURE ? fixture : undefined,
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (request.url !== "/browser-address-width") return next();
          void vite.transformIndexHtml(request.url,
            '<!doctype html><html class="dark" data-theme="dark"><body style="margin:0"><div id="root"></div><script type="module" src="/browser-address-width.tsx"></script></body></html>',
          ).then((html) => { response.setHeader("Content-Type", "text/html"); response.end(html); }, next);
        });
      },
    }],
  });
  listener.on("request", server.middlewares);
  await new Promise<void>((resolve) => { listener.listen(0, "127.0.0.1", () => resolve()); });
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 900, height: 200 } });
  page.on("pageerror", (error) => errors.push(error.message));
  // The first load compiles the whole page.
  await page.goto(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/browser-address-width`, { timeout: 150_000 });
  await page.locator('[aria-label="Browser URL"]').waitFor({ timeout: 60_000 });
}, 240_000);
afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (listener?.listening) await new Promise<void>((resolve) => { listener.close(() => resolve()); });
});

interface Look { name: "whole" | "shortened" | "gone"; address: number; host: boolean; path: boolean; overlaps: string[]; middle: number }
/** What somebody sees of the toolbar at this width. */
const look = (shown: { width: number; url?: string; name?: string; reconnecting?: boolean }): Promise<Look> => page.evaluate(async (next) => {
  (window as unknown as { show: (now: object) => void }).show(next);
  const drawn = () => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); });
  do await drawn(); while (!document.querySelector("[data-browser-address-at-rest]"));
  const chip = document.querySelector<HTMLElement>("[data-browser-computer]")!, input = document.querySelector<HTMLElement>('[aria-label="Browser URL"]')!;
  const form = input.closest("form")!.firstElementChild!.getBoundingClientRect(), [host, path] = [...document.querySelector("[data-browser-address-at-rest]")!.children] as HTMLElement[];
  /** The part of it that nothing cuts off. */
  const seen = (element: HTMLElement) => {
    let { left, right, top, bottom } = element.getBoundingClientRect();
    for (let around = element.parentElement; around; around = around.parentElement) {
      if (getComputedStyle(around).overflow === "visible") continue;
      const box = around.getBoundingClientRect();
      left = Math.max(left, box.left); right = Math.min(right, box.right); top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom);
    }
    return right - left > 0.5 && bottom - top > 0.5 ? { left, right, top, bottom } : null;
  };
  /** Whether its text ends in no "…". A hundredth of a pixel too little is enough for one. */
  const whole = (element: HTMLElement) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect().width <= element.getBoundingClientRect().width + 0.01;
  };
  const name = seen(chip), overlaps: string[] = [];
  if (name && (name.right > form.right || name.left < form.left)) overlaps.push("the field's end");
  for (const button of document.querySelectorAll("button:enabled")) {
    const box = button.getBoundingClientRect(), at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    if (!at || !button.contains(at)) overlaps.push(button.getAttribute("aria-label") ?? "?");
    if (name && box.left < name.right && box.right > name.left) overlaps.push(button.getAttribute("aria-label") ?? "?");
  }
  const box = input.getBoundingClientRect();
  if (name && name.left < box.right) overlaps.push("the address");
  return { name: !name ? "gone" : chip.scrollWidth > chip.clientWidth ? "shortened" : "whole", address: box.width, host: whole(host!), path: whole(path!), overlaps, middle: box.top + box.height / 2 - (form.top + form.height / 2) } as Look;
}, { url: "http://localhost:5173/cart", name: LONG, reconnecting: false, ...shown });

it("keeps the address readable at every width, shortens the computer's name first and then leaves it out", async () => {
  const looks = [];
  for (let width = 640; width >= 200; width -= 10) looks.push({ width, ...await look({ width }) });
  expect(looks.filter(({ overlaps }) => overlaps.length)).toEqual([]);
  // Once it is gone it doesn't come back in a narrower column.
  expect(looks.map(({ name }) => name).filter((name, at, all) => name !== all[at - 1])).toEqual(["whole", "shortened", "gone"]);
  // Beside a name, short or not, nothing of the address is missing.
  expect(looks.filter(({ name, host, path }) => name !== "gone" && !(host && path))).toEqual([]);
  // It stays on its line, whether there is a name beside it or not.
  expect(looks.every(({ middle }) => Math.abs(middle) < 0.6)).toBe(true);
  expect(errors).toEqual([]);
});

it("gives a short name no more than it needs, and says Reconnecting in the same place", async () => {
  const short = await look({ width: 640, name: "m1" }), long = await look({ width: 640 });
  expect([short.name, long.name, short.address > long.address + 60]).toEqual(["whole", "whole", true]);
  expect(await look({ width: 640, reconnecting: true })).toMatchObject({ name: "whole", overlaps: [] });
  // A long path gives way before the computer's name, and the port never does.
  for (const width of [640, 520, 440]) expect(await look({ width, url: `http://localhost:5173/${"orders/".repeat(20)}` })).toMatchObject({ host: true, path: false, overlaps: [] });
  expect((await look({ width: 640, url: `http://localhost:5173/${"orders/".repeat(20)}` })).name).toBe("whole");
  // Long addresses give way to nothing but the field's end.
  expect(await look({ width: 400, url: "https://a-very-long-name-of-a-public-site.example.com/path" })).toMatchObject({ overlaps: [] });
});

it("keeps Reconnecting in sight at every width, and lets the address give way: its path, and then the rest", async () => {
  for (const url of ["http://localhost:5173/", "http://localhost:5173/cart", `http://localhost:5173/${"orders/".repeat(20)}`]) {
    const looks = [];
    for (let width = 640; width >= 200; width -= 20) looks.push({ width, ...await look({ width, url, reconnecting: true }) });
    // Below 340 the whole field is narrower than the word, and below 260 it has room for nothing.
    expect(looks.filter(({ width, name, overlaps, middle }) => (width >= 340 && name !== "whole") || (width >= 260 && name === "gone") || overlaps.length > 0 || Math.abs(middle) >= 0.6)).toEqual([]);
    // Nothing of the port is missing while there is still a path.
    expect(looks.filter(({ host, path }) => !host && path && url.length > "http://localhost:5173/".length)).toEqual([]);
  }
  // The computer is there again: its name keeps the rule it had.
  expect(await look({ width: 340 })).toMatchObject({ name: "gone", host: true });
});
