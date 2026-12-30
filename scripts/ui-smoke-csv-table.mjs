/* global window, navigator */
import { expect } from "@playwright/test";

const HEADER = ["day", "city", "note", "count"];
const rowOf = (index) => [`2026-01-${String((index % 28) + 1).padStart(2, "0")}`, "Rome, Italy", `/a/longer/address/number-${index}`, String(index)];
const csv = (rows) => rows.map((row) => row.map((cell) => (cell.includes(",") ? `"${cell}"` : cell)).join(",")).join("\n");
const ROWS = [HEADER, ...Array.from({ length: 5_000 }, (_, index) => rowOf(index + 1))];
const copyOf = (rows) => rows.map((row) => row.join("\t")).join("\n");

/** A CSV file as a table, with real layout: what is drawn, selected and copied, and what stays when the file changes. */
export async function runCsvTableSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const table = page.getByRole("table").filter({ visible: true });
  const cell = (row, column) => table.locator(`[data-csv-row="${row}"][data-csv-column="${column}"]`);
  const edge = (column) => table.getByRole("separator", { name: "Resize column" }).nth(column);
  const scroll = (top, left = 0) => table.evaluate((view, at) => { [view.scrollTop, view.scrollLeft] = at; }, [top, left]);
  const position = () => table.evaluate((view) => [view.scrollTop, view.scrollLeft]);
  const width = (column) => cell(0, column).evaluate((node) => node.offsetWidth);
  const write = (path, text) => page.evaluate(([file, content]) => window.__fileEditor.external(file, content), [path, text]);
  const open = (path) => page.evaluate((file) => window.__fileEditor.open(file), path);
  const copied = async () => {
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await page.keyboard.press("ControlOrMeta+c");
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const drag = async (from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 6 });
  };
  const left = async (target) => target.boundingBox().then((box) => ({ x: box.x + 9, y: box.y + 14 }));
  const right = async (target) => target.boundingBox().then((box) => ({ x: box.x + box.width - 2, y: box.y + 14 }));

  for (const owner of ["personal", "organization", "cloud"]) {
    await page.goto(`${harnessBase}/harness-file-editor.html?owner=${owner}&reset`);
    await expect(page.locator(".cm-content:visible")).toBeVisible();
    await write("data/visits.csv", csv(ROWS));
    await open("data/visits.csv");
    await expect(cell(1, 1)).toHaveText("Rome, Italy");
    check(`${owner}: a CSV file opens as a table and draws only the rows in view`, await table.locator("[data-csv-row]").count() < 300);

    // Screen readers count the cells of a row to find the header of each.
    const headers = await table.evaluate((view) => {
      const [titles, ...rows] = [...view.querySelectorAll("[role=row]")].map((row) => [...row.querySelectorAll("[role=columnheader], [role=rowheader], [role=cell]")]);
      const at = (node) => node.getAttribute("aria-colindex");
      return rows.slice(0, 3).map((row) => row.slice(1).map((node, index) => [titles[index + 1].textContent, at(titles[index + 1]) === at(node), node.dataset.csvColumn].join()));
    });
    expect(headers).toEqual(Array(3).fill(HEADER.map((name, index) => `${name},true,${index}`)));
    check(`${owner}: each value has the header above it, for screen readers too`, true);

    await scroll(29 * 3_000);
    await expect(cell(3_001, 3)).toBeInViewport();
    const [header, view] = await Promise.all([cell(0, 0).boundingBox(), table.boundingBox()]);
    check(`${owner}: the header stays on top far down`, Math.abs(header.y - view.y) <= 1);

    // A selection keeps its cells when they scroll away, and copies with tabs.
    await drag(await left(cell(3_005, 1)), await right(cell(3_007, 2)));
    await page.mouse.up();
    await scroll(0);
    await expect(cell(1, 0)).toBeInViewport();
    expect(await copied()).toBe(["", ...ROWS[3_005].slice(1)].join("\t") + "\n" + copyOf([ROWS[3_006], ROWS[3_007].slice(0, 3)]));
    // The header is the first row: a drag onto it selects what lies below it, not all rows above.
    await scroll(29 * 100);
    await expect(cell(108, 1)).toBeInViewport();
    await drag(await left(cell(108, 1)), await left(cell(0, 0)));
    const upTo = (await copied()).split("\n").length;
    await page.mouse.up();
    check(`${owner}: dragging up over the header selects no more than the rows passed`, upTo > 5 && upTo < 30, upTo);
    await page.keyboard.press("ControlOrMeta+a");
    expect((await copied()) === copyOf(ROWS)).toBe(true);
    // A double click beside the text selects nothing, and copying nothing keeps what was copied before.
    await cell(108, 0).dblclick({ position: { x: (await width(0)) - 3, y: 14 } });
    await page.evaluate(() => navigator.clipboard.writeText("before"));
    await page.keyboard.press("ControlOrMeta+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("before");
    check(`${owner}: a selection copies its cells with tabs, and Select All copies rows that aren't drawn`, true);

    await cell(108, 1).click();
    await page.keyboard.press("Home");
    await expect.poll(async () => (await position())[0]).toBe(0);
    await page.keyboard.press("PageDown");
    await expect.poll(async () => (await position())[0]).toBeGreaterThan(300);
    await page.keyboard.press("End");
    await expect(cell(5_000, 3)).toBeInViewport();
    check(`${owner}: the keyboard scrolls the table`, true);

    // Widths and place stay when the file changes and after a look at its text.
    const before = await width(2);
    const handle = await edge(2).boundingBox();
    await drag({ x: handle.x + 4, y: handle.y + 14 }, { x: handle.x + 404, y: handle.y + 14 });
    await page.mouse.up();
    expect(await width(2)).toBe(before + 400);
    await scroll(29 * 50, 120);
    await write("data/visits.csv", csv([...ROWS, rowOf(5_001)]));
    await expect(table).toHaveAttribute("aria-rowcount", "5002");
    expect([await width(2), ...(await position())]).toEqual([before + 400, 29 * 50, 120]);
    await page.getByRole("button", { name: "Show code" }).filter({ visible: true }).click();
    await expect(table).toHaveCount(0);
    await page.getByRole("button", { name: "Show preview" }).filter({ visible: true }).click();
    await expect(table).toBeVisible();
    expect([await width(2), ...(await position())]).toEqual([before + 400, 29 * 50, 120]);
    await edge(2).dblclick();
    expect(await width(2)).toBeLessThan(before + 400);
    check(`${owner}: column widths and the place in the file stay when it changes and after a look at its text`, true);

    // The text editor stays alive behind the table and behind Markdown. Nobody sees it, so it draws a few lines.
    for (const [path, view] of [["data/visits.csv", table], ["docs/long.md", page.getByRole("heading", { name: "Long" }).filter({ visible: true })]]) {
      const text = path.endsWith(".md") ? "# Long\n\n" + "word\n".repeat(5_000) : csv(ROWS);
      await write(path, text);
      await open(path);
      await expect(view).toBeVisible();
      await write(path, `${text}\n${path.endsWith(".md") ? "the end" : csv([rowOf(5_001)])}\n`);
      const editors = page.locator(".cm-content", { hasText: path.endsWith(".md") ? "# Long" : HEADER.join() });
      await expect.poll(() => editors.evaluateAll((all) => all.map((editor) => editor.closest(".cm-editor").querySelectorAll(".cm-line").length))).toEqual([expect.any(Number)]);
      await page.waitForTimeout(300);
      expect(await editors.evaluate((editor) => editor.querySelectorAll(".cm-line").length)).toBeLessThan(500);
    }
    check(`${owner}: a file that changes behind its preview draws no text nobody sees`, true);

    // A first line that names the separator is no row, and the rows keep their numbers in the file.
    await write("data/named.csv", "sep=;\nname;price\nmilk;1,15\n");
    await open("data/named.csv");
    await expect(cell(0, 0)).toHaveText("name");
    await expect(table.getByRole("rowheader")).toHaveText(["3"]);

    // A cell shows its first line, and all of it in a tooltip.
    await write("data/notes.csv", 'name,note\nfirst,"one line\nanother line"\nsecond,"<b>plain</b>"\n');
    await open("data/notes.csv");
    await expect(cell(1, 1)).toHaveText("one line");
    await expect(cell(2, 1)).toHaveText("<b>plain</b>");
    await cell(1, 1).hover();
    await expect(page.getByRole("tooltip")).toHaveText("one line\nanother line");
    check(`${owner}: a tooltip shows the text a cell can't`, true);

    // Text a table can't show is text again, with the reason above it.
    await write("data/notes.csv", 'name,note\nfirst,"one line\n');
    await expect(page.getByText("Shown as text. The quotes in line 2 don't match.")).toBeVisible();
    await expect(page.locator(".cm-content:visible")).toContainText("name,note");
    check(`${owner}: a file with an open quote is shown as text and says where`, await table.count() === 0);
  }
  expect(errors).toEqual([]);
}
