/* global document, getComputedStyle, window */
import { expect } from "@playwright/test";

// While a hand changes the selection, the new Design tab (a staff switch, off
// by default) shows only the result: no line, handles, marks, icons or bar.
// DESIGN_STEP_ASIDE_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const WORKSPACE = "ws_design_harness";

export async function runDesignStepAsideSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const frame = page.locator('[data-design-frame="home.html"]');
  const outline = frame.locator('[data-design-element-overlay="home-hero"]');
  const card = page.locator('[data-design-card="style"]');
  const node = page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').locator('[data-oid="home-hero"]');
  /** What shows of the canvas chrome, as a person sees it. */
  const shown = () => page.evaluate(() => {
    const there = (selector) => [...document.querySelectorAll(selector)].some((element) => {
      const { visibility, display, opacity } = getComputedStyle(element);
      return visibility !== "hidden" && display !== "none" && Number(opacity) > 0;
    });
    const line = document.querySelector('[data-design-element-overlay="home-hero"]');
    return Object.entries({
      line: Boolean(line) && getComputedStyle(line).boxShadow !== "none",
      handles: there("[data-design-resize-handle]"),
      icons: there("[data-design-selection-tools]"),
      card: there('[data-design-card="style"]'),
      bar: there("[data-design-canvas-tools-rail]"),
      size: there("[data-design-selection-size]"),
    }).filter(([, is]) => is).map(([name]) => name).join(" ");
  });
  const shot = async (name) => {
    if (process.env.DESIGN_STEP_ASIDE_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_STEP_ASIDE_SHOTS}/${name}.png` });
  };
  const drag = async (from, dx, dy) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 5 });
  };
  const RESTING = "line handles icons card bar";

  await page.goto(`${origin}/${HARNESS}?layoutGestures&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, { zoom: 0.6, panX: 340, panY: 90 }), WORKSPACE);
  await page.waitForTimeout(400);
  const canvas = await frame.locator('iframe[data-design-document-buffer="displayed"]').boundingBox();
  const hero = await node.evaluate((element) => { const { x, y, width, height } = element.getBoundingClientRect(); return { x, y, width, height }; });
  const inside = { x: canvas.x + (hero.x + hero.width * 0.9) * 0.6, y: canvas.y + (hero.y + hero.height * 0.8) * 0.6 };

  // Nothing of it was selected: the press selects it and drags it at once.
  await page.keyboard.down("Control");
  await page.mouse.click(inside.x, inside.y);
  await page.keyboard.up("Control");
  await expect(outline).toHaveAttribute("data-design-selected-element", "");
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("s");
  await expect.poll(shown).toBe(RESTING);

  const width = await card.getByRole("textbox", { name: "W", exact: true }).boundingBox();
  const field = { x: width.x + 4, y: width.y + width.height / 2 };
  await page.mouse.move(field.x, field.y);
  await page.mouse.down();
  await page.waitForTimeout(400);
  check("pressing a value takes nothing away", await shown() === RESTING, await shown());
  await page.mouse.move(field.x + 40, field.y, { steps: 5 });
  await expect.poll(shown).toBe("card");
  await shot("1-value");
  await page.waitForTimeout(500);
  check("while a value is pulled only the card stays, also when the hand rests", await shown() === "card", await shown());
  await page.mouse.up();
  check("it stays so for a moment after the hand lets go", await shown() === "card", await shown());
  await expect.poll(shown).toBe(RESTING);
  check("then all of it comes back", true);

  await page.mouse.click(field.x, field.y);
  await page.waitForTimeout(100);
  await page.keyboard.press("ArrowUp");
  await expect.poll(shown).toBe("card");
  await page.waitForTimeout(500);
  check("between two steps of an arrow key nothing comes back", await shown() === "card", await shown());
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect.poll(shown).toBe(RESTING);

  await page.mouse.click(field.x, field.y);
  await page.waitForTimeout(100);
  await page.keyboard.press("ArrowUp");
  await expect.poll(shown).toBe("card");
  await drag(inside, 40, 30);
  await expect.poll(shown).toBe("");
  check("a layer dragged right after such a step takes the card away too", true);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(shown).toBe(RESTING);

  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("s");
  await expect(card).toHaveCount(0);
  await drag(inside, 40, 30);
  await expect.poll(shown).toBe("");
  await shot("2-place");
  await page.waitForTimeout(500);
  check("a layer in the hand has no line, handles or tools, also when the hand rests", await shown() === "", await shown());
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(shown).toBe("line handles icons bar");

  const handle = await frame.locator('[data-design-resize-handle="se"]').boundingBox();
  await drag({ x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 }, 40, 20);
  await expect.poll(shown).toBe("line size");
  await shot("3-size");
  check("a resized layer keeps its line and shows its size", true);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(shown).toBe("line handles icons bar");

  const corner = await frame.locator("[data-design-rotate-corner]").first().boundingBox();
  await drag({ x: corner.x + 2, y: corner.y + 2 }, 40, 0);
  await expect.poll(shown).toBe("line");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(shown).toBe("line handles icons bar");
  check("a turned layer keeps its line", true);

  await drag({ x: canvas.x + canvas.width - 40, y: canvas.y + canvas.height + 60 }, -80, -120);
  await page.waitForTimeout(100);
  check("drawing a box around layers takes no line and no bar away", (await shown()).includes("bar"), await shown());
  await page.keyboard.press("Escape");
  await page.mouse.up();
}
