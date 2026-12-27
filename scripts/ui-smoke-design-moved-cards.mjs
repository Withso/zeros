/* global document, window */
import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): the head of the Layers
// card and of the style card moves it anywhere on the canvas, and it stays
// there until it is closed. DESIGN_MOVED_CARDS_SHOTS=<dir> saves pictures.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const WORKSPACE = "ws_design_harness";

export async function runDesignMovedCardsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]"), tools = page.locator("[data-design-selection-tools]");
  const card = (kind) => page.locator(`[data-design-card="${kind}"]`);
  const box = async (locator) => { const at = await locator.boundingBox(); return { ...at, right: at.x + at.width, bottom: at.y + at.height }; };
  const place = async (kind) => { const { x, y } = await box(card(kind)); return { x: Math.round(x), y: Math.round(y) }; };
  const same = (one, other) => Math.abs(one.x - other.x) <= 1 && Math.abs(one.y - other.y) <= 1;
  const stands = (kind, at) => expect.poll(async () => await card(kind).count() === 1 && same(await place(kind), at)).toBe(true);
  const view = (act, value) => page.evaluate(([name, id, argument]) => {
    const { ui } = window.__zerosHarnessDesignSurface, state = ui.getState();
    if (name === "view") state.setViewport(id, argument);
    else if (name === "select") state.setSelection(id, argument.frame, argument.layer ?? null, undefined, { frameSelected: !argument.layer });
    const { zoom, panX, panY, selectedFrame, selectedNodeId } = ui.getState().byWorkspace[id];
    return { zoom, panX, panY, selectedFrame, selectedNodeId };
  }, [act, WORKSPACE, value]);
  const press = async (keys) => { await canvas.focus(); await page.keyboard.press(keys); };
  const shot = async (name) => {
    if (process.env.DESIGN_MOVED_CARDS_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_MOVED_CARDS_SHOTS}/${name}.png` });
  };
  /** Takes a card by the empty part of its head. */
  const take = async (kind) => {
    const head = await box(card(kind).locator("[data-design-card-head]").first()), at = { x: head.x + 40, y: head.y + head.height / 2 };
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    return at;
  };
  const move = async (kind, x, y) => {
    const from = await place(kind), at = await take(kind);
    await page.mouse.move(at.x + x, at.y + y, { steps: 5 });
    await page.mouse.up();
    return { x: from.x + x, y: from.y + y };
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/${HARNESS}?newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  await view("view", { zoom: 0.3, panX: 300, panY: 100 });
  await view("select", { frame: "home.html" });
  await press("l");
  await press("s");
  await expect(card("layers")).toBeVisible();
  await expect(card("style")).toBeVisible();
  await page.waitForTimeout(300);
  const usual = { layers: await place("layers"), style: await place("style") }, still = await view("read");

  // While it is in the hand it follows at once.
  const at = await take("style");
  await page.mouse.move(at.x - 150, at.y + 120, { steps: 3 });
  await stands("style", { x: usual.style.x - 150, y: usual.style.y + 120 });
  await page.keyboard.press("Escape");
  await stands("style", usual.style);
  await page.mouse.up();
  check("Escape in the hand puts a card back, and the selection stays", (await view("read")).selectedFrame === "home.html" && await card("style").count() === 1);

  const style = await move("style", -330, 130);
  await stands("style", style);
  check("the head moves the style card over the frame, and the canvas keeps the keys",
    await canvas.evaluate((element) => element === document.activeElement));
  const apart = async () => { const [one, other] = [await box(tools), await box(card("style"))]; return one.right <= other.x || other.right <= one.x || one.bottom <= other.y || other.bottom <= one.y; };
  await expect.poll(apart).toBe(true);
  check("the small tools make room for it", await tools.isVisible());
  const layers = await move("layers", 760, 420);
  await stands("layers", layers);
  await stands("style", style);
  const after = await view("read");
  check("the canvas doesn't move", after.panX === still.panX && after.panY === still.panY && after.zoom === still.zoom, JSON.stringify([still, after]));
  await shot("1-moved");

  await view("view", { zoom: 0.5, panX: 40, panY: 160 });
  await page.waitForTimeout(500);
  check("a moved card stays while the canvas moves", same(await place("style"), style) && same(await place("layers"), layers));
  await view("select", { frame: "home.html", layer: "home-heading" });
  await expect(card("style").getByText("Font", { exact: true })).toBeVisible();
  await stands("style", style);
  check("and when another layer of its frame is selected", same(await place("layers"), layers));
  await view("select", { frame: "pricing.html" });
  await expect(card("style")).toHaveCount(0);
  await view("select", { frame: "home.html" });
  await stands("style", style);
  await stands("layers", layers);
  check("it still belongs to its frame, and comes back where it was", true);
  await press("Shift+S");
  await expect(card("style")).toHaveCount(0);
  await press("Shift+S");
  await stands("style", style);
  check("also after the full panel", true);

  // Two cards on one place.
  await move("layers", style.x - layers.x + 60, style.y - layers.y + 30);
  const top = () => page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("[data-design-card]")?.getAttribute("data-design-card"), [style.x + 100, style.y + 70]);
  await expect.poll(top).toBe("layers");
  await page.mouse.click(style.x + 30, style.y + 14);
  await expect.poll(top).toBe("style");
  check("of two that overlap, the one pressed last is on top", true);
  await page.mouse.dblclick(style.x + 40, style.y + 14);
  await page.waitForTimeout(300);
  const back = await place("style"), home = await box(page.locator('[data-design-frame="home.html"]'));
  check("a double-click on the head brings a card back beside its frame", !same(back, style) && back.x >= Math.min(home.right, 1440 - 250) && await card("style").getAttribute("data-moved") === null, JSON.stringify([back, home]));
  await move("style", style.x - back.x, style.y - back.y);
  await stands("style", style);

  await page.setViewportSize({ width: 900, height: 560 });
  const inside = async (kind) => { const card_ = await box(card(kind)); return card_.x >= 0 && card_.y >= 0 && card_.right <= 900 && card_.bottom <= 560; };
  await expect.poll(async () => await inside("style") && await inside("layers")).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await stands("style", style);
  check("a small window keeps all of it in view, and a large one brings it back", true);

  await view("view", { zoom: 0.3, panX: 300, panY: 100 });
  await press("l");
  await press("s");
  await expect(card("layers")).toHaveCount(0);
  await expect(card("style")).toHaveCount(0);
  await press("l");
  await press("s");
  await stands("layers", usual.layers);
  await stands("style", usual.style);
  check("closed and opened again, each stands at its usual place", true);
  await card("layers").locator("[data-design-card-head] button").last().click();
  await expect(card("layers")).toHaveCount(0);
  check("a button in the head is still a button", true);

  // The words marked in a text have a card of their own.
  await page.goto(`${origin}/${HARNESS}?styledWords&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  await view("view", { zoom: 0.6, panX: 80, panY: 60 });
  await page.evaluate(async (workspaceId) => {
    const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
    const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
    const { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
    await selectDesignTargets({ workspaceId, folder, targets: [{ frame: "home.html", nodeId: "home-copy" }] });
  }, WORKSPACE);
  await expect(page.locator('[data-design-element-overlay="home-copy"]')).toBeVisible();
  await press("s");
  await expect(card("style").getByText("Font", { exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  const text = await move("style", -300, 150);
  await stands("style", text);
  await press("Enter");
  await expect(page.locator("[data-design-inline-text-editor]")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Home");
  for (let letter = 0; letter < 6; letter += 1) await page.keyboard.press("Shift+ArrowRight");
  await stands("words", text);
  check("marked words take the place of a moved style card", !await card("style").isVisible());
  const words = await move("words", 200, -120);
  await stands("words", words);
  check("their head moves them too, and they stay marked", await page.evaluate(() => getSelection().toString().length) === 6);
  await page.keyboard.press("Escape");
  await expect(card("words")).toHaveCount(0);
  await stands("style", words);
  check("and the style card is there after them", await card("style").isVisible());
}
