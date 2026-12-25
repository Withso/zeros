import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): the page and the zoom
// are plain words in the upper corners of the canvas, with two icons.
// DESIGN_CORNER_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";

export async function runDesignCornersSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const corner = (side) => page.locator(`[data-design-corner="${side}"]`);
  const ground = async () => {
    const at = async (side) => await corner(side).getAttribute("data-ground") !== null ? side : "";
    return [await at("left"), await at("right")].filter(Boolean).join();
  };
  const view = (camera) => page.evaluate(([id, next]) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, next), [ID, camera]);
  const shot = async (name) => {
    if (process.env.DESIGN_CORNER_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_CORNER_SHOTS}/${name}.png` });
  };
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  };

  await open("newDesignTab&panelClosed&palette");
  // Between both corners, and lower than they are.
  await view({ zoom: 0.4, panX: 220, panY: 120 });
  await expect.poll(ground).toBe("");
  const [area, whole] = [await canvas.boundingBox(), await page.locator("[data-design-workspace-surface]").boundingBox()];
  check("the canvas has the whole tab", area.y === whole.y && area.height === whole.height, JSON.stringify([area, whole]));
  check("two icons stand beside the zoom", await corner("right").getByRole("button").count() === 3 &&
    await corner("right").getByRole("button", { name: "Commands" }).count() === 1 && await corner("right").getByRole("button", { name: "Toggle properties panel" }).count() === 1);
  await shot("1-plain");

  await view({ zoom: 0.5, panX: 20, panY: -40 });
  await expect.poll(ground).toBe("left,right");
  await shot("2-over-frames");
  await view({ zoom: 0.4, panX: 20, panY: 70 });
  // Only the name of the frame reaches the words.
  await expect.poll(ground).toContain("left");
  await view({ zoom: 0.4, panX: 220, panY: 120 });
  await expect.poll(ground).toBe("");
  check("the words get a ground only over a frame", true);

  // While a hand moves it, too, before its new place is saved.
  const frameName = page.locator('[data-design-frame="home.html"] [data-design-frame-label]');
  const grab = await frameName.boundingBox();
  const [x, y] = [grab.x + 10, grab.y + 8];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 150, y - 60, { steps: 4 });
  await page.mouse.move(x - 190, y - 100, { steps: 4 });
  await expect.poll(ground).toBe("left");
  await page.mouse.move(x, y, { steps: 6 });
  await expect.poll(ground).toBe("");
  await page.mouse.up();
  check("also while a frame is moved below them", true);

  await corner("right").getByRole("button", { name: "Commands" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(canvas).toBeFocused();
  check("the first icon opens the commands, and the canvas has the keys after it", true);

  await corner("right").getByRole("button", { name: "Toggle properties panel" }).click();
  const panel = page.locator("[data-design-floating-panel]");
  await expect(panel).toBeVisible();
  await page.waitForTimeout(400);
  const [words, open_] = [await corner("right").boundingBox(), await panel.boundingBox()];
  check("the full panel stands below the corner", open_.y >= words.y + words.height, JSON.stringify([words, open_]));
  await shot("3-panel");

  await canvas.focus();
  await page.keyboard.press("Alt+KeyT");
  const themes = page.locator(".zd-theme-editor");
  await expect(themes).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(themes).toHaveCount(0);
  await expect(canvas).toBeFocused();
  check("themes still open with their key", true);

  await open("");
  check("with the switch off the toolbar is as it was", await page.locator("[data-design-corner]").count() === 0 &&
    await page.locator("[data-design-system-trigger]").count() === 1 && await page.locator("[data-design-theme-trigger]").count() === 1);
}
