import { expect } from "@playwright/test";

const MOD = "Meta";

/** The highlighted text of a terminal, each with the row it is on. */
function highlights(page) {
  return page.evaluate(() =>
    Object.fromEntries(
      ["match", "current"].map((name) => [
        name === "match" ? "others" : "current",
        [...(CSS.highlights.get(`zeros-find-${name}`) ?? [])].map((mark) => {
          const range = document.createRange();
          range.setStart(mark.startContainer, mark.startOffset);
          range.setEnd(mark.endContainer, mark.endOffset);
          const row = mark.startContainer.parentElement?.closest(".xterm-rows > div");
          return { text: range.toString(), row: row?.textContent.trimEnd() ?? null };
        }),
      ]),
    ),
  );
}

const lines = (count, line) => Array.from({ length: count }, (_, i) => line(i)).join("\r\n") + "\r\n";

async function openTerminal(page, query) {
  const base = new URL(page.url()).origin;
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-terminal-workbench.html${query}`);
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: "networkidle" });
  await expect.poll(() => page.evaluate(() => window.__zerosTerminalSmoke.sessions().length)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "New File, Browser, or Terminal tab" }).click();
  await page.getByRole("option", { name: "Terminal", exact: true }).click();
  const terminal = page.locator("[data-terminal-workbench] [data-terminal-session]:not([inert])");
  await expect(terminal).toContainText("Ready");
  const id = await terminal.getAttribute("data-terminal-session");
  return {
    terminal,
    output: (data) => page.evaluate(([id, data]) => window.__zerosTerminalSmoke.output(id, data), [id, data]),
    typed: () =>
      page.evaluate(
        (id) =>
          window.__zerosTerminalSmoke.messages
            .filter((m) => m.type === "PTY_WRITE" && m.sessionId === id)
            .map((m) => m.data)
            .join(""),
        id,
      ),
  };
}

/** ⌘F in every kind of terminal and script log, pressed while xterm holds focus. */
export async function runTerminalFindSmoke({ page, check }) {
  const bar = page.getByRole("search", { name: "Find in terminal" });
  const field = bar.getByRole("textbox");
  const count = bar.locator("[data-find-count]:visible");
  const current = async () => (await highlights(page)).current;
  const popover = page.getByRole("button", { name: /Add to chat/ });
  await page.setViewportSize({ width: 1100, height: 800 });

  for (const [owner, query] of [["Local", ""], ["organization Local", "?organization-local"], ["Cloud", "?cloud"]]) {
    const { terminal, output, typed } = await openTerminal(page, query);
    await output(lines(400, (i) => (i % 100 === 50 ? `row ${i} Needle [a-z]` : `row ${i}`)));
    await expect(terminal).toContainText("row 399");
    await terminal.locator(".xterm").click();
    await page.keyboard.press("Control+f");
    await expect(bar).toHaveCount(0);
    expect(await typed()).toBe("\x06");
    await page.keyboard.press(`${MOD}+f`);
    await expect(field).toBeFocused();
    await page.keyboard.type("needle [a-z]");
    await expect(count).toHaveText("4 of 4");
    await expect.poll(current).toEqual([{ text: "Needle [a-z]", row: "row 350 Needle [a-z]" }]);
    await page.keyboard.press("Enter");
    await expect(count).toHaveText("1 of 4");
    await expect.poll(current).toEqual([{ text: "Needle [a-z]", row: "row 50 Needle [a-z]" }]);
    await page.keyboard.press(`${MOD}+Shift+g`);
    await expect(count).toHaveText("4 of 4");
    await page.keyboard.press("Escape");
    await expect(bar).toHaveCount(0);
    await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
    expect(await highlights(page)).toEqual({ others: [], current: [] });
    await page.keyboard.type("ls");
    await expect.poll(typed).toBe("\x06ls");
    check(`⌘F finds, steps and gives the keys back in ${owner} terminals; ⌃F reaches the shell`, true);
  }

  const { terminal, output } = await openTerminal(page, "");
  const firstRow = () => terminal.locator(".xterm-rows > div").first().textContent();
  await output(lines(300, (i) => `row ${i}${i % 40 ? "" : " needle"}`));
  await expect(terminal).toContainText("row 299");
  await terminal.locator(".xterm").click();
  await page.keyboard.press(`${MOD}+f`);
  await page.keyboard.type("needle");
  await expect(count).toHaveText("8 of 8");
  const held = await firstRow();
  const place = await current();
  await output(lines(200, (i) => `late ${i} needle`));
  await expect(count).toHaveText("8 of 208");
  expect(await firstRow()).toBe(held);
  expect(await current()).toEqual(place);
  await output(lines(20_000, (i) => `flood ${i} needle`));
  await expect(count).toHaveText(/of 1,000\+$/);
  await expect.poll(async () => (await current())[0]?.row).toMatch(/^flood \d+ needle$/);
  const drawn = await highlights(page);
  expect([...drawn.others, ...drawn.current].filter((mark) => mark.text !== "needle")).toEqual([]);
  check("output keeps the view and the current match, and trimming never leaves a mark on other text", true);

  await terminal.locator(".xterm").click();
  await page.keyboard.press("End");
  await output(lines(60, (i) => `result ${i}`));
  await expect(terminal).toContainText("result 59");
  check("typing in the terminal follows its output while the bar is open", true);
  await field.click();

  // A watcher that erases its screen, then a full-screen program.
  await output("\x1b[H\x1b[2Jneedle one\r\ntwo\r\nneedle three\r\n");
  await output("\x1b[?1049h\x1b[Hfull needle screen");
  await expect(count).toHaveText("1 of 1");
  await expect.poll(current).toEqual([{ text: "needle", row: "full needle screen" }]);
  await output("\x1b[?1049l");
  await expect(count).toHaveText(/1,000\+$/);
  check("the find bar follows a program to its own screen and back", true);

  await page.keyboard.press("Escape");
  const wrapped = "\x1bc" + "x".repeat(150) + " a needle " + "y".repeat(200) + "\r\n";
  await output(wrapped);
  await page.keyboard.press(`${MOD}+f`);
  await page.keyboard.type("needle");
  for (const width of [700, 560, 480, 340, 900, 1100]) {
    await page.setViewportSize({ width, height: 800 });
    // Hidden in the narrowest one, where the field needs the room.
    await expect(bar.locator("[data-find-count]")).toHaveText("1 of 1");
    await expect(count).toHaveCount(width > 400 ? 1 : 0);
    await expect.poll(async () => (await current()).map((mark) => mark.text).join("")).toBe("needle");
    const [inner, outer] = [await bar.boundingBox(), await terminal.boundingBox()];
    expect(inner.x).toBeGreaterThan(outer.x);
    expect(inner.x + inner.width).toBeLessThan(outer.x + outer.width);
    const close = await bar.getByRole("button", { name: "Close find" }).boundingBox();
    expect(close.x + close.width).toBeLessThan(inner.x + inner.width);
  }
  check("a wrapped match and the bar follow the width of the terminal", true);

  await output("\x1bc" + lines(400, (i) => (i % 20 === 2 ? `needle ${i}` : `line ${i}`)));
  await expect(count).toHaveText("20 of 20");
  for (const back of [0, 4]) {
    for (let i = 0; i < back; i++) await page.keyboard.press("Shift+Enter");
    const row = `needle ${382 - back * 20}`;
    for (const [width, height] of [[1100, 420], [620, 800], [1100, 460], [1100, 800]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(async () => (await current()).map((mark) => mark.row)).toEqual([row]);
      await expect(terminal.locator(".xterm-rows")).toContainText(row);
    }
  }
  check("a resize keeps the current match on screen", true);

  await output("\x1bc" + `one\r\n${" ".repeat(70)}needle\r\nlast needle\r\n`);
  await expect(count).toHaveText("2 of 2");
  await page.keyboard.press("Shift+Enter");
  await expect(count).toHaveText("1 of 2");
  const overlaps = () => page.evaluate(() => {
    const [mark] = CSS.highlights.get("zeros-find-current") ?? [];
    if (!mark) return null;
    const range = document.createRange();
    range.setStart(mark.startContainer, mark.startOffset);
    range.setEnd(mark.endContainer, mark.endOffset);
    const [a, b] = [range.getBoundingClientRect(), document.querySelector("[data-find-bar]").getBoundingClientRect()];
    return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
  });
  await expect.poll(overlaps).toBe(false);
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await bar.boundingBox()).y - (await terminal.boundingBox()).y).toBeLessThan(20);
  await bar.getByRole("button", { name: "Next match" }).hover();
  for (const place of ["1 of 2", "2 of 2", "1 of 2"]) {
    await page.mouse.down();
    await page.mouse.up();
    await expect(count).toHaveText(place);
  }
  expect(await overlaps()).toBe(true);
  await page.mouse.move(20, 700);
  await expect.poll(overlaps).toBe(false);
  await expect(field).toBeFocused();
  check("the bar moves aside for a match it would hide, and not from under the mouse", true);

  await output(wrapped);
  const word = { position: { x: 20, y: 24 } };
  await page.keyboard.press("Escape");
  await terminal.locator(".xterm").dblclick(word);
  await expect(popover).toBeVisible();
  await page.keyboard.press(`${MOD}+f`);
  await expect(popover).toHaveCount(0);
  await page.keyboard.type("needle");
  await terminal.locator(".xterm").dblclick(word);
  await page.keyboard.press(`${MOD}+g`);
  await expect(count).toHaveText("1 of 1");
  await expect(popover).toHaveCount(0);
  await page.keyboard.press(`${MOD}+f`);
  await expect(field).toBeFocused();
  expect(await field.evaluate((input) => [input.selectionStart, input.selectionEnd])).toEqual([0, 6]);
  const sessions = () => page.evaluate(() => window.__zerosTerminalSmoke.sessions().length);
  const before = await sessions();
  await page.keyboard.press(`${MOD}+t`);
  await page.keyboard.press(`${MOD}+w`);
  await expect(bar).toHaveCount(0);
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  expect(await sessions()).toBe(before);
  check("⌘W closes only the bar, ⌘T opens no terminal, and no Add to chat shows over it", true);

  await page.keyboard.press(`${MOD}+f`);
  await page.keyboard.type("needle");
  await page.getByRole("button", { name: "Workspace B", exact: true }).click();
  await expect(bar).toHaveCount(0);
  expect(await highlights(page)).toEqual({ others: [], current: [] });
  await page.getByRole("button", { name: "Workspace A", exact: true }).click();
  await expect(terminal).toBeVisible();
  await expect(bar).toHaveCount(0);
  await page.getByRole("button", { name: "Move terminal to bottom panel" }).click();
  const docked = page.locator("[data-terminal-panel] [data-terminal-session]:not([inert])");
  await docked.locator(".xterm").click();
  await page.keyboard.press(`${MOD}+f`);
  await page.keyboard.type("needle");
  await expect(count).toHaveText("1 of 1");
  await page.keyboard.press("Escape");
  await expect(docked.locator(".xterm-helper-textarea")).toBeFocused();
  check("a hidden terminal drops its find bar, and the bottom panel has one too", true);

  const setup = (log) =>
    page.evaluate((log) => window.__zerosTerminalSmoke.setupSnapshot("ws_terminal_a", "running", log), log);
  await page.getByRole("tablist", { name: "Workspace panels" }).getByRole("tab", { name: "Setup", exact: true }).click();
  await setup(lines(80, (i) => `step ${i}${i % 20 ? "" : " fetched"}`));
  const log = page.locator("[data-terminal-workbench] .xterm:visible");
  await expect(log).toContainText("step 79");
  // The click on the tab left the cursor there.
  await page.keyboard.press(`${MOD}+f`);
  await expect(field).toBeFocused();
  await page.keyboard.type("FETCHED");
  await expect(count).toHaveText("4 of 4");
  await setup(lines(100, (i) => `step ${i}${i % 20 ? "" : " fetched"}`));
  await expect(count).toHaveText("4 of 5");
  await expect.poll(current).toEqual([{ text: "fetched", row: "step 60 fetched" }]);
  await setup("");
  await expect(count).toHaveText("No matches");
  await expect(field).toBeFocused();
  await setup("another run\r\nfetched once\r\n");
  await expect(count).toHaveText("1 of 1");
  await page.keyboard.press("Escape");
  await expect(log.locator(".xterm-helper-textarea")).toBeFocused();
  check("⌘F from its own tab searches a setup log as it grows and when another run replaces it", true);
}
