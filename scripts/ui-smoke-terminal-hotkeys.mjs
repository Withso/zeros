import { expect } from "@playwright/test";

const FOCUSED_XTERM = (scope) =>
  document.activeElement?.classList.contains("xterm-helper-textarea") === true &&
  document.activeElement.closest(scope) !== null;

function focusIn(page, scope) {
  return page.evaluate(FOCUSED_XTERM, scope);
}

function kills(page) {
  return page.evaluate(
    () => window.__zerosTerminalSmoke.messages.filter((m) => m.type === "PTY_KILL").length,
  );
}

/** ⌘K in a terminal clears it; anywhere else it opens the command palette. */
async function checkClear({ page, check, main }) {
  const palette = page.locator("[data-command-palette]");
  const rows = main.locator(".xterm-rows");
  const shown = async () => (await rows.innerText()).replace(/\u00a0/g, " ").trim();
  const id = await page.evaluate(() => {
    const { state } = window.__zerosTerminalSmoke;
    return state().tabs.find((tab) => tab.id === state().activeId)?.terminalId;
  });
  const print = (data) =>
    page.evaluate(([id, data]) => window.__zerosTerminalSmoke.output(id, data), [id, data]);
  await print(Array.from({ length: 200 }, (_, line) => `old ${line}\r\n`).join("") + "$ git st");
  await expect.poll(shown).toContain("$ git st");
  await page.keyboard.press("Shift+PageUp");
  await expect.poll(shown).not.toContain("$ git st");

  await page.keyboard.press("Meta+k");
  await expect.poll(shown).toBe("$ git st");
  await page.keyboard.press("Shift+PageUp");
  const cleared = await page.evaluate(
    (id) => window.__zerosTerminalSmoke.messages.filter((m) => m.type === "PTY_WRITE" && m.sessionId === id && m.clear).length,
    id,
  );
  check(
    "⌘K in a terminal leaves only the line being typed, and tells the machine",
    (await shown()) === "$ git st" && cleared === 1 && (await palette.count()) === 0 &&
      (await focusIn(page, "[data-terminal-workbench]")),
  );
  await print("atus\r\n" + Array.from({ length: 200 }, (_, line) => `new ${line}\r\n`).join("") + "$ ");
  await expect.poll(shown).toContain("new 199");
  check("a cleared terminal follows new output", true);

  await page.getByRole("button", { name: "New File, Browser, or Terminal tab" }).focus();
  await page.keyboard.press("Meta+k");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Meta+k");
  await expect(palette).toHaveCount(0);
  check("⌘K outside a terminal opens and closes the command palette", (await shown()).includes("new 199"));
  await main.locator(".xterm").click();
  await expect.poll(() => focusIn(page, "[data-terminal-workbench]")).toBe(true);
}

/** ⌃`, ⌘J, ⇧⌘1–9, ⌘K, and ⌘W/⌘T inside workbench terminals, pressed while
 * xterm holds focus, in the main tab area and the bottom panel. */
export async function runTerminalHotkeysSmoke({ page, check }) {
  const base = new URL(page.url()).origin;
  await page.goto(`${base}/apps/desktop/src/renderer/harnesses/harness-terminal-workbench.html`);
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: "networkidle" });
  const main = page.locator("[data-terminal-workbench]");
  const panel = page.locator("[data-terminal-panel]");
  const workbenchTabs = page.getByRole("tablist", { name: "Workspace panels" });
  const panelTabs = panel.getByRole("tab");
  const shells = () =>
    page.evaluate(
      () =>
        window.__zerosTerminalSmoke
          .sessions()
          .filter((s) => !s.id.startsWith("run:") && !s.id.startsWith("pty-setup-")).length,
    );
  await expect.poll(shells).toBeGreaterThan(0);

  await page.getByRole("button", { name: "New File, Browser, or Terminal tab" }).click();
  await page.getByRole("option", { name: "Terminal", exact: true }).click();
  await expect(main.locator(".xterm-helper-textarea")).toBeVisible();
  // Leave one shell so the panel's last-shell rule is exercised below.
  const others = await page.evaluate(() => {
    const fixture = window.__zerosTerminalSmoke;
    const state = fixture.state();
    const keep = state.tabs.find((tab) => tab.id === state.activeId)?.terminalId;
    return fixture
      .sessions()
      .filter((s) => !s.id.startsWith("run:") && !s.id.startsWith("pty-setup-") && s.id !== keep)
      .map((s) => s.title);
  });
  for (const title of others)
    await main.getByRole("button", { name: `Close ${title}`, exact: true }).click({ force: true });
  await expect.poll(shells).toBe(1);
  await main.locator(".xterm").click();
  await expect.poll(() => focusIn(page, "[data-terminal-workbench]")).toBe(true);

  await checkClear({ page, check, main });

  const shellsBefore = await shells();
  const terminalTabsBefore = await workbenchTabs.getByRole("tab").count();
  await page.keyboard.press("Meta+t");
  await expect.poll(shells).toBe(shellsBefore + 1);
  await expect(workbenchTabs.getByRole("tab")).toHaveCount(terminalTabsBefore + 1);
  await expect.poll(() => focusIn(page, "[data-terminal-workbench]")).toBe(true);
  check("⌘T in a terminal tab opens a new terminal tab with focus", true);

  const killsBefore = await kills(page);
  await page.keyboard.press("Meta+w");
  await expect(workbenchTabs.getByRole("tab")).toHaveCount(terminalTabsBefore);
  await expect.poll(shells).toBe(shellsBefore);
  check("⌘W in a terminal tab closes that terminal only", (await kills(page)) === killsBefore + 1);

  // Dock the remaining terminal into the bottom panel.
  await main.getByRole("button", { name: "Move terminal to bottom panel" }).click();
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute("aria-expanded", "true");

  await page.getByRole("button", { name: "New File, Browser, or Terminal tab" }).focus();
  await page.keyboard.press("Control+Backquote");
  await expect.poll(() => focusIn(page, "[data-terminal-panel]")).toBe(true);
  check("⌃` focuses the bottom panel terminal", true);

  await page.keyboard.press("Meta+j");
  await expect(panel).toHaveAttribute("aria-expanded", "false");
  check("⌘J collapses the panel from inside xterm", !(await focusIn(page, "[data-terminal-panel]")));
  await page.keyboard.press("Meta+j");
  await expect(panel).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => focusIn(page, "[data-terminal-panel]")).toBe(true);
  check("⌘J reopens the panel and focuses its terminal", true);

  const panelTabsBefore = await panelTabs.count();
  await page.keyboard.press("Meta+t");
  await expect(panelTabs).toHaveCount(panelTabsBefore + 1);
  await expect(panelTabs.last()).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => focusIn(page, "[data-terminal-panel]")).toBe(true);
  check("⌘T in the panel opens a new panel terminal with focus", true);

  await page.keyboard.press(`Meta+Shift+Digit${panelTabsBefore}`);
  await expect(panelTabs.nth(panelTabsBefore - 1)).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => focusIn(page, "[data-terminal-panel]")).toBe(true);
  await page.keyboard.press("Meta+j");
  await expect(panel).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press(`Meta+Shift+Digit${panelTabsBefore + 1}`);
  await expect(panel).toHaveAttribute("aria-expanded", "true");
  await expect(panelTabs.last()).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => focusIn(page, "[data-terminal-panel]")).toBe(true);
  check("⇧⌘N selects and focuses panel tab N, expanding the panel", true);

  const panelKills = await kills(page);
  await page.keyboard.press("Meta+w");
  await expect(panelTabs).toHaveCount(panelTabsBefore);
  await expect.poll(() => kills(page)).toBe(panelKills + 1);
  await expect.poll(() => focusIn(page, "[data-terminal-panel]")).toBe(true);
  check("⌘W in the panel closes that terminal and focuses the next", true);

  await page.keyboard.press("Meta+w");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  check(
    "⌘W keeps the panel's last shell",
    (await panelTabs.count()) === panelTabsBefore && (await kills(page)) === panelKills + 1,
  );
}
