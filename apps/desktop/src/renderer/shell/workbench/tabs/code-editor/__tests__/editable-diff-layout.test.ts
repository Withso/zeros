import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { PLACEMENTS, buildEditableDiffFixture, mountEditableDiff } from "./editable-diff-browser-fixture";

const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1};`);
const draft = [...lines.slice(0, 4), "line 5 changed;", ...lines.slice(5)].join("\n") + "\n";
const patch = [
  "diff --git a/file.ts b/file.ts",
  "--- a/file.ts",
  "+++ b/file.ts",
  "@@ -1,12 +1,12 @@",
  ...lines.slice(0, 4).map((line) => ` ${line}`),
  "-line 5;",
  "+line 5 changed;",
  ...lines.slice(5).map((line) => ` ${line}`),
  "",
].join("\n");

interface Fixture {
  value: string;
  diffStyle: "unified" | "split";
  created: { anchor: Record<string, unknown>; body: string }[];
  render: () => void;
}
/** The selection suite declares the shared global with only `value`. */
type FixtureWindow = { diffFixture: Fixture };

let browser: Browser;
let plain: string;
let split: string;
let reviewed: string;
beforeAll(async () => {
  [plain, split, reviewed] = await Promise.all([
    buildEditableDiffFixture(patch, draft),
    buildEditableDiffFixture(patch, draft, { diffStyle: "split" }),
    buildEditableDiffFixture(patch, draft, { diffStyle: "split", comments: true }),
  ]);
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => { await browser?.close(); });

const setLayout = (page: Page, diffStyle: Fixture["diffStyle"]) =>
  page.evaluate((diffStyle) => { (window as unknown as FixtureWindow).diffFixture.diffStyle = diffStyle; (window as unknown as FixtureWindow).diffFixture.render(); }, diffStyle);

/** A row of the new (editable) side, by its line number. */
const newSideRow = (page: Page, line: number) => page.evaluate((line) => {
  const root = [...document.querySelectorAll("*")].find((element) => element.shadowRoot)!.shadowRoot!;
  const row = root.querySelector(`[data-code]:not([data-deletions]) [data-line="${line}"]:not([data-line-type="change-deletion"])`)!;
  const { x, y, width, height } = row.getBoundingClientRect();
  return { x, y, width, height };
}, line);

const layout = (page: Page) => page.evaluate(() => {
  const root = [...document.querySelectorAll("*")].find((element) => element.shadowRoot)!.shadowRoot!;
  return {
    type: root.querySelector("[data-diff-type]")?.getAttribute("data-diff-type"),
    oldSideEditable: !!root.querySelector('[data-code][data-deletions] [contenteditable="true"]'),
    // The editor marks the content it attached to; a re-rendered layout is
    // not editable until then.
    newSideEditable: !!root.querySelector('[data-code]:not([data-deletions]) [data-content][contenteditable="true"]'),
  };
});

/** Click into a new-side row and wait until the editor owns the caret. */
async function focusNewSide(page: Page, line: number) {
  const row = await newSideRow(page, line);
  await page.mouse.click(row.x + 80, row.y + row.height / 2);
  await expect.poll(() => page.evaluate(() => {
    const root = [...document.querySelectorAll("*")].find((element) => element.shadowRoot)!.shadowRoot!;
    return root.activeElement?.getAttribute("contenteditable");
  })).toBe("true");
  await page.locator("[data-editor-overlay] [data-caret]").waitFor({ state: "attached" });
  return row;
}

const utilityButton = (page: Page) => page.evaluate(() => {
  const root = [...document.querySelectorAll("*")].find((element) => element.shadowRoot)!.shadowRoot!;
  const button = root.querySelector<HTMLElement>("[data-utility-button]");
  if (!button || !button.getClientRects().length) return null;
  const { x, y, width, height } = button.getBoundingClientRect();
  return { x: x + width / 2, y: y + height / 2 };
});

describe.each(PLACEMENTS)("editable diff layout (%s)", (_placement, cwd) => {
  it("follows a switch to split layout and edits there", async () => {
    const page = await browser.newPage();
    try {
      await mountEditableDiff(page, plain, cwd);
      await expect.poll(() => layout(page)).toEqual({ type: "single", oldSideEditable: false, newSideEditable: true });
      await setLayout(page, "split");
      await expect.poll(() => layout(page)).toEqual({ type: "split", oldSideEditable: false, newSideEditable: true });
      await focusNewSide(page, 6);
      await page.keyboard.insertText("X");
      await expect.poll(() => page.evaluate(() => (window as unknown as FixtureWindow).diffFixture.value)).toContain("\nline 6;X\n");
    } finally { await page.close(); }
  });

  it("edits the new side in split layout and keeps the draft when switching back", async () => {
    const page = await browser.newPage();
    try {
      await mountEditableDiff(page, split, cwd);
      await expect.poll(() => layout(page)).toEqual({ type: "split", oldSideEditable: false, newSideEditable: true });
      await focusNewSide(page, 6);
      await page.keyboard.insertText("X");
      await expect.poll(() => page.evaluate(() => (window as unknown as FixtureWindow).diffFixture.value)).toContain("\nline 6;X\n");
      await setLayout(page, "unified");
      await expect.poll(() => layout(page)).toEqual({ type: "single", oldSideEditable: false, newSideEditable: true });
      expect(await page.evaluate(() => (window as unknown as FixtureWindow).diffFixture.value)).toContain("\nline 6;X\n");
    } finally { await page.close(); }
  });

  it("offers no comment + where review is unavailable", async () => {
    const page = await browser.newPage();
    try {
      await mountEditableDiff(page, plain, cwd);
      const row = await newSideRow(page, 6);
      await page.mouse.move(row.x + 20, row.y + row.height / 2);
      await page.mouse.move(row.x + 24, row.y + row.height / 2);
      expect(await utilityButton(page)).toBeNull();
    } finally { await page.close(); }
  });

  it("comments from the gutter + on the edited draft, in split layout", async () => {
    const page = await browser.newPage();
    try {
      await mountEditableDiff(page, reviewed, cwd);
      // about:blank is not a secure context; the app's renderer is.
      await page.evaluate(() => {
        if (!crypto.randomUUID) Object.assign(crypto, { randomUUID: () => "00000000-0000-4000-8000-000000000001" });
      });
      await expect.poll(() => layout(page)).toEqual({ type: "split", oldSideEditable: false, newSideEditable: true });
      const row = await focusNewSide(page, 6);
      await page.keyboard.insertText("X");
      await expect.poll(() => page.evaluate(() => (window as unknown as FixtureWindow).diffFixture.value)).toContain("\nline 6;X\n");
      await page.mouse.move(row.x + 20, row.y + row.height / 2);
      await page.mouse.move(row.x + 24, row.y + row.height / 2);
      await expect.poll(() => utilityButton(page)).not.toBeNull();
      const button = (await utilityButton(page))!;
      await page.mouse.click(button.x, button.y);
      await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");
      const before = await page.evaluate(() => (window as unknown as FixtureWindow).diffFixture.value);
      await page.keyboard.type("Looks good");
      expect(await page.evaluate(() => (window as unknown as FixtureWindow).diffFixture.value)).toBe(before);
      await page.keyboard.press("Control+Enter");
      await expect.poll(() => page.evaluate(() => (window as unknown as FixtureWindow).diffFixture.created)).toEqual([{
        anchor: expect.objectContaining({ path: "file.ts", side: "new", startLine: 6, endLine: 6, context: "line 6;X" }),
        body: "Looks good",
      }]);
    } finally { await page.close(); }
  });
});
