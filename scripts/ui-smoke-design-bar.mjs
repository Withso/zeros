import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): the bar holds what a
// person draws with. ⌘L turns it into the chat box at the same place, Escape
// turns it back.
// DESIGN_BAR_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";

export async function runDesignBarSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/${HARNESS}?workbench&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  const canvas = page.locator("[data-design-canvas-viewport]");
  await page.locator('iframe[data-design-document-buffer="displayed"]').first().waitFor();
  const bar = page.getByRole("toolbar", { name: "Canvas tools", includeHidden: true });
  const more = page.locator("[data-design-more-tools]");
  const box = page.locator("[data-design-canvas-ask]");
  const words = box.locator('[contenteditable="true"]');
  const settings = box.locator('[data-slot="prompt-input-toolbar"]');
  const world = page.locator("[data-design-canvas-world]");
  const placed = async (part) => {
    const at = await part.boundingBox();
    return { middle: Math.round(at.x + at.width / 2), bottom: Math.round(at.y + at.height), height: Math.round(at.height) };
  };
  const still = () => page.waitForFunction(() => document.getAnimations().every((motion) =>
    motion.playState !== "running" || !motion.effect.target?.closest?.("[data-design-canvas-ask], [data-design-canvas-tools-rail]")));
  const shot = async (name) => {
    if (process.env.DESIGN_BAR_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_BAR_SHOTS}/${name}.png` });
  };

  await canvas.focus();
  const names = await bar.getByRole("button").evaluateAll((all) => all.map((one) => one.getAttribute("aria-label")));
  check("the bar has four tools and the rest behind a plus", names.join() === "Select,Frame tool,Text tool,Rectangle tool,More tools", names.join());
  await shot("1-bar");
  await more.click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  check("the rest: the agent, hand, note, live page", /Ask agent.*Hand.*Note.*Live page/s.test(await menu.innerText()), await menu.innerText());
  await shot("2-more");
  await menu.getByRole("menuitem", { name: "Hand" }).click();
  await expect(canvas).toHaveAttribute("data-design-active-tool", "hand");
  await expect(canvas).toBeFocused();
  check("a tool from there stands in place of the plus", await more.getAttribute("data-active") !== null);
  const color = (one) => one.evaluate(async (button) => {
    await Promise.all(button.getAnimations().map((change) => change.finished));
    return getComputedStyle(button).backgroundColor;
  });
  const grey = await color(more);
  await page.keyboard.press("t");
  await expect(canvas).toHaveAttribute("data-design-active-tool", "text");
  const blue = await color(bar.getByRole("button", { name: "Text tool" }));
  await page.keyboard.press("v");
  await expect(canvas).toHaveAttribute("data-design-active-tool", "select");
  check("only a tool that draws is blue", await color(bar.getByRole("button", { name: "Select" })) === grey && blue !== grey, `${grey} ${blue}`);
  check("and V brings the arrow and the plus back", await more.getAttribute("data-active") === null);

  const [barAt, camera] = [await placed(bar), await world.getAttribute("style")];
  await page.keyboard.press("ControlOrMeta+l");
  await expect(words).toBeFocused();
  await still();
  const line = await placed(box);
  check("⌘L puts the chat box at the place of the bar", line.middle === barAt.middle && line.bottom === barAt.bottom, JSON.stringify([barAt, line]));
  check("and the bar is away", !await bar.isVisible());
  check("empty it is one line", line.height < 60 && !await settings.isVisible(), String(line.height));
  await shot("3-one-line");
  await page.keyboard.type("Make");
  await still();
  const whole = await placed(box);
  check("the first letter brings the model and the settings above the same edge", await settings.isVisible() && whole.bottom === barAt.bottom && whole.height > line.height, JSON.stringify(whole));
  await shot("4-typed");
  await page.keyboard.type(" /");
  const commands = page.getByRole("listbox");
  if (await commands.first().isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    check("Escape closes an open list first", await box.count() === 1);
  }
  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);
  await expect(canvas).toBeFocused();
  await still();
  check("Escape brings the bar back, and the canvas has the keys", await bar.isVisible());
  check("the canvas didn't move meanwhile", await world.getAttribute("style") === camera);

  // Letters typed while the box still grows.
  await page.keyboard.press("ControlOrMeta+l");
  await page.keyboard.type(" the title shorter");
  await expect(words).toContainText("the title shorter");
  check("the text waits in it, and nothing typed at once is lost", (await words.innerText()).startsWith("Make"), await words.innerText());
  // The keys on the canvas again: Escape is for the box first, then for the selection.
  const selected = page.locator("[data-design-selection-outline]");
  const before = await selected.count();
  await canvas.focus();
  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);
  check("Escape on the canvas closes it before it changes the selection", await selected.count() === before, String(before));
  await page.keyboard.press("ControlOrMeta+l");
  await expect(box).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+l");
  await expect(box).toHaveCount(0);
  check("⌘L closes it too", true);
  await more.click();
  await menu.getByRole("menuitem", { name: "Ask agent" }).click();
  await expect(box).toHaveCount(1);
  await expect(words).toBeFocused();
  check("the plus opens the chat box as well", true);
  await canvas.focus();
  await page.keyboard.press("f");
  await expect(box).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Phone/ })).toBeVisible();
  check("a drawing tool brings the bar back, with the sizes of a frame", await canvas.getAttribute("data-design-active-tool") === "frame");
  await page.keyboard.press("ControlOrMeta+l");
  await expect(box).toHaveCount(1);
  await expect(words).toContainText("the title shorter");
  await page.keyboard.press("ControlOrMeta+l");
  await expect(box).toHaveCount(0);
  await page.keyboard.press("v");

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.keyboard.press("ControlOrMeta+l");
  await expect(words).toBeFocused();
  const moves = await page.evaluate(() => document.getAnimations().filter((motion) => motion.effect.target?.closest?.("[data-design-canvas-ask]") &&
    motion.effect.getKeyframes().some((key) => "clipPath" in key || "translate" in key)).length);
  check("with less motion it only fades", moves === 0, String(moves));
  await page.keyboard.press("Escape");
  await page.emulateMedia({ reducedMotion: null });
}
