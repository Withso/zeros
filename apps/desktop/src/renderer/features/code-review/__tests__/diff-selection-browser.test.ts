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
const FIND_PAGE = PAGE.replace("diff-selection.html", "turn-changes.html?find&skipped=");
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
  await page.goto(origin + FIND_PAGE + "0", { timeout: 150_000 });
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
      !path || host.querySelector<HTMLElement>("[data-file-path]")?.dataset.filePath === path);
    for (const host of hosts)
      for (const row of host.shadowRoot?.querySelectorAll<HTMLElement>(`[data-line="${line}"]`) ?? []) {
        const old = row.dataset.lineType === "change-deletion" || !!row.closest("[data-deletions]");
        if (old !== (side === "deletions")) continue;
        const text = document.createRange();
        text.selectNodeContents(row);
        const { left, right, top, height } = text.getBoundingClientRect();
        return { left, right, y: top + height / 2, pressable: getComputedStyle(row).pointerEvents !== "none", letter: (right - left) / (row.textContent ?? "").replace(/\n$/, "").length };
      }
    return null;
  }, { path, line, side });

const scrollBy = (page: Page, y: number) =>
  page.evaluate((y) => {
    const all = [...document.querySelectorAll<HTMLElement>("div")].filter((node) => /auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight && node.querySelector("diffs-container"));
    all.at(-1)!.scrollTop += y;
  }, y);

/** Scrolls until a line is well on screen. */
async function reveal(page: Page, at: Spot, step = 400) {
  for (let turn = 0; turn < 80; turn++) {
    const found = await spot(page, at);
    if (found && found.y > 120 && found.y < 740) {
      // This checks selection once clicks work again. A click just after
      // scrolling can be lost, leaving Select All to copy other text.
      if (found.pressable) return found;
      await settle(page);
      continue;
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
  return end;
}

/** Selects from the end of one file, over one that isn't read yet, into the last. */
async function selectOverUnread(page: Page) {
  const first = await reveal(page, { path: PRICES, line: 298 });
  await page.mouse.click(first.left + 6 * first.letter + 1, first.y);
  const last = await reveal(page, { path: TAXES, line: 19 });
  await page.keyboard.down("Shift");
  await page.mouse.click(last.left + 20 * last.letter + 1, last.y);
  await page.keyboard.up("Shift");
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

    await selectOverUnread(page);
    await copy(page);
    await page.evaluate(() => window.diffSelection.release());
    const taxes = await text(page, TAXES);
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${lines(prices, 298, 300, [6, Infinity])}\n\n${REFUNDS}\n${(await text(page, REFUNDS)).trimEnd()}\n\n${TAXES}\n${lines(taxes, 17, 19, [0, 20])}`,
    );
  }, 60_000);

  it("keeps the clipboard and says so when a file can't be read, and lets the newest copy win", async () => {
    const page = await open("");
    await page.evaluate(() => { window.diffSelection.hold(); window.diffSelection.fail(); });
    await selectOverUnread(page);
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

  const field = async (page: Page, key: "c" | "x") => {
    await page.getByLabel("Field").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press(`ControlOrMeta+${key}`);
  };
  it.each<[string, (page: Page) => Promise<void>]>([
    ["a copy in a field", (page) => field(page, "c")],
    ["a cut in a field", (page) => field(page, "x")],
    ["a copy after the list closed", async (page) => { await page.evaluate(() => window.diffSelection.show(false)); await field(page, "c"); }],
    ["a copy button", (page) => page.evaluate(() => navigator.clipboard.writeText("field words"))],
  ])("drops a copy that is still being read after %s", async (_, copyNewer) => {
    const page = await open("");
    await page.evaluate(() => window.diffSelection.hold());
    await selectOverUnread(page);
    expect(await copy(page)).toBe("untouched");
    await copyNewer(page);
    await settle(page);
    await page.evaluate(() => window.diffSelection.release());
    await settle(page);
    await settle(page);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("field words");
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
    const row = await reveal(folds, { path: TAXES, line: 18 });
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
  // The browser copies the old file on the left and the new one on the right,
  // so the long drags here and in one file do too.
  it.each(["changes", "file", "editable"])("copies the side a short drag is on (%s)", async (view) => {
    const page = await open(`view=${view}&layout=split`);
    const path = view === "changes" ? ORDERS : undefined;
    for (const [side, read] of [["deletions", before], ["additions", text]] as const) {
      await drag(page, { path, line: 4, side }, { path, line: 9, side });
      expect(await copy(page)).toBe(lines(await read(page, ORDERS), 4, 9, [6, 20]));
      await page.mouse.click(700, 600);
      await settle(page);
    }
  }, 60_000);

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
  const addToChat = (page: Page) => page.getByRole("button", { name: "Add to chat" });

  it.each([
    ["file", "unified", "additions"], ["file", "split", "additions"], ["file", "split", "deletions"],
    ["source", "unified", "additions"], ["editable", "split", "deletions"],
  ] as const)("copies and names every line of a drag, with the button where it ends (%s, %s, %s)", async (view, layout, side) => {
    const page = await open(`view=${view}&layout=${layout}`);
    const end = await drag(page, { line: 9, side }, { line: 238, side });
    const [was, is] = [await before(page, ORDERS), await text(page, ORDERS)];
    expect(await copy(page)).toBe(cut(view === "file" && layout === "unified" ? bothSides(was, is, 9, 238) : lines(side === "deletions" ? was : is, 9, 238)));
    expect(await page.evaluate(() => window.diffSelection.named())).toEqual({ start: 9, end: 238, removed: side === "deletions" });
    await addToChat(page).waitFor({ timeout: 2000 });
    const button = (await addToChat(page).boundingBox())!;
    expect(Math.abs(button.y + button.height / 2 - end.y)).toBeLessThan(50);
    expect(Math.abs(button.x - (end.left + 20 * end.letter))).toBeLessThan(30);
    await scrollBy(page, -3000);
    await expect.poll(() => addToChat(page).isVisible()).toBe(false);
  }, 60_000);

  it.each(["file", "source", "editable"])("offers nothing for a click (%s)", async (view) => {
    const page = await open(`view=${view}`);
    const row = (await spot(page, { line: 6 }))!;
    for (const x of [row.left + 90, row.left + 2, row.right + 40]) {
      await page.mouse.click(x, row.y);
      await page.waitForTimeout(100);
      expect(await page.evaluate(() => window.diffSelection.named())).toBeNull();
      expect(await addToChat(page).isVisible()).toBe(false);
    }
    // Nor for one that ends a selection.
    await drag(page, { line: 9 }, { line: 12 });
    await addToChat(page).waitFor({ timeout: 2000 });
    await page.mouse.click(row.left + 90, row.y);
    await expect.poll(() => addToChat(page).isVisible()).toBe(false);
  }, 60_000);

  it.each(["file", "editable"])("takes the letters under the pointer in right-to-left text (%s)", async (view) => {
    const page = await open(`view=${view}&path=src/hebrew.ts`);
    const file = await text(page, "src/hebrew.ts");
    const quote = file.split("\n")[3].indexOf("ש");
    // Where one Hebrew letter starts: its right edge.
    const edge = (line: number, letter: number) => page.evaluate(([line, letter]) => {
      const row = [...document.querySelectorAll("diffs-container")].map((host) => host.shadowRoot!.querySelector(`[data-line="${line}"]`)).find(Boolean)!;
      const range = document.createRange();
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let left = letter;
      let node = walker.nextNode() as Text;
      while (left >= node.length) { left -= node.length; node = walker.nextNode() as Text; }
      range.setStart(node, left);
      range.setEnd(node, left + 1);
      const { right, top, height } = range.getBoundingClientRect();
      return { x: right - 1, y: top + height / 2 };
    }, [line, letter]);
    const start = await edge(4, quote + 2);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y + 40, { steps: 3 });
    while (!(await spot(page, { line: 110 }))) {
      await page.mouse.wheel(0, 500);
      await settle(page);
    }
    const end = await edge(105, quote + 7);
    await page.mouse.move(end.x, end.y, { steps: 3 });
    await settle(page);
    await page.mouse.up();
    await settle(page);
    expect(await copy(page)).toBe(lines(file, 4, 105, [quote + 2, quote + 7]));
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

describe("Find in Changes", () => {
  async function openFind(width = 1200, skipped = 0) {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 800 });
    await page.route("https://**", route => route.abort());
    await page.goto(origin + FIND_PAGE + skipped);
    await page.locator("[data-line]").first().click();
    await page.keyboard.press("Meta+f");
    await page.getByRole("textbox", { name: "Find in Changes" }).fill("deleteUser");
    await expect.poll(() => page.locator("[data-find-count]").innerText()).toContain("1 of 12");
    return page;
  }

  it("comments on the exact found line after Escape", async () => {
    const page = await openFind();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.locator("[data-change-file][aria-current=true]").getAttribute("data-change-file")).toBe("src/jobs/inactive.ts");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+Shift+m");
    const composer = page.locator("[data-review-composer]");
    await composer.waitFor({ timeout: 4000 });
    expect(await composer.evaluate(node => [
      node.closest("diffs-container")?.querySelector("[data-file-path]")?.getAttribute("data-file-path"),
      node.getAttribute("aria-label"),
    ])).toEqual(["src/jobs/inactive.ts", "Comment on New line 3"]);
  });

  it("forgets the found line after the agent changes its diff", async () => {
    const page = await open("files=measures&lines=12");
    await page.locator("[data-line]").first().click();
    await page.keyboard.press("Meta+f");
    await page.getByRole("textbox", { name: "Find in Changes" }).fill("price3 =");
    await expect.poll(() => page.locator("[data-find-count]").innerText()).toBe("1 of 1");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.diffSelection.edit("src/prices.ts", "above"));
    await expect.poll(() => page.locator('[data-line="6"]').first().textContent()).toContain("price3 =");
    await page.keyboard.press("Meta+Shift+m");
    const composer = page.locator("[data-review-composer]");
    await composer.waitFor({ timeout: 4000 });
    expect(await composer.getAttribute("aria-label")).toBe("Comment on New line 1");
  });

  const removeFile = (page: Page, path: string) => page.evaluate(path =>
    (window as unknown as { __turnChanges: { removeFile(path: string): void } }).__turnChanges.removeFile(path), path);
  const visible = (page: Page) => page.evaluate(() => {
    const mark = CSS.highlights.get("zeros-find-current")?.values().next().value;
    const rect = mark?.startContainer.parentElement?.getBoundingClientRect();
    return !!rect && rect.top > 100 && rect.bottom < innerHeight;
  });

  it("reveals the new last hit when the current file disappears", async () => {
    const page = await openFind();
    await page.keyboard.press("Shift+Enter");
    await expect.poll(() => visible(page)).toBe(true);
    await removeFile(page, "src/users/users.ts");
    await expect.poll(() => page.locator("[data-find-count]").innerText(), { timeout: 4000 }).toBe("10 of 10");
    await settle(page);
    expect(await page.locator("[data-change-file][aria-current=true]").getAttribute("data-change-file")).toBe("src/todos/archive.ts");
    expect(await visible(page)).toBe(true);
  });

  it("stays by the end when the only matching file disappears", async () => {
    const page = await openFind();
    await page.getByRole("textbox", { name: "Find in Changes" }).fill("done: true");
    await expect.poll(() => page.locator("[data-find-count]").innerText()).toBe("1 of 1");
    await expect.poll(() => visible(page)).toBe(true);
    await removeFile(page, "src/users/users.ts");
    await expect.poll(() => page.locator("[data-find-count]").innerText(), { timeout: 4000 }).toBe("No matches");
    await settle(page);
    const end = await spot(page, { path: "src/todos/archive.ts", line: 9 });
    expect(end?.y).toBeGreaterThan(100);
    expect(end?.y).toBeLessThan(800);
  });

  it("keeps the last hit on screen when the old sidebar selection disappears", async () => {
    const page = await openFind();
    await page.keyboard.press("Shift+Enter");
    await expect.poll(() => visible(page)).toBe(true);
    await removeFile(page, "src/api/users.ts");
    await expect.poll(() => page.locator("[data-find-count]").innerText(), { timeout: 4000 }).toBe("10 of 10");
    await settle(page);
    expect(await visible(page)).toBe(true);
    expect(await page.locator("[data-change-file][aria-current=true]").getAttribute("data-change-file")).toBe("src/users/users.ts");
  });

  it("disables stepping when an edit removes the only hit", async () => {
    const page = await open("files=short");
    await page.locator("[data-line]").first().click();
    await page.keyboard.press("Meta+f");
    await page.getByRole("textbox", { name: "Find in Changes" }).fill("tiny6");
    const count = page.locator("[data-find-count]");
    await expect.poll(() => count.innerText()).toBe("1 of 1");
    await page.evaluate(() => window.diffSelection.edit("src/tiny.ts", "inside", 6));
    await expect.poll(() => count.innerText(), { timeout: 4000 }).toBe("No matches");
    expect(await page.getByRole("button", { name: "Next match" }).isDisabled()).toBe(true);
    await page.keyboard.press("Enter");
    expect(await count.innerText()).toBe("No matches");
  });

  it("counts the file recovered by Retry without another keystroke", async () => {
    const page = await open("files=retry&fail");
    const retry = page.getByRole("button", { name: "Retry src/refunds.ts" });
    await retry.waitFor({ timeout: 4000 });
    await page.locator("[data-line]").first().click();
    await page.keyboard.press("Meta+f");
    await page.getByRole("textbox", { name: "Find in Changes" }).fill("refund");
    const count = page.locator("[data-find-count]");
    await expect.poll(() => count.textContent()).toContain("1 file not searched");
    await page.evaluate(() => window.diffSelection.fail(false));
    await retry.click();
    await expect.poll(() => count.textContent(), { timeout: 4000 }).toBe("1 of 200");
  });

  it("keeps the input and controls usable when the skipped count cannot fit", async () => {
    const page = await openFind(435, 2);
    const bar = page.locator("[data-find-bar]");
    await expect.poll(() => bar.locator('[role="status"]').textContent()).toContain("2 files not searched");
    expect(await bar.evaluate(node => node.querySelector("input")!.clientWidth)).toBeGreaterThanOrEqual(64);
    expect(await bar.evaluate(node => [...node.querySelectorAll("button")].every(button =>
      button.getBoundingClientRect().right <= node.getBoundingClientRect().right))).toBe(true);
    const count = bar.locator("[data-find-count]");
    expect(await count.innerText()).toBe("1 of 12");
    await count.hover();
    await page.getByRole("tooltip", { name: /2 files not searched/ }).waitFor({ timeout: 3000 });
    await page.mouse.move(0, 0);
    await page.setViewportSize({ width: 360, height: 800 });
    await expect.poll(() => count.isVisible()).toBe(false);
    expect(await bar.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await bar.locator("span").first().hover();
    await page.getByRole("tooltip", { name: /2 files not searched/ }).waitFor({ timeout: 3000 });
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect.poll(() => count.innerText()).toContain("2 files not searched");
  });

  it("follows the found file in the list through Escape and still selects a different row", async () => {
    const page = await context.newPage();
    await page.route("https://**", route => route.abort());
    await page.goto(origin + FIND_PAGE + "2");
    await page.getByRole("button", { name: "Collapse src/jobs/inactive.ts", exact: true }).click();
    await page.keyboard.press("Meta+f");
    await page.getByRole("textbox", { name: "Find in Changes" }).fill("deleteUser");
    const count = page.locator("[data-find-count]");
    await expect.poll(() => count.innerText()).toContain("2 files not searched");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    const current = () => page.locator("[data-change-file][aria-current=true]").getAttribute("data-change-file");
    await expect.poll(current).toBe("src/jobs/inactive.ts");
    await page.keyboard.press("Escape");
    expect(await current()).toBe("src/jobs/inactive.ts");
    await page.locator('[data-change-file="src/api/users.ts"]').click();
    await expect.poll(current).toBe("src/api/users.ts");
  });

  it("reveals an unmounted lazy hit and keeps the same occurrence when lines above it change", async () => {
    const page = await open("files=long");
    await page.locator("[data-line]").first().click();
    await page.keyboard.press("Meta+f");
    await page.getByRole("textbox", { name: "Find in Changes" }).fill("refund");
    const row = () => page.evaluate(() => CSS.highlights.get("zeros-find-current")?.values().next().value
      ?.startContainer.parentElement?.closest<HTMLElement>("[data-line]")?.textContent);
    await expect.poll(row).toContain("refund1 ");
    await page.keyboard.press("Shift+Enter");
    await expect.poll(row).toContain("refund200 ");
    await page.evaluate(() => window.diffSelection.edit("src/refunds.ts", "above"));
    await page.waitForFunction(() => document.querySelector("[data-find-bar]")?.getAttribute("aria-busy") === "false" &&
      CSS.highlights.get("zeros-find-current")?.values().next().value?.startContainer.parentElement?.closest("[data-line]")?.getAttribute("data-line") === "203",
      undefined, { timeout: 5000 });
    expect(await row()).toContain("refund200 ");
  });

  it.each(PLACEMENTS)("finds folded lines, leaving copy and scroll intact in %s", async placement => {
    const page = await open("files=short", placement);
    await page.getByRole("button", { name: "Collapse src/tiny.ts", exact: true }).click();
    await page.keyboard.press("Meta+f");
    const field = page.getByRole("textbox", { name: "Find in Changes" });
    await field.fill("6 = ", { timeout: 4000 });
    const count = page.locator("[data-find-count]");
    await expect.poll(() => count.innerText()).toBe("1 of 2");
    await page.keyboard.press("Enter");
    await expect.poll(() => count.innerText()).toBe("2 of 2");
    await page.getByRole("button", { name: "Collapse src/tiny.ts", exact: true }).waitFor();
    await settle(page);
    const marked = () => page.evaluate(() => CSS.highlights.get("zeros-find-current")?.size ?? 0);
    await expect.poll(marked).toBe(1);
    const line = await reveal(page, { path: "src/tiny.ts", line: 6 });
    // Drag across the mark, clear of the comment button by the first letter.
    await page.mouse.move(line.left + 6 * line.letter + 1, line.y);
    await page.mouse.down();
    await page.mouse.move(line.left + 21 * line.letter + 1, line.y, { steps: 6 });
    await page.mouse.up();
    const expected = (await text(page, "src/tiny.ts")).split("\n")[5];
    await expect.poll(() => painted(page)).toEqual([6, 6]);
    expect(await copy(page)).toBe(expected.slice(6, 21));
    // Select the whole rendered line, including every syntax span.
    await page.evaluate(() => {
      const mark = CSS.highlights.get("zeros-find-current")!.values().next().value!;
      const range = new Range();
      range.selectNodeContents(mark.startContainer.parentElement!.closest("[data-line]")!);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    });
    expect((await copy(page)).replace(/\n$/, "")).toBe(expected);
    const viewed = page.getByRole("checkbox", { name: "Viewed src/tiny.ts", exact: true });
    await viewed.locator("xpath=ancestor::label[1]").click();
    await expect.poll(() => viewed.isChecked()).toBe(true);
    await expect.poll(marked).toBe(1);
    if (placement === "local") {
      await page.mouse.move(line.left + 55, line.y);
      await page.locator("[data-utility-button]:visible").first().click({ timeout: 3000 });
      await expect.poll(() => page.locator("textarea:visible").count()).toBe(1);
      await expect.poll(marked).toBe(1);
    }
    await field.focus();
    await page.keyboard.press("Escape");
    await expect.poll(marked).toBe(0);
    expect(await page.getByRole("button", { name: "Collapse src/tiny.ts", exact: true }).count()).toBe(1);
    await page.evaluate(() => window.diffSelection.show(false));
    await page.keyboard.press("Meta+f");
    expect(await field.count()).toBe(0);
  });

  it("finds a removed line, follows expanded context and keeps the count across layouts", async () => {
    const page = await open("files=folds");
    await page.locator("[data-line]").first().click();
    await page.keyboard.press("Meta+f");
    const field = page.getByRole("textbox", { name: "Find in Changes" });
    await field.fill("cents * 20;");
    const count = page.locator("[data-find-count]");
    await expect.poll(() => count.innerText()).toBe("1 of 1");
    await expect.poll(() => page.evaluate(() => CSS.highlights.get("zeros-find-current")?.values().next().value
      ?.startContainer.parentElement?.closest<HTMLElement>("[data-line]")?.dataset.lineType)).toBe("change-deletion");
    await field.fill("export const");
    await expect.poll(() => count.innerText()).toBe("1 of 16");
    await page.evaluate(() => window.diffSelection.layout("split"));
    await expect.poll(() => page.locator("[data-deletions]").count()).toBeGreaterThan(0);
    await page.locator("[data-expand-button]").first().click();
    await expect.poll(() => count.innerText(), { timeout: 4000 }).toBe("17 of 32");
  });

  it("navigates inside a wrapped row and removes only the marks on Escape", async () => {
    const page = await open("files=wrapped");
    await page.locator("[data-line]").first().click();
    await page.keyboard.press("Meta+f");
    const field = page.getByRole("textbox", { name: "Find in Changes" });
    await field.fill("needle");
    await expect.poll(() => page.locator("[data-find-count]").innerText()).toBe("1 of 2");
    await page.keyboard.press("Enter");
    const top = () => page.evaluate(() => {
      const range = CSS.highlights.get("zeros-find-current")?.values().next().value;
      if (!range) return -1;
      const box = new Range();
      box.setStart(range.startContainer, range.startOffset);
      box.setEnd(range.endContainer, range.endOffset);
      return box.getBoundingClientRect().top;
    });
    await expect.poll(async () => { const y = await top(); return y > 130 && y < 780; }).toBe(true);
    await settle(page);
    const y = await top();
    await page.keyboard.press("Escape");
    await settle(page);
    expect(await top()).toBe(-1);
    const line = page.locator("[data-line]").filter({ hasText: "needle" }).last();
    const after = await line.evaluate(row => {
      const node = row.firstChild!.firstChild ?? row.firstChild!;
      const range = new Range();
      range.setStart(node, node.textContent!.lastIndexOf("needle"));
      range.setEnd(node, node.textContent!.lastIndexOf("needle") + 6);
      return range.getBoundingClientRect().top;
    });
    expect(Math.abs(after - y)).toBeLessThan(2);
  });
});
