import { expect } from "@playwright/test";
import { designFrameElementBox } from "./ui-smoke-design-helpers.mjs";

// The new Design tab (a staff switch, off by default): the right-click menu,
// and ⌘., which leaves only the canvas until it is asked back.
// DESIGN_MENU_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";

export async function runDesignRightClickSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const menu = page.getByRole("menu");
  const row = (name) => menu.getByRole("menuitem", { name });
  const names = () => menu.getByRole("menuitem").allTextContents();
  const shot = async (name) => {
    if (process.env.DESIGN_MENU_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_MENU_SHOTS}/${name}.png` });
  };
  const open = async (query, zoom = 0.5) => {
    await page.goto(`${origin}/${HARNESS}?${query}&newDesignTab&panelClosed&palette`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate(([id, value]) => {
      const ui = window.__zerosHarnessDesignSurface.ui.getState();
      ui.setViewport(id, { zoom: value, panX: 300, panY: 120 });
      ui.setPanels(id, { propertiesOpen: false, layersDrawerOpen: false });
    }, [ID, zoom]);
    await canvas.focus();
  };
  const selection = () => page.evaluate((id) => {
    const { selectedFrame, selectedNodeIds, frameSelected } = window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id];
    return { frame: selectedFrame, layers: selectedNodeIds, frameSelected };
  }, ID);
  const home = page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]');
  const layer = (id) => home.contentFrame().locator(`[data-oid="${id}"]`);
  const point = async (id, selector) => {
    const target = layer(id);
    const box = await designFrameElementBox(home, selector ? target.locator(selector) : target);
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  const rightClick = async (at) => {
    await page.mouse.click(...at, { button: "right" });
    await expect(menu).toBeVisible();
  };
  const close = async () => {
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  };

  await open("layoutGestures");
  // An empty place, so that nothing is selected.
  await page.mouse.click(640, 720);
  await expect.poll(async () => (await selection()).layers.length).toBe(0);
  await rightClick(await point("home-heading"));
  await shot("1-layer");
  check("a right-click selects the layer pointed at and marks it", (await selection()).layers.join() === "home-heading" &&
    await menu.locator('[data-design-menu-layer="home-heading"]').getAttribute("aria-current") === "true");
  check("the few usual things, and the way to all of them", (await names()).join("|").includes("Copy⌘C|Duplicate⌘D|Hide⇧H|Make component|Put in a frame⌥⌘G|Show the code|All commands⌘K"), await names());
  await row(/^Duplicate/).click();
  await expect.poll(async () => (await selection()).layers.join()).toMatch(/^home-heading-copy-/);
  await expect(canvas).toBeFocused();
  check("a row does what its key does, and the canvas has the keys", true);

  await rightClick(await point("home-heading"));
  await menu.locator("[data-design-menu-layer]").nth(1).click();
  await expect.poll(async () => (await selection()).layers.join()).not.toBe("home-heading");
  const around = (await selection()).layers.join();
  await rightClick(await point("home-heading"));
  check("a layer around it can be chosen, and stays selected at the next right-click", around !== "" && (await selection()).layers.join() === around, around);
  await row(/^All commands/).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  check("All commands opens ⌘K", true);

  // Hidden, it can't be pointed at any more: the same key brings it back.
  const hidden = () => layer("home-heading").evaluate((element) => getComputedStyle(element).visibility === "hidden" || element.getClientRects().length === 0);
  await rightClick(await point("home-heading"));
  await menu.locator('[data-design-menu-layer="home-heading"]').click();
  await expect.poll(async () => (await selection()).layers.join()).toBe("home-heading");
  await rightClick(await point("home-heading"));
  await row(/^Hide/).click();
  await expect.poll(hidden).toBe(true);
  await expect(canvas).toBeFocused();
  // It has no place, so it gets no box and no handles. Its tools stand at its frame.
  const box = page.locator('[data-design-element-overlay="home-heading"]'), tools = page.locator("[data-design-selection-tools]");
  await expect(box).toHaveCount(0);
  const frameBox = await page.locator('[data-design-frame="home.html"]').boundingBox();
  await expect.poll(async () => {
    const place = await tools.boundingBox();
    return !!place && Math.abs(place.x + place.width / 2 - frameBox.x - frameBox.width / 2) < 2;
  }).toBe(true);
  check("a hidden layer has no selection box", (await selection()).layers.join() === "home-heading");
  await page.keyboard.press("Shift+H");
  await expect.poll(hidden).toBe(false);
  await expect(box).toHaveCount(1);
  check("Hide takes a layer out of view, and its key brings it back", (await selection()).layers.join() === "home-heading");

  const label = await page.locator('[data-design-frame="home.html"] [data-design-frame-label]').boundingBox();
  await rightClick([label.x + 12, label.y + label.height / 2]);
  check("on a frame's name it is about the frame", (await selection()).frameSelected && (await row("Duplicate as independent frame").count()) === 1 &&
    (await names()).join("|").includes("Bring to the front]|Send to the back[") && await row(/^Hide/).count() === 0, await names());
  await close();
  await expect(canvas).toBeFocused();

  await open("styleOrigins&componentOptions", 0.7);
  await rightClick(await point("home-composer", "[data-zd-root]"));
  await shot("2-instance");
  check("an instance leads to its main component", (await selection()).layers.join() === "home-composer" &&
    await row("Go to main component").count() === 1 && await row("Make component").count() === 0, await names());
  await close();
  const chip = await point("home-composer", '[data-zd-part="cc-chip"]');
  await page.keyboard.down("ControlOrMeta");
  await page.mouse.click(...chip);
  await page.keyboard.up("ControlOrMeta");
  await expect.poll(async () => (await selection()).layers.join()).toMatch(/^::zeros-part:home-composer:/);
  const part = (await selection()).layers.join();
  await rightClick(chip);
  check("a selected part of an instance stays selected", (await selection()).layers.join() === part &&
    await menu.locator('[aria-current="true"]').count() === 1 && await row(/^Duplicate/).count() === 0, await names());
  await row("Show the code").click();
  await expect.poll(() => page.evaluate(() => window.__zerosHarnessOpenedFiles?.at(-1))).toMatch(/pricing\.html:/);
  check("its code is in the component's file", true);
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await selection()).layers.join()).toBe("home-composer");
  await page.keyboard.down("ControlOrMeta");
  await rightClick(chip);
  await page.keyboard.up("ControlOrMeta");
  await expect.poll(async () => (await selection()).layers.join()).toBe(part);
  check("⌘ and a right-click reach a part at once", true);
  await close();

  await open("layoutGestures");
  const parts = {
    corner: page.locator("[data-design-directory-header]"), tools: page.locator("[data-design-canvas-tools-rail] [role=toolbar]"),
    icons: page.locator("[data-design-selection-tools]"), layers: page.locator('[data-design-card="layers"]'), style: page.locator('[data-design-card="style"]'),
  };
  const seen = async () => {
    const found = [];
    for (const [name, part] of Object.entries(parts)) if (await part.isVisible()) found.push(name);
    return found.join();
  };
  const top = () => page.locator('[data-design-frame="home.html"]').evaluate((frame) => Math.round(frame.getBoundingClientRect().top));
  await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setSelection(id, "home.html", "home-heading", ["home-heading"]), ID);
  await page.keyboard.press("s");
  await page.keyboard.press("l");
  await expect.poll(seen).toBe("corner,tools,icons,layers,style");
  const before = await top();
  await page.keyboard.press("ControlOrMeta+.");
  await expect.poll(seen).toBe("");
  await shot("3-only-canvas");
  check("⌘. leaves only the canvas, and the design doesn't move", await top() === before && (await selection()).layers.join() === "home-heading", [before, await top()]);
  await page.keyboard.press("Escape");
  await expect.poll(seen).toBe("corner,tools,icons,layers,style");
  check("Escape brings everything back, and only that", await top() === before && (await selection()).layers.join() === "home-heading", [before, await top()]);
  await parts.style.locator("input").first().focus();
  await page.keyboard.press("ControlOrMeta+.");
  await expect.poll(seen).toBe("");
  await expect(canvas).toBeFocused();
  await page.keyboard.press("s");
  await expect.poll(seen).toBe("corner,tools,icons,layers,style");
  check("so does the key of a card, which stays open", true);
}
