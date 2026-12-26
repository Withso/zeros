// The list of changed files at different widths, laid out by a real browser: a
// narrow list gives its room to the names, a wider one shows everything.
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

const LONG = "a-guest-can-pay-with-a-saved-card-after-signing-in-on-the-last-step-of-the-checkout.spec.ts";
const DEEP = "apps/storefront/src/features";
const NAMES = ["CardForm.tsx", "address.ts", "Timeout.tsx", "OldForm.tsx", "README.md", LONG];
// The dev server serves only the renderer's own folders.
const FIXTURE = path.resolve("apps/desktop/src/renderer/harnesses/changes-list-width.tsx");
const fixture = `
import "/styles/zeros-tokens.css";
import "/styles/semantic-tokens.css";
import "/styles/globals.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ChangesList } from "/apps/desktop/src/renderer/shell/workbench/tabs/changes-tab";
import { TooltipProvider } from "/apps/desktop/src/renderer/shared/ui/primitives/tooltip";
const file = (path, status, additions, deletions, more) => ({ path, status, additions, deletions, patch: "", binary: false, committed: false, ...more });
const files = [
  file("${DEEP}/checkout/payment/CardForm.tsx", "modified", 124, 39),
  file("${DEEP}/checkout/address.ts", "untracked", 3, 0, { isNewFile: true }),
  file("${DEEP}/session/Timeout.tsx", "renamed", 5, 4, { oldPath: "${DEEP}/legacy/SessionDialog.tsx" }),
  file("${DEEP}/session/OldForm.tsx", "deleted", 0, 210),
  file("${LONG}", "added", 38, 0),
  file("README.md", "modified", 1, 1),
];
const noop = () => {};
const target = new URLSearchParams(location.search).get("target");
function Fixture() {
  const [width, setWidth] = useState(212);
  window.setListWidth = setWidth;
  return <TooltipProvider><div id="list" className="bg-bg1 text-fg1 flex h-full flex-col" style={{ width }}>
    <ChangesList sections={[{ kind: "changes", title: null, files }]} detailEmptyStateVisible={false} view="tree"
      loading={false} error={null} turnFilterActive={false} foldKey={target}
      rowActions={{ selected: null, busy: false, committed: false, interactive: true, viewedKey: target, viewedVersion: 0, onSelect: noop, onDiscard: noop }} />
  </div></TooltipProvider>;
}
createRoot(document.getElementById("root")).render(<Fixture />);
`;

let browser: Browser;
let server: ViteDevServer;
let listener: Server;
let page: Page;
let errors: string[];
const open = (target: string) =>
  page.goto(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/changes-list-width?target=${encodeURIComponent(target)}`, { timeout: 150_000 })
    .then(() => page.locator("[data-change-file]").first().waitFor({ timeout: 60_000 }));

beforeAll(async () => {
  listener = createHttpServer();
  server = await createServer({
    mode: "ui-smoke",
    logLevel: "error",
    cacheDir: path.resolve("node_modules/.vite-changes-list-width-test"),
    define: { "import.meta.env.VITE_CONTROL_PLANE_URL": JSON.stringify("https://api.example.test") },
    server: { middlewareMode: true, watch: null, hmr: { server: listener } },
    plugins: [{
      name: "changes-list-width",
      enforce: "pre",
      resolveId: (id) => id === "/changes-list-width.tsx" ? FIXTURE : undefined,
      load: (id) => id === FIXTURE ? fixture : undefined,
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith("/changes-list-width?")) return next();
          void vite.transformIndexHtml(request.url,
            '<!doctype html><html class="dark" data-theme="dark"><body style="margin:0"><div id="root" style="height:100vh"></div><script type="module" src="/changes-list-width.tsx"></script></body></html>',
          ).then((html) => { response.setHeader("Content-Type", "text/html"); response.end(html); }, next);
        });
      },
    }],
  });
  listener.on("request", server.middlewares);
  await new Promise<void>((resolve) => { listener.listen(0, "127.0.0.1", () => resolve()); });
  browser = await chromium.launch();
  // The first load compiles the whole page.
  page = await browser.newPage();
  await open("warm");
  await page.close();
}, 180_000);
afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (listener?.listening) await new Promise<void>((resolve) => { listener.close(() => resolve()); });
});
beforeEach(async () => {
  page = await browser.newPage({ viewport: { width: 900, height: 500 } });
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
});
afterEach(async () => { await page.close(); });

/** What somebody sees of each row at this width, after the browser laid it out. */
const look = (width: number) => page.evaluate(async (next) => {
  (window as unknown as { setListWidth: (width: number) => void }).setListWidth(next);
  await new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); });
  const list = document.querySelector<HTMLElement>('[aria-label="Changed files"]')!;
  const shown = (row: HTMLElement) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), words: string[] = [];
    while (walker.nextNode()) {
      let around = walker.currentNode.parentElement!, seen = !around.closest("button");
      for (; around !== row; around = around.parentElement!) seen &&= around.offsetWidth > 1;
      if (seen) words.push(walker.currentNode.textContent!);
    }
    return words.join(" ");
  };
  return {
    sideways: list.scrollWidth - list.clientWidth,
    down: list.scrollHeight - list.clientHeight,
    rows: [...list.querySelectorAll<HTMLElement>("[data-change-file]")].map((row) => {
      const name = row.querySelector<HTMLElement>(".truncate")!, mark = row.querySelector<HTMLElement>("svg[role=img]")!.getBoundingClientRect();
      return { path: row.dataset.changeFile!, shown: shown(row), whole: name.scrollWidth <= name.clientWidth, name: name.clientWidth,
        height: row.offsetHeight, afterMark: Math.round(row.getBoundingClientRect().right - mark.right), mark: Math.round(mark.width), read: row.textContent! };
    }),
  };
}, width);

describe.each(["/workspaces/personal/project", "cloud://organization/workspace"])("the list of changed files in %s", (target) => {
  beforeEach(() => open(target));

  it("gives a narrow list's room to the names, with only the square behind them", async () => {
    const { rows, sideways } = await look(212);
    expect(rows.map((row) => row.shown).sort()).toEqual([...NAMES].sort());
    expect(rows.filter((row) => !row.whole).map((row) => row.path)).toEqual([LONG]);
    expect(rows.map((row) => [row.mark, row.afterMark])).toEqual(rows.map(() => [12, 12]));
    expect(sideways).toBe(0);
    // Still there for a screen reader.
    expect(rows.find((row) => row.path.endsWith("CardForm.tsx"))!.read).toContain("M+124−39");
    expect(rows.find((row) => row.path.endsWith("Timeout.tsx"))!.read).toContain(`${DEEP}/legacy/SessionDialog.tsx`);
    expect(errors).toEqual([]);
  });

  it("shows the letter and the numbers again in a wider list", async () => {
    const { rows } = await look(480);
    const text = Object.fromEntries(rows.map((row) => [row.path.split("/").at(-1), row.shown]));
    expect(text).toMatchObject({
      "CardForm.tsx": "CardForm.tsx M + 124 − 39",
      "address.ts": "address.ts U + 3",
      // Only the new name, however wide the list is.
      "Timeout.tsx": "Timeout.tsx R + 5 − 4",
      "OldForm.tsx": "OldForm.tsx D − 210",
    });
  });

  it("changes once while the divider is dragged, and never moves a row", async () => {
    const states: string[] = [], heights = new Set<number>(), extents = new Set<number>();
    for (let width = 140; width <= 560; width += 10) {
      const { rows, sideways, down } = await look(width);
      states.push(rows.map((row) => row.shown).join("|"));
      for (const row of rows) heights.add(row.height);
      extents.add(sideways).add(down);
    }
    expect(states.filter((state, index) => state !== states[index - 1])).toHaveLength(2);
    expect([...heights]).toEqual([28]);
    expect([...extents]).toEqual([0]);
  });

  it("shows the whole path of a file when somebody points at its name, and both paths of a moved one", async () => {
    await look(212);
    for (const [name, label] of [
      ["CardForm.tsx", `${DEEP}/checkout/payment/CardForm.tsx`],
      ["Timeout.tsx", `${DEEP}/legacy/SessionDialog.tsx → ${DEEP}/session/Timeout.tsx`],
    ]) {
      await page.mouse.move(850, 450);
      await page.locator("[data-change-file]").getByText(name, { exact: true }).hover();
      await expect.poll(() => page.getByRole("tooltip").textContent()).toBe(label);
    }
  });

  it("keeps a folded folder's name, and its numbers for a wider list", async () => {
    await look(212);
    const folder = page.getByRole("button", { name: /^checkout/ });
    await folder.click();
    const numbers = () => folder.locator(".tabular-nums").evaluate((node) => (node as HTMLElement).offsetWidth);
    expect(await numbers()).toBeLessThanOrEqual(1);
    expect(await folder.textContent()).toContain("+127−39");
    await look(480);
    expect(await numbers()).toBeGreaterThan(20);
  });
});
