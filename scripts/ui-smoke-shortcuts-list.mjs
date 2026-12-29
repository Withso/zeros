import { expect } from "@playwright/test";

/** Changes shortcuts in the ⌥⌘/ list of the Mac app with real presses, then runs what they belong to. */
export async function runShortcutsListSmoke({ page, check, harnessBase }) {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" }));
  await page.goto(`${harnessBase}/harness-command-palette.html`);
  const list = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  const search = list.getByRole("combobox");
  const palette = page.getByRole("dialog", { name: "Command palette", exact: true });
  const row = (id) => list.locator(`[data-shortcut-row="${id}"]`);
  const field = list.getByRole("group", { name: /^Press new keys/ });
  const button = (name) => list.getByRole("button", { name, exact: true });
  const lit = list.locator('[cmdk-item][data-selected="true"]');
  const height = (id) => row(id).evaluate((element) => element.offsetHeight);
  await expect(page.getByRole("button", { name: "Open commands", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Alt+Meta+Slash");
  await expect(search).toBeFocused();
  await expect(lit).toHaveCount(0);

  const resting = await height("command-palette");
  await row("command-palette").click();
  await expect(field).toBeFocused();
  expect(await height("command-palette")).toBe(resting);
  await page.keyboard.down("Control");
  await page.keyboard.down("Meta");
  await expect(field).toHaveText("⌃⌘");
  await page.keyboard.press("KeyY");
  await page.keyboard.up("Meta");
  await page.keyboard.up("Control");
  await expect(row("command-palette")).toContainText("Was ⌘K");
  await expect(row("command-palette")).toContainText("⌃⌘Y");
  await expect(search).toBeFocused();
  expect(await height("command-palette")).toBe(resting);
  check("a clicked row takes the next keys, keeps its height and gives the search field the keyboard back", true);

  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await page.keyboard.press("Meta+KeyK");
  await expect(palette).toHaveCount(0);
  await page.keyboard.press("Control+Meta+KeyY");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Control+Meta+KeyY");
  await expect(palette).toHaveCount(0);
  check("the new keys run the command and the old ones no longer do", true);

  await page.keyboard.press("Alt+Meta+Slash");
  await row("search-files").click();
  await page.keyboard.press("Shift+Meta+KeyO");
  await expect(list.getByRole("alert")).toHaveText("Already used by Open folder. Replace turns that one off.");
  await page.mouse.click(5, 5);
  await expect(field).toHaveCount(0);
  await expect(list).toBeVisible();
  await expect(search).toBeFocused();
  await expect(row("search-files")).toContainText("⌘P");
  await row("search-files").click();
  await page.keyboard.press("Shift+Meta+KeyO");
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);
  await expect(list).toBeVisible();
  check("a click beside the list and Escape end only the change that waits", true);

  await row("search-files").click();
  await page.keyboard.press("Shift+Meta+KeyO");
  await expect(list.getByRole("alert")).toBeVisible();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(row("search-files")).toContainText("⇧⌘O");
  await expect(row("open-folder")).toContainText("Off");
  await expect(list.getByText("Open folder has no keys now.", { exact: true }).first()).toBeVisible();
  await button("Undo").click();
  await expect(row("search-files")).toContainText("⌘P");
  await expect(row("open-folder")).toContainText("⇧⌘O");
  check("Replace, from the keyboard, turns the other shortcut off and Undo gives both their keys back", true);

  await row("send-feedback").click();
  await page.keyboard.press("Backspace");
  await expect(row("send-feedback")).toContainText("Was ⌥⌘F");
  await row("send-feedback").getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(row("send-feedback")).not.toContainText("Was");
  await row("command-palette").getByRole("button", { name: "Reset", exact: true }).click();
  await expect(row("command-palette")).toContainText("⌘K");
  await expect(row("command-palette")).not.toContainText("Was");
  check("Delete turns a shortcut off; Turn on and Reset bring the standard keys back", true);

  await button("Chats").click();
  await row("parent-session").getByRole("button", { name: /Command \]/ }).click();
  await expect(field).toBeFocused();
  await expect(row("parent-session")).toContainText("⌘[");
  await expect(row("parent-session")).not.toContainText("⌘]");
  expect(await height("parent-session")).toBe(resting);
  await page.keyboard.press("Control+Meta+KeyY");
  await expect(row("parent-session")).toContainText("Was ⌘]");
  await expect(row("parent-session")).toContainText("⌘[⌃⌘Y");
  await row("parent-session").getByRole("button", { name: "Reset", exact: true }).click();
  await expect(row("parent-session")).toContainText("⌘[⌘]");
  check("a row with two sets of keys changes the one that was clicked and keeps the other", true);

  await expect(button("Reset all")).toBeDisabled();
  await button("Workspace").click();
  for (const id of ["new-terminal", "close-terminal", "copy-link"]) {
    await row(id).click();
    await page.keyboard.press("Backspace");
    await expect(row(id)).toContainText("Off");
  }
  await button("Changed 3").click();
  await expect(list.locator("[data-shortcut-row]")).toHaveCount(3);
  const [, second, third] = await list.locator("[data-shortcut-row]").evaluateAll((rows) => rows.map((element) => element.dataset.shortcutRow));
  await row(second).getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(row(second)).toHaveCount(0);
  await expect(lit).toHaveAttribute("data-value", third);
  await button("Reset all").click();
  await expect(list.getByText("Nothing changed yet.", { exact: true })).toBeVisible();
  await expect(list.getByText("2 shortcuts reset", { exact: true }).first()).toBeVisible();
  await button("Undo").click();
  await expect(button("Changed 2")).toBeVisible();
  await expect(search).toBeFocused();
  await button("Reset all").click();
  await button("Chats").click();
  await expect(row("new-chat")).toContainText("In a terminal: New terminal");
  check("Changed lists what the person changed, and Reset all takes it back at once, with Undo", true);

  await row("previous-chat").hover();
  await expect(row("previous-chat")).toContainText("Shares its keys with the text cursor");
  await row("previous-chat").click();
  await expect(field).toHaveCount(0);
  await expect(search).toBeFocused();
  await search.fill("side");
  await expect(lit).toHaveAttribute("data-value", "previous-side-tab");
  await expect.poll(() => list.locator("[cmdk-list]").evaluate((element) => element.scrollTop)).toBe(0);
  await page.evaluate(() => window.paletteFixture.failShortcutSaves(true));
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Meta+KeyY");
  await expect(list.getByText("Couldn't save the shortcut.", { exact: true }).first()).toBeVisible();
  await expect(row("previous-side-tab")).toContainText("⌥⌘←");
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  check("a fixed row says why, a search starts at its best result, and a failed save changes nothing", true);

  await page.goto(`${harnessBase}/harness-command-palette.html?damaged-shortcuts`);
  await expect(page.getByRole("button", { name: "Open commands", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Alt+Meta+Slash");
  await expect(list.getByRole("alert")).toHaveText("Your shortcuts couldn't be read. The standard ones are on.");
  await button("Try again").click();
  await expect(list.getByText("They still couldn't be read.", { exact: true }).first()).toBeVisible();
  await button("Try again").click();
  await expect(list.getByRole("alert")).toHaveCount(0);
  await expect(search).toBeFocused();
  await row("search-files").click();
  await page.keyboard.down("Shift");
  await page.keyboard.down("Meta");
  await page.keyboard.up("Shift");
  await page.keyboard.up("Meta");
  await expect(list.getByRole("alert")).toHaveText("Zeros got only ⇧⌘. macOS or another app may use the rest.");
  await expect(button("Open System Settings")).toBeVisible();
  await page.keyboard.press("Control+Meta+KeyY");
  await expect(row("search-files")).toContainText("Was ⌘P");
  check("a damaged file is said and read again, and keys that never arrive are explained", true);
}
