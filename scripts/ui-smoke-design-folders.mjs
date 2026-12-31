import { expect } from "@playwright/test";

// The folder menu of the new Design tab: a new
// folder, another name for one, hiding one and showing it again.
// DESIGN_FOLDERS_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const FIRST = "North One - Design";

export async function runDesignFoldersSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const shot = async (name) => {
    if (process.env.DESIGN_FOLDERS_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_FOLDERS_SHOTS}/${name}.png` });
  };
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?layoutGestures&${query}&panelClosed`, { waitUntil: "networkidle" });
    await page.locator("[data-design-frame]").first().waitFor({ timeout: 30_000 });
  };
  const trigger = page.locator("[data-design-directory-trigger]");
  const lines = page.getByRole("menuitem");
  const line = (name) => page.getByRole("menuitem", { name, exact: true });
  const empty = page.getByText("This page is empty");
  const toast = (text) => page.locator("[data-sonner-toast]").filter({ hasText: text });
  const state = () => page.evaluate(() => window.__zerosHarnessDirectories.state());
  const asked = () => page.evaluate(() => window.__zerosHarnessDirectories.changes.at(-1));
  const count = () => page.evaluate(() => window.__zerosHarnessDirectories.changes.length);
  const refuse = (reason) => page.evaluate((why) => window.__zerosHarnessDirectories.refuse(why), reason);
  const choose = async (name) => {
    await trigger.click();
    await line(name).click();
  };

  await open("newDesignTab&folders&palette");
  await trigger.click();
  await expect(line("New folder…")).toBeVisible();
  expect(await lines.allInnerTexts()).toEqual([FIRST, "Playground", "New folder…", "Rename folder…", "Hide folder", "Hidden folders"]);
  check("the folder menu ends with what can be done with folders", true);
  await shot("1-menu");

  const field = page.getByRole("textbox", { name: "Name of the new Design folder" });
  await line("New folder…").click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(`${FIRST} 2`);
  check("a new folder gets its name in the header, with a free one proposed and marked",
    await field.evaluate((input) => input.selectionStart === 0 && input.selectionEnd === input.value.length));
  await shot("2-new");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  check("Escape makes nothing and gives the menu its focus back", await count() === 0);
  await choose("New folder…");
  await expect(field).toBeFocused();
  await page.locator("[data-design-canvas-viewport]").click({ position: { x: 640, y: 600 } });
  await expect(field).toHaveCount(0);
  check("a click beside the untouched name makes nothing either", await count() === 0);

  await choose("New folder…");
  await expect(field).toBeFocused();
  await page.keyboard.type("Shop");
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveText("Shop");
  await expect(empty).toBeVisible();
  await expect(trigger).toBeFocused();
  check("the new folder is open, with an empty page", (await state()).active === "Shop");
  await shot("3-made");

  const rename = page.getByRole("textbox", { name: "Design folder name" });
  await choose("Rename folder…");
  await expect(rename).toHaveValue("Shop");
  await page.keyboard.type("Playground");
  await page.keyboard.press("Enter");
  await expect(toast("There is something with this name already.")).toBeInViewport({ ratio: 1 });
  await expect(rename).toBeFocused();
  check("a name that is taken says so and waits for another one", (await state()).active === "Shop");
  await shot("4-taken");
  await page.keyboard.type("Web shop");
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveText("Web shop");
  await expect(trigger).toBeFocused();
  expect(await asked()).toEqual({ kind: "rename", directory: "Shop", name: "Web shop" });
  check("the next name is taken at once", true);
  const before = await count();
  await choose("Rename folder…");
  await page.keyboard.press("Enter");
  await expect(trigger).toBeFocused();
  check("the same name again changes nothing", await count() === before);
  await choose("Rename folder…");
  await page.keyboard.type("Half a name");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(false));
  await expect(rename).toBeHidden();
  await page.waitForTimeout(300);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(true));
  check("leaving the tab does not save an unfinished folder name", await count() === before);
  if (await rename.count()) await rename.press("Escape");
  await expect(trigger).toHaveText("Web shop");

  await choose("Hide folder");
  await expect(trigger).toHaveText(FIRST);
  await expect(empty).toHaveCount(0);
  await expect(toast("“Web shop” is hidden")).toContainText("All its files stay.");
  check("a hidden folder leaves the list and another one opens", !(await state()).directories.includes("Web shop"));
  await shot("5-hidden");
  await toast("“Web shop” is hidden").getByRole("button", { name: "Undo" }).click();
  await expect(trigger).toHaveText("Web shop");
  check("Undo brings it back and opens it", (await state()).active === "Web shop");

  await trigger.click();
  await line("Hidden folders").hover();
  await expect(line("Old site - Design")).toBeVisible();
  await shot("6-hidden-folders");
  await line("Old site - Design").click();
  await expect(trigger).toHaveText("Old site - Design");
  await trigger.click();
  await expect(line("Hide folder")).toBeVisible();
  check("an old one comes back the same way, and an empty list of them is not shown", await line("Hidden folders").count() === 0);
  await page.keyboard.press("Escape");

  await refuse("busy");
  await choose("Hide folder");
  await expect(toast("An agent works here. Try again when it is done.")).toBeVisible();
  check("while an agent works nothing is hidden", (await state()).directories.includes("Old site - Design"));
  await refuse(null);

  const go = async (words) => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.type(words);
    await expect(page.getByRole("option").first()).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };
  await page.locator("[data-design-canvas-viewport]").focus();
  await go("new design folder");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("Old site - Design 2");
  await page.keyboard.press("Escape");
  await go("rename design folder");
  await expect(rename).toBeFocused();
  await page.keyboard.press("Escape");
  await go("hide design folder");
  await expect(trigger).not.toHaveText("Old site - Design");
  check("⌘K has the same three", !(await state()).directories.includes("Old site - Design"));

  for (const name of (await state()).directories.slice(1)) {
    const was = await trigger.innerText();
    await choose("Hide folder");
    await expect(trigger).not.toHaveText(was);
    expect(name).toBeTruthy();
  }
  await trigger.click();
  await expect(line("Hide folder")).toHaveAttribute("aria-disabled", "true");
  check("the last folder stays", (await state()).directories.length === 1);
  await page.keyboard.press("Escape");

  // While a name is saved, its keys are not for the canvas.
  await open("newDesignTab&folders");
  await page.evaluate(() => {
    window.__zerosHarnessDesignSurface.ui.getState().setSelection("ws_design_harness", "home.html", "home-heading");
    window.__zerosHarnessDirectories.answerAfter(700);
  });
  const layers = () => page.evaluate(() => window.__zerosHarnessHomeSource().match(/data-oid="home-/g).length);
  const all = await layers();
  await choose("Rename folder…");
  await expect(rename).toBeFocused();
  await page.keyboard.type("Web shop");
  await page.keyboard.press("Enter");
  await expect(rename).not.toBeEditable();
  for (const key of ["Backspace", "r", "Escape", "Enter"]) await page.keyboard.press(key);
  await expect(trigger).toHaveText("Web shop");
  check("keys pressed while a name is saved leave the layers, the tool and the name alone", await layers() === all && await count() === 1 &&
    await page.locator('[data-design-canvas-viewport][data-design-active-tool="select"]').count() === 1);
  await refuse("taken");
  await choose("Rename folder…");
  await page.keyboard.type("Playground");
  await page.locator("[data-design-canvas-viewport]").click({ position: { x: 640, y: 600 } });
  await expect(toast("There is something with this name already.")).toBeVisible();
  await expect(trigger).toHaveText("Web shop");
  check("a name that is refused after a click elsewhere leaves no open field behind", await rename.count() === 0);

  await open("newDesignTab&folders=older-engine");
  await trigger.click();
  await expect(line("Playground")).toBeVisible();
  check("an engine without these changes shows no lines for them", await line("New folder…").count() === 0);
  await open("folders");
  await trigger.click();
  await expect(line("Playground")).toBeVisible();
  await expect(line("New folder…")).toBeVisible();
  check("Folder creation follows engine support without an opt-in", true);
}
