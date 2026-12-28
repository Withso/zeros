import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { DiffSelectionFixture } from "../../../harnesses/harness-diff-selection";

declare global {
  interface Window {
    diffSelection: DiffSelectionFixture;
  }
}

const PAGE = "/apps/desktop/src/renderer/harnesses/harness-diff-selection.html";
let browser: Browser;
let context: BrowserContext;
let server: ViteDevServer;
let listener: Server;
let origin: string;
const errors: string[] = [];

beforeAll(async () => {
  listener = createHttpServer();
  server = await createServer({
    mode: "ui-smoke",
    logLevel: "error",
    cacheDir: path.resolve("node_modules/.vite-diff-selection-test"),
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
  context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  // The first load compiles the whole page, which can take more than half a minute on a busy runner.
  const page = await context.newPage();
  await page.goto(`${origin}${PAGE}`, { timeout: 150_000 });
  await page.close();
}, 180_000);

afterEach(async () => {
  for (const page of context.pages()) await page.close();
  expect(errors.splice(0)).toEqual([]);
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (listener?.listening) await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
});

const PLACEMENTS = ["local", "cloud"] as const;
type Spot = { path?: string; line: number; side?: "additions" | "deletions" };

async function open(query: string, placement: (typeof PLACEMENTS)[number] = "local"): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  page.on("console", (message) => { if (message.type() === "error" && !/net::ERR_FAILED|validateDOMNesting/.test(message.text())) errors.push(message.text()); });
  await page.route("https://**", (route) => route.abort());
  await page.goto(`${origin}${PAGE}?${query}${placement === "cloud" ? "&cloud" : ""}`);
  await page.waitForFunction(() => [...document.querySelectorAll("diffs-container")].some((host) => host.shadowRoot?.querySelector("[data-line]")), undefined, { timeout: 30_000 });
  await page.evaluate(() => navigator.clipboard.writeText("untouched"));
  await settle(page);
  return page;
}

const settle = (page: Page) =>
  page.evaluate(() => new Promise<void>((resolve) => { setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())), 60); }));

/** Where a drawn line is, or null while it isn't drawn. */
const spot = (page: Page, { path, line, side = "additions" }: Spot) =>
  page.evaluate(({ path, line, side }) => {
    const hosts = [...document.querySelectorAll<HTMLElement>("diffs-container")].filter((host) =>
      !path || host.querySelector<HTMLElement>("[data-file-path]")?.dataset.filePath === path || host.closest("[aria-label]")?.getAttribute("aria-label") === `Review ${path}`);
    for (const host of hosts)
      for (const row of host.shadowRoot?.querySelectorAll<HTMLElement>(`[data-line="${line}"]`) ?? []) {
        const old = row.dataset.lineType === "change-deletion" || !!row.closest("[data-deletions]");
        if (old !== (side === "deletions")) continue;
        const text = document.createRange();
        text.selectNodeContents(row);
        const { left, right, top, height } = text.getBoundingClientRect();
        return { left, right, y: top + height / 2, letter: (right - left) / (row.textContent ?? "").replace(/\n$/, "").length };
      }
    return null;
  }, { path, line, side });

const scrollBy = (page: Page, y: number) =>
  page.evaluate((y) => {
    const all = [...document.querySelectorAll<HTMLElement>("div")].filter((node) => /auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight && node.querySelector("diffs-container"));
    all.at(-1)!.scrollTop += y;
  }, y);

/** The viewer takes no pointer events for a moment after it scrolled. */
const PRESSABLE_MS = 150;

/** Scrolls until a line is well on screen. */
async function reveal(page: Page, at: Spot, step = 400) {
  for (let turn = 0; turn < 80; turn++) {
    const found = await spot(page, at);
    if (found && found.y > 120 && found.y < 740) {
      await page.waitForTimeout(PRESSABLE_MS);
      return found;
    }
    await scrollBy(page, found ? found.y - 430 : step);
    await settle(page);
  }
  throw new Error(`Line ${at.line} never came on screen`);
}

/** Drags from one line to another with the wheel turning on the way. */
async function drag(page: Page, from: Spot, to: Spot, letters: [number, number] = [6, 20]) {
  const start = (await spot(page, from))!;
  await page.mouse.move(start.left + letters[0] * start.letter + 1, start.y);
  await page.mouse.down();
  await page.mouse.move(start.left + 90, start.y + 30, { steps: 3 });
  for (let turn = 0; turn < 80; turn++) {
    const end = await spot(page, to);
    if (end && end.y > 120 && end.y < 740) break;
    await page.mouse.wheel(0, end ? end.y - 430 : from.path === to.path && to.line < from.line ? -500 : 500);
    await settle(page);
  }
  const end = (await spot(page, to))!;
  await page.mouse.move(end.left + letters[1] * end.letter + 1, end.y, { steps: 3 });
  await settle(page);
  await page.mouse.up();
  await settle(page);
}

async function copy(page: Page): Promise<string> {
  await page.keyboard.press("ControlOrMeta+c");
  await settle(page);
  return page.evaluate(() => navigator.clipboard.readText());
}

/** Lines `from`..`to` of a fixture file, cut like the drag above cuts them. */
const lines = (text: string, from: number, to: number, [first, last]: [number, number] = [0, Infinity]) => {
  const part = text.split("\n").slice(from - 1, to);
  part[part.length - 1] = part[part.length - 1].slice(0, last);
  part[0] = part[0].slice(first);
  return part.join("\n");
};
const cut = (part: string) => lines(part, 1, part.split("\n").length, [6, 20]);
const text = (page: Page, path: string) => page.evaluate((path) => window.diffSelection.text(path), path);
const before = (page: Page, path: string) => page.evaluate((path) => window.diffSelection.before(path), path);
const ORDERS = "src/orders.ts";
const PRICES = "src/prices.ts";
const REFUNDS = "src/refunds.ts";
const TAXES = "src/taxes.ts";
/** One column of `src/orders.ts`: every third line is there twice. */
const bothSides = (old: string, now: string, from: number, to: number) => {
  const [was, is] = [old.split("\n"), now.split("\n")];
  return Array.from({ length: to - from + 1 }, (_, index) => from + index - 1)
    .flatMap((index) => (was[index] === is[index] ? [is[index]] : [was[index], is[index]]))
    .join("\n");
};
/** The selected lines that are painted, as `file line`. */
const painted = (page: Page) =>
  page.evaluate(() => {
    const hosts = [...document.querySelectorAll<HTMLElement>("diffs-container")].filter((host) => host.shadowRoot);
    const [range] = document.getSelection()!.getComposedRanges({ shadowRoots: hosts.map((host) => host.shadowRoot!) });
    if (!range || range.collapsed) return null;
    const row = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("[data-line]")?.dataset.line;
    return [Number(row(range.startContainer)), Number(row(range.endContainer))];
  });

describe("the list in Changes", () => {
  it.each(PLACEMENTS)("copies every line of a drag that scrolls the list (%s)", async (placement) => {
    const page = await open("", placement);
    await reveal(page, { path: PRICES, line: 4 });
    await drag(page, { path: PRICES, line: 4 }, { path: PRICES, line: 260 });
    const expected = lines(await text(page, PRICES), 4, 260, [6, 20]);
    expect(await copy(page)).toBe(expected);
    // Its lines are still the selection when they come back on screen.
    await reveal(page, { path: PRICES, line: 4 }, -400);
    expect((await painted(page))![0]).toBe(4);
    expect(await copy(page)).toBe(expected);
  }, 60_000);

  it("copies a drag upwards, and one of a file with removed lines, in reading order", async () => {
    const page = await open("");
    await drag(page, { path: ORDERS, line: 4 }, { path: ORDERS, line: 150 });
    expect(await copy(page)).toBe(cut(bothSides(await before(page, ORDERS), await text(page, ORDERS), 4, 150)));
    await reveal(page, { path: ORDERS, line: 160 });
    await drag(page, { path: ORDERS, line: 160 }, { path: ORDERS, line: 7 }, [20, 6]);
    expect(await copy(page)).toBe(cut(bothSides(await before(page, ORDERS), await text(page, ORDERS), 7, 160)));
  }, 60_000);

  it("copies the same lines for Shift-click and for the keyboard", async () => {
    const page = await open("");
    const first = await reveal(page, { path: PRICES, line: 5 });
    await page.mouse.click(first.left + 6 * first.letter + 1, first.y);
    const last = await reveal(page, { path: PRICES, line: 167 });
    await page.keyboard.down("Shift");
    await page.mouse.click(last.left + 20 * last.letter + 1, last.y);
    await page.keyboard.up("Shift");
    await settle(page);
    const file = await text(page, PRICES);
    expect(await copy(page)).toBe(lines(file, 5, 167, [6, 20]));

    // The keyboard goes on from the real end once that is off screen.
    await scrollBy(page, -2600);
    await settle(page);
    expect(await spot(page, { path: PRICES, line: 167 })).toBeNull();
    for (let press = 0; press < 40; press++) await page.keyboard.press("Shift+ArrowDown");
    await settle(page);
    expect(await copy(page)).toBe(lines(file, 5, 207, [6, 20]));
    for (let press = 0; press < 60; press++) await page.keyboard.press("Shift+ArrowUp");
    await settle(page);
    expect(await copy(page)).toBe(lines(file, 5, 147, [6, 20]));
  }, 60_000);

  it("copies a selection that scrolled away, and leaves nothing behind once a click ends it", async () => {
    const page = await open("");
    await reveal(page, { path: PRICES, line: 10 });
    await drag(page, { path: PRICES, line: 10 }, { path: PRICES, line: 20 });
    await scrollBy(page, 3000);
    await settle(page);
    expect(await painted(page)).toBeNull();
    expect(await copy(page)).toBe(lines(await text(page, PRICES), 10, 20, [6, 20]));
    await page.mouse.click(400, 500);
    await page.evaluate(() => navigator.clipboard.writeText("untouched"));
    expect(await copy(page)).toBe("untouched");
  }, 60_000);

  it("stops at the edge line when the pointer leaves the list", async () => {
    const page = await open("files=short");
    const start = (await spot(page, { path: "src/tiny.ts", line: 4 }))!;
    await page.mouse.move(start.left + 100, start.y);
    await page.mouse.down();
    await page.mouse.move(start.left + 60, 40, { steps: 4 });
    await page.mouse.move(start.left + 60, 12, { steps: 4 });
    await settle(page);
    await page.mouse.up();
    await settle(page);
    const copied = await copy(page);
    expect(copied).toContain("\n\nsrc/tiny.ts\n");
    expect(copied).not.toContain("Selected lines");
    expect(copied.startsWith((await text(page, "src/short.ts")).split("\n")[0].slice(20))).toBe(false);
    expect((await text(page, "src/short.ts")).split("\n")[0]).toContain(copied.split("\n")[0]);
  }, 60_000);

  it.each(PLACEMENTS)("puts file names between files, reads the one that wasn't there and leaves pictures out (%s)", async (placement) => {
    const page = await open("", placement);
    await reveal(page, { path: ORDERS, line: 299 });
    await page.evaluate(() => window.diffSelection.hold());
    await drag(page, { path: ORDERS, line: 299 }, { path: PRICES, line: 3 });
    const [orders, prices] = [await text(page, ORDERS), await text(page, PRICES)];
    expect(await copy(page)).toBe(`${lines(orders, 299, 300, [6, Infinity])}\n\n${PRICES}\n${lines(prices, 1, 3, [0, 20])}`);

    const first = await reveal(page, { path: PRICES, line: 298 });
    await page.mouse.click(first.left + 6 * first.letter + 1, first.y);
    const last = await reveal(page, { path: TAXES, line: 19 });
    await page.keyboard.down("Shift");
    await page.mouse.click(last.left + 20 * last.letter + 1, last.y);
    await page.keyboard.up("Shift");
    await settle(page);
    const waiting = copy(page);
    await waiting;
    await page.evaluate(() => window.diffSelection.release());
    const taxes = await text(page, TAXES);
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${lines(prices, 298, 300, [6, Infinity])}\n\n${REFUNDS}\n${(await text(page, REFUNDS)).trimEnd()}\n\n${TAXES}\n${lines(taxes, 17, 19, [0, 20])}`,
    );
  }, 60_000);

  it("keeps the clipboard and says so when a file can't be read, and lets the newest copy win", async () => {
    const page = await open("");
    await page.evaluate(() => { window.diffSelection.hold(); window.diffSelection.fail(); });
    const first = await reveal(page, { path: PRICES, line: 298 });
    await page.mouse.click(first.left + 6 * first.letter + 1, first.y);
    const last = await reveal(page, { path: TAXES, line: 19 });
    await page.keyboard.down("Shift");
    await page.mouse.click(last.left + 20 * last.letter + 1, last.y);
    await page.keyboard.up("Shift");
    expect(await copy(page)).toBe("untouched");
    await page.evaluate(() => window.diffSelection.release());
    await expect.poll(() => page.getByText("Couldn't copy the diff").count()).toBe(1);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("untouched");

    await page.evaluate(() => { window.diffSelection.fail(false); window.diffSelection.hold(); });
    await copy(page);
    await reveal(page, { path: TAXES, line: 19 });
    await drag(page, { path: TAXES, line: 21 }, { path: TAXES, line: 22 });
    const newest = lines(await text(page, TAXES), 21, 22, [6, 20]);
    expect(await copy(page)).toBe(newest);
    await page.evaluate(() => window.diffSelection.release());
    await settle(page);
    await settle(page);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(newest);
  }, 60_000);

  it("leaves a selection that is all on screen, a field and folded lines alone", async () => {
    const page = await open("files=folds");
    await page.evaluate(() => {
      window.addEventListener("copy", (event) => { (window as unknown as { ours: boolean }).ours = event.defaultPrevented; }, true);
      document.addEventListener("copy", (event) => { (window as unknown as { ours: boolean }).ours = event.defaultPrevented; });
    });
    await drag(page, { path: TAXES, line: 18 }, { path: TAXES, line: 22 });
    const [was, is] = [await before(page, TAXES), await text(page, TAXES)];
    expect(await copy(page)).toBe(cut(bothSides(was, is, 18, 22)));
    expect(await page.evaluate(() => (window as unknown as { ours: boolean }).ours)).toBe(false);

    // The click lands inside the selection.
    const row = (await spot(page, { path: TAXES, line: 18 }))!;
    await page.mouse.click(row.left + 60, row.y);
    await settle(page);
    await page.keyboard.press("ControlOrMeta+a");
    await settle(page);
    // Two changes with three lines around each: the fold between them stays out.
    expect(await copy(page)).toBe(`${bothSides(was, is, 17, 23)}\n${bothSides(was, is, 87, 93)}`);

    await page.getByLabel("Field").click();
    await page.keyboard.press("ControlOrMeta+a");
    expect(await copy(page)).toBe("field words");
  }, 60_000);

  it("copies the lines that were unfolded, and a conflict's own lines", async () => {
    const folds = await open("files=folds");
    const [was, is] = [await before(folds, TAXES), await text(folds, TAXES)];
    await folds.evaluate(() => {
      const buttons = [...document.querySelectorAll("diffs-container")].flatMap((host) => [...host.shadowRoot!.querySelectorAll<HTMLElement>("[data-expand-button]")]);
      buttons[0].click();
    });
    await expect.poll(() => spot(folds, { path: TAXES, line: 16 })).not.toBeNull();
    const row = (await spot(folds, { path: TAXES, line: 18 }))!;
    await folds.waitForTimeout(PRESSABLE_MS);
    await folds.mouse.click(row.left + 60, row.y);
    await settle(folds);
    await folds.keyboard.press("ControlOrMeta+a");
    await settle(folds);
    expect(await copy(folds)).toBe(`${bothSides(was, is, 1, 23)}\n${bothSides(was, is, 87, 93)}`);
    await folds.close();

    const page = await open("files=conflict");
    await reveal(page, { path: "src/tiny.ts", line: 2 });
    await drag(page, { path: "src/short.ts", line: 5 }, { path: "src/tiny.ts", line: 2 });
    expect(await copy(page)).toBe(
      `${lines(await text(page, "src/short.ts"), 5, 6, [6, Infinity])}\n\nsrc/conflict.ts\n${(await text(page, "src/conflict.ts")).trimEnd()}\n\nsrc/tiny.ts\n${lines(await text(page, "src/tiny.ts"), 1, 2, [0, 20])}`,
    );
  }, 60_000);

  it("copies the whole file after a click in it and Select all", async () => {
    const page = await open("");
    const row = await reveal(page, { path: PRICES, line: 40 });
    await page.mouse.click(row.left + 50, row.y);
    await page.keyboard.press("ControlOrMeta+a");
    await settle(page);
    expect(await copy(page)).toBe((await text(page, PRICES)).trimEnd());
  }, 60_000);

  it.each(PLACEMENTS)("follows its lines when the file changes around them and ends when they are gone (%s)", async (placement) => {
    const page = await open("", placement);
    await reveal(page, { path: PRICES, line: 30 });
    await drag(page, { path: PRICES, line: 30 }, { path: PRICES, line: 140 });
    const expected = lines(await text(page, PRICES), 30, 140, [6, 20]);
    await page.evaluate((path) => window.diffSelection.edit(path, "above"), PRICES);
    await settle(page);
    expect(await copy(page)).toBe(expected);
    await page.evaluate((path) => window.diffSelection.edit(path, "below"), PRICES);
    await page.evaluate((path) => window.diffSelection.edit(path, "above"), ORDERS);
    await settle(page);
    expect(await copy(page)).toBe(expected);
    await page.evaluate((path) => window.diffSelection.edit(path, "inside", 60), PRICES);
    await settle(page);
    await page.evaluate(() => navigator.clipboard.writeText("untouched"));
    expect(await copy(page)).toBe("untouched");
    expect(await painted(page)).toBeNull();
  }, 60_000);

  it("keeps the lines that were selected while their file is read again", async () => {
    const page = await open("");
    await reveal(page, { path: REFUNDS, line: 12 });
    await drag(page, { path: REFUNDS, line: 12 }, { path: REFUNDS, line: 90 });
    const expected = lines(await text(page, REFUNDS), 12, 90, [6, 20]);
    await page.evaluate((path) => { window.diffSelection.hold(); window.diffSelection.edit(path, "above"); }, REFUNDS);
    await settle(page);
    expect(await copy(page)).toBe(expected);
    await page.evaluate(() => window.diffSelection.release());
    await settle(page);
    expect(await copy(page)).toBe(expected);
  }, 60_000);

  it("ends when the list is hidden, the layout changes or its file is folded", async () => {
    const page = await open("");
    const select = async () => {
      await scrollBy(page, -100_000);
      await settle(page);
      await reveal(page, { path: PRICES, line: 10 });
      await drag(page, { path: PRICES, line: 10 }, { path: PRICES, line: 70 });
      await page.evaluate(() => navigator.clipboard.writeText("untouched"));
    };
    await select();
    await page.evaluate(() => { window.diffSelection.show(false); window.diffSelection.show(true); });
    expect(await copy(page)).toBe("untouched");
    await select();
    await page.evaluate(() => window.diffSelection.layout("split"));
    await settle(page);
    expect(await copy(page)).toBe("untouched");
    await page.evaluate(() => window.diffSelection.layout("unified"));
    await settle(page);
    await select();
    await page.locator(`[data-file-path="${PRICES}"]`).getByText("prices.ts").click();
    await settle(page);
    expect(await copy(page)).toBe("untouched");
  }, 60_000);
});

describe("side by side", () => {
  it("copies the side both ends are on, and the right one for two sides", async () => {
    const page = await open("layout=split");
    await drag(page, { path: ORDERS, line: 4, side: "deletions" }, { path: ORDERS, line: 120, side: "deletions" });
    expect(await copy(page)).toBe(lines(await before(page, ORDERS), 4, 120, [6, 20]));
    await reveal(page, { path: ORDERS, line: 130 });
    await drag(page, { path: ORDERS, line: 130 }, { path: ORDERS, line: 240 });
    expect(await copy(page)).toBe(lines(await text(page, ORDERS), 130, 240, [6, 20]));
    await reveal(page, { path: ORDERS, line: 250 });
    await drag(page, { path: ORDERS, line: 250, side: "deletions" }, { path: ORDERS, line: 254 });
    expect(await copy(page)).toBe(lines(await text(page, ORDERS), 250, 254, [0, 20]));
  }, 60_000);

  it.each(["additions", "deletions"] as const)("copies and marks one side across two edited files (%s)", async (side) => {
    const page = await open("layout=split&files=edited");
    await reveal(page, { path: TAXES, line: 20 });
    await drag(page, { path: ORDERS, line: 297, side }, { path: TAXES, line: 21, side });
    const read = side === "additions" ? text : before;
    expect(await copy(page)).toBe(`${lines(await read(page, ORDERS), 297, 300, [6, Infinity])}\n\n${TAXES}\n${lines(await read(page, TAXES), 17, 21, [0, 20])}`);
    // The browser would also paint the side between them that isn't copied.
    const selectable = () => page.evaluate(() => ["additions", "deletions"].map((column) =>
      [...document.querySelectorAll("diffs-container")].flatMap((host) => [...host.shadowRoot!.querySelectorAll(`[data-${column}] [data-line]`)]).every((row) => getComputedStyle(row).userSelect === "text")));
    expect(await selectable()).toEqual([side === "additions", side === "deletions"]);
    await page.mouse.click(500, 500);
    await settle(page);
    expect(await selectable()).toEqual([true, true]);
  }, 60_000);
});

describe("one file", () => {
  it.each([["file", "unified"], ["file", "split"], ["source", "unified"]])("copies and names every line of a drag (%s, %s)", async (view, layout) => {
    const page = await open(`view=${view}&layout=${layout}&path=${PRICES}`);
    await drag(page, { line: 8 }, { line: 238 });
    const file = await text(page, PRICES);
    expect(await copy(page)).toBe(lines(file, 8, 238, [6, 20]));
    expect(await page.evaluate(() => window.diffSelection.named())).toEqual({ start: 8, end: 238, removed: false });
    await reveal(page, { line: 8 }, -400);
    await page.getByRole("button", { name: "Add to chat" }).waitFor();
  }, 60_000);

  it.each([["unified", "local"], ["split", "cloud"]] as const)(
    "copies and names every line in the editable diff (%s, %s)", async (layout, placement) => {
      const page = await open(`view=editable&layout=${layout}`, placement);
      const file = await text(page, ORDERS);
      await drag(page, { line: 4 }, { line: 150 });
      expect(await copy(page)).toBe(lines(file, 4, 150, [6, 20]));
      expect(await page.evaluate(() => window.diffSelection.named())).toEqual({ start: 4, end: 150, removed: false });
      // Off screen the copy still finds the editor's text.
      await scrollBy(page, 100_000);
      await settle(page);
      await page.evaluate(() => navigator.clipboard.writeText("untouched"));
      expect(await copy(page)).toBe(lines(file, 4, 150, [6, 20]));

      const first = await reveal(page, { line: 10 }, -400);
      await page.mouse.click(first.left + 6 * first.letter + 1, first.y);
      const last = await reveal(page, { line: 170 });
      await page.keyboard.down("Shift");
      await page.mouse.click(last.left + 20 * last.letter + 1, last.y);
      await page.keyboard.up("Shift");
      await settle(page);
      expect(await copy(page)).toBe(lines(file, 10, 170, [6, 20]));
      expect(await page.evaluate(() => window.diffSelection.named())).toEqual({ start: 10, end: 170, removed: false });
      // Nothing was typed or moved in the file.
      expect(await text(page, ORDERS)).toBe(file);
    }, 60_000);

  it("names what the keyboard selects in the editable diff, and copies removed lines on their own", async () => {
    const page = await open("view=editable");
    const file = await text(page, ORDERS);
    const first = (await spot(page, { line: 3 }))!;
    await page.mouse.click(first.left + 6 * first.letter + 1, first.y);
    await settle(page);
    await page.keyboard.press("Shift+ArrowDown");
    await page.getByRole("button", { name: "Add to chat" }).waitFor();
    // Held until it gets there: the editor skips keys that come faster than it draws.
    const end = () => page.evaluate(() => window.diffSelection.named()?.end ?? 3);
    for (let press = 0; press < 90 && (await end()) < 63; press++) {
      await page.keyboard.press("Shift+ArrowDown");
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    await settle(page);
    expect(await copy(page)).toBe(lines(file, 3, 63, [6, 6]));
    expect(await page.evaluate(() => window.diffSelection.named())).toEqual({ start: 3, end: 63, removed: false });

    await reveal(page, { line: 65, side: "deletions" });
    await drag(page, { line: 65, side: "deletions" }, { line: 134, side: "deletions" });
    const removed = (await before(page, ORDERS)).split("\n").filter((_, index) => index % 3 === 1 && index >= 64 && index < 134).join("\n");
    expect(await copy(page)).toBe(cut(removed));
    expect(await page.evaluate(() => window.diffSelection.named())).toEqual({ start: 65, end: 134, removed: true });
  }, 60_000);
});

describe("Review's change list", () => {
  it.each(PLACEMENTS)("copies the lines of both files (%s)", async (placement) => {
    const page = await open("view=review&files=short", placement);
    await drag(page, { path: "src/short.ts", line: 4 }, { path: "src/tiny.ts", line: 3 });
    expect(await copy(page)).toBe(
      `${lines(await text(page, "src/short.ts"), 4, 6, [6, Infinity])}\n\nsrc/tiny.ts\n${lines(await text(page, "src/tiny.ts"), 1, 3, [0, 20])}`,
    );
  }, 60_000);
});

it("copies 20,000 lines without holding up the window", async () => {
  const page = await open("lines=20000");
  const first = await reveal(page, { path: PRICES, line: 5 });
  await page.mouse.click(first.left + 6 * first.letter + 1, first.y);
  await page.keyboard.press("ControlOrMeta+a");
  await settle(page);
  const took = await page.evaluate(() => {
    let start = 0;
    let end = 0;
    window.addEventListener("copy", () => { start = performance.now(); }, { capture: true, once: true });
    return new Promise<number>((resolve) => {
      window.addEventListener("copy", () => setTimeout(() => { end = performance.now(); resolve(end - start); }), { capture: true, once: true });
      document.execCommand("copy");
    });
  });
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.split("\n").length).toBe(20_000);
  expect(copied).toBe((await text(page, PRICES)).trimEnd());
  console.info(`20,000 lines copied in ${took.toFixed(1)} ms`);
  expect(took).toBeLessThan(500);
}, 90_000);
