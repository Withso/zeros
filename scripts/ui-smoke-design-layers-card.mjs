/* global document, window */
import { expect } from "@playwright/test";
import { runDesignCardsAlongSmoke } from "./ui-smoke-design-cards-along.mjs";
import { runDesignMovedCardsSmoke } from "./ui-smoke-design-moved-cards.mjs";

// Layers of the new Design tab: a card at the
// left side of the frame it was opened on, or the whole page at the left edge.
// DESIGN_LAYERS_CARD_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const WORKSPACE = "ws_design_harness";

const surface = (page, act, value) => page.evaluate(([name, id, argument]) => {
  const { ui } = window.__zerosHarnessDesignSurface, state = ui.getState();
  if (name === "view") state.setViewport(id, argument);
  else if (name === "select") state.setSelection(id, argument.frame, argument.layer ?? null, undefined, { frameSelected: !argument.layer });
  const { zoom, panX, panY, propertiesOpen, selectedFrame, selectedNodeId } = ui.getState().byWorkspace[id];
  return { zoom, panX, panY, propertiesOpen, selectedFrame, selectedNodeId };
}, [act, WORKSPACE, value]);

export async function runDesignLayersCardSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const card = page.locator('[data-design-card="layers"]');
  const rows = card.locator('[role="treeitem"]');
  const tools = page.locator("[data-design-selection-tools]");
  const canvas = page.locator("[data-design-canvas-viewport]");
  const row = (name) => rows.filter({ hasText: name }).first();
  const shown = async () => { await expect(card).toBeVisible(); await expect(card).not.toHaveAttribute("data-aside", ""); };
  const box = async (locator) => { const at = await locator.boundingBox(); return { ...at, right: at.x + at.width, bottom: at.y + at.height }; };
  const frame = (file = "home.html") => box(page.locator(`[data-design-frame="${file}"]`));
  const shot = async (name) => {
    if (process.env.DESIGN_LAYERS_CARD_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_LAYERS_CARD_SHOTS}/${name}.png` });
  };
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(400);
  };
  const beside = async () => { const [at, of] = [await box(card), await frame()]; return Math.abs(of.x - at.right - 12) < 1 && Math.abs(at.y - of.y) < 1; };

  // The card opens over the frame beside, where the pointer rests.
  await open("newDesignTab&panelClosed");
  const pointed = () => page.evaluate(async (id) => {
    const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
    return useDesignRuntimeStore.getState().byWorkspace[id].hoveredFrame;
  }, WORKSPACE);
  const { zoom, panX, panY } = await surface(page, "read");
  await surface(page, "view", { zoom: 0.3, panX: 500, panY: 96 });
  await surface(page, "select", { frame: "pricing.html" });
  await canvas.focus();
  const home = await frame(), rest = [home.right - 60, home.y + 40];
  await page.mouse.move(...rest, { steps: 3 });
  await expect.poll(pointed).toBe("home.html");
  // As when the frame's document is replaced at that moment: no leave is told.
  await page.evaluate(() => window.addEventListener("pointerout", (event) => event.stopImmediatePropagation(), true));
  await page.keyboard.press("l");
  await shown();
  await page.waitForTimeout(400);
  const covered = await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("[data-design-card]"), rest);
  // The browser tells a still pointer in its own time what is under it now.
  await expect.poll(pointed).toBe(null);
  check("nothing is pointed at below a card", covered, String(covered));

  await open("newDesignTab&panelClosed");
  await surface(page, "view", { zoom, panX, panY });
  await surface(page, "select", { frame: "home.html" });
  await canvas.focus();
  const before = await surface(page, "read");
  await page.keyboard.press("l");
  await shown();
  await page.waitForTimeout(400);
  const names = await rows.allInnerTexts();
  check("L opens the layers of the selected frame at its left side", await beside(), JSON.stringify([await box(card), await frame()]));
  check("only that frame, with its layers in view", names.length > 1 && !names.some((name) => name.includes("Pricing")), JSON.stringify(names));
  const moved = await surface(page, "read");
  check("the canvas made room at the same zoom", moved.panX > before.panX && moved.panY === before.panY && moved.zoom === before.zoom, JSON.stringify([before, moved]));
  await expect(tools.getByRole("button", { name: "Layers", exact: true })).toHaveAttribute("aria-pressed", "true");
  await shot("1-frame");

  await rows.nth(1).click();
  await expect(tools).toBeVisible();
  const at = await box(card);
  check("a click on a row selects that layer, and the card stays", (await surface(page, "read")).selectedNodeId !== null && await beside(), JSON.stringify(at));

  await surface(page, "select", { frame: "home.html", layer: "home-heading" });
  await shown();
  await expect(row("Make the next move")).toHaveAttribute("aria-selected", "true");
  const list = await box(card);
  check("a long list scrolls inside", list.height <= 440 && await rows.count() > 14, String(list.height));
  const still = await surface(page, "read");
  await page.mouse.move(list.x + 100, list.y + 200);
  for (let turn = 0; turn < 12; turn += 1) await page.mouse.wheel(0, 400);
  await page.mouse.wheel(300, 0);
  await page.waitForTimeout(400);
  const after = await surface(page, "read");
  check("scrolling over it never moves the canvas, also at its end", after.panX === still.panX && after.panY === still.panY, JSON.stringify([still, after]));
  await shot("2-layer");

  await canvas.focus();
  await page.keyboard.press("s");
  await expect(page.locator("[data-design-floating-panel]:visible")).toBeVisible();
  check("the style stands beside it", await card.isVisible() && await beside());
  await shot("3-with-style");
  await page.keyboard.press("s");

  await surface(page, "select", { frame: "pricing.html" });
  await expect(card).toHaveCount(0);
  check("another frame puts it away", true);
  await surface(page, "select", { frame: "home.html" });
  await shown();
  check("and it is back on its own", await beside());

  const placed = await surface(page, "read");
  await surface(page, "view", { zoom: placed.zoom, panX: placed.panX - 3000, panY: placed.panY });
  await page.waitForTimeout(400);
  check("it waits at the edge when its frame leaves the view", await card.isVisible() && await card.getAttribute("data-aside") === null && (await box(card)).x < 60);
  await surface(page, "view", { zoom: placed.zoom, panX: placed.panX, panY: placed.panY });
  await shown();
  await page.waitForTimeout(400);
  await expect.poll(beside).toBe(true);

  const start = await frame();
  await page.mouse.move(start.x + 40, start.bottom - 20);
  await page.mouse.down();
  await page.mouse.move(start.x + 70, start.bottom + 10, { steps: 4 });
  const aside = await card.getAttribute("data-aside");
  await page.mouse.move(start.x + 120, start.bottom + 40, { steps: 4 });
  await page.mouse.up();
  await shown();
  const dropped = await frame();
  check("dragging the frame puts it away until it rests", aside === "" && dropped.x > start.x && await beside(), JSON.stringify([aside, start, dropped, await box(card)]));

  await canvas.focus();
  await page.keyboard.press("l");
  await expect(card).toHaveCount(0);
  await page.waitForTimeout(400);
  const kept = await surface(page, "read");

  await page.keyboard.press("l");
  await shown();
  await row("Launch home").dblclick();
  const name = card.locator("input");
  await expect(name).toBeVisible();
  await page.keyboard.type("ls");
  check("a name typed in it stays a name", await card.isVisible() && (await name.inputValue()).endsWith("ls") && !(await surface(page, "read")).propertiesOpen);
  await page.keyboard.press("Escape");
  await expect(name).toHaveCount(0);
  await card.getByRole("button", { name: "Close Layers" }).click();
  await expect(card).toHaveCount(0);
  await page.waitForTimeout(400);
  const back = await surface(page, "read");
  check("closing gives the room back", Math.abs(back.panX - kept.panX) < 1, JSON.stringify([kept, back]));
  check("and the canvas has the keys", await canvas.evaluate((element) => element === document.activeElement));

  await surface(page, "view", { zoom: 0.25, panX: 64, panY: 96 });
  await surface(page, "select", { frame: null });
  await page.keyboard.press("l");
  await shown();
  await page.waitForTimeout(400);
  check("with nothing selected it lists every frame, at the left edge", (await rows.allInnerTexts()).some((text) => text.includes("Pricing")) && (await box(card)).x < 60);
  const listed = await rows.count(), framesThere = await page.locator("[data-design-frame]").count();
  check("one row each, also for the frame that stood open before", framesThere > 1 && listed === framesThere, `${listed} of ${framesThere}`);
  check("clear of the frames", (await frame()).x >= (await box(card)).right, JSON.stringify([await frame(), await box(card)]));
  await rows.filter({ hasText: "Pricing" }).first().click();
  await expect.poll(async () => (await surface(page, "read")).selectedFrame).toBe("pricing.html");
  check("and stays when a frame is picked in it", await card.isVisible() && (await box(card)).x < 60);
  await shot("4-page");
  await card.getByRole("button", { name: "Close Layers" }).click();

  await page.setViewportSize({ width: 620, height: 760 });
  await surface(page, "view", { zoom: 0.25, panX: 64, panY: 96 });
  await surface(page, "select", { frame: "home.html" });
  await canvas.focus();
  await page.keyboard.press("Shift+S");
  await expect.poll(async () => (await surface(page, "read")).propertiesOpen).toBe(true);
  // Open Layers while the zoom still has the selection tools set aside.
  await surface(page, "view", { zoom: 0.26, panX: 64, panY: 96 });
  await page.keyboard.press("l");
  await shown();
  const narrow = (await surface(page, "read")).propertiesOpen;
  await page.keyboard.press("Shift+S");
  await expect(card).toHaveCount(0);
  check("in a narrow tab the card and the full panel take turns", !narrow && (await surface(page, "read")).propertiesOpen);
  await page.setViewportSize({ width: 1440, height: 900 });

  const deleteFirst = async () => {
    const before = await rows.count();
    await rows.nth(1).click();
    await page.keyboard.press("Backspace");
    await expect.poll(() => rows.count()).toBeLessThan(before);
    await page.waitForTimeout(400);
    await shown();
  };
  for (const history of ["styleOrigins", "layoutGestures"]) {
    await open(`newDesignTab&panelClosed&${history}`);
    await surface(page, "select", { frame: "home.html" });
    await canvas.focus();
    await page.keyboard.press("l");
    await shown();
    await deleteFirst();
    if (history === "styleOrigins") await deleteFirst();
    check("it stays while layers are deleted", (await surface(page, "read")).selectedNodeId === null && await beside(), history);
  }
  await canvas.focus();
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await surface(page, "read")).selectedNodeId).toBe("home-hero");
  await shown();
  check("and through an undo", await rows.count() > 1);
  for (let turn = 0; turn < 2; turn += 1) await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  check("clearing the selection puts it away", (await surface(page, "read")).selectedNodeId === null);

  await open("panelClosed");
  await surface(page, "select", { frame: "home.html" });
  await canvas.focus();
  await page.keyboard.press("l");
  await expect(card).toBeVisible();
  check("L opens the Layers card on an older directory too", true);

  await runDesignMovedCardsSmoke({ page, check });
  await runDesignCardsAlongSmoke({ page, check });
}
