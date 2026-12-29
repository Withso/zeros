/* global document, window */
import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): what a row of the style
// card or of the full panel opens, such as a color or a shadow, is a card of
// its own beside it. DESIGN_BESIDE_CARDS_SHOTS=<dir> saves pictures.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const WORKSPACE = "ws_design_harness";

export async function runDesignBesideCardsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]"), style = page.locator('[data-design-card="style"]');
  const panel = page.locator("[data-design-floating-panel]:not([data-design-card])");
  const beside = (name) => page.locator(`[data-design-card="beside"]${name ? `[aria-label="${name}"]` : ""}`);
  const names = () => beside().evaluateAll((all) => all.map((card) => card.getAttribute("aria-label")).join());
  const box = async (locator) => { const at = await locator.boundingBox(); return { ...at, right: at.x + at.width, bottom: at.y + at.height, middle: at.y + at.height / 2 }; };
  const near = (one, other, by = 1) => Math.abs(one - other) <= by;
  const apart = (one, other) => one.right <= other.x || other.right <= one.x || one.bottom <= other.y || other.bottom <= one.y;
  const layer = () => box(page.locator('[data-design-frame="home.html"] [data-design-layout-owner="home-heading"]').first());
  const view = (act, value) => page.evaluate(([name, id, argument]) => {
    const { ui } = window.__zerosHarnessDesignSurface, state = ui.getState();
    if (name === "view") state.setViewport(id, argument);
    const { zoom, panX, panY, selectedNodeId } = ui.getState().byWorkspace[id];
    return { zoom, panX, panY, selectedNodeId };
  }, [act, WORKSPACE, value]);
  const select = async (nodeId) => {
    await page.evaluate(async ([workspaceId, id]) => {
      const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
      const { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
      await selectDesignTargets({ workspaceId, folder, targets: [{ frame: "home.html", nodeId: id }] });
    }, [WORKSPACE, nodeId]);
    await page.waitForTimeout(400);
  };
  const press = async (keys) => { await canvas.focus(); await page.keyboard.press(keys); };
  const edit = (card, name) => card.getByRole("button", { name, exact: true });
  const shown = async (name) => { await expect(beside(name)).toBeVisible(); await expect(beside(name)).not.toHaveAttribute("data-aside", ""); await page.waitForTimeout(200); };
  /** Takes a card by the empty part of its head. */
  const move = async (card, x, y, { drop = true } = {}) => {
    const head = await box(card.locator("[data-design-card-head]").first()), at = { x: head.x + 110, y: head.middle };
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + x, at.y + y, { steps: 5 });
    if (drop) await page.mouse.up();
  };
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent);
  const shot = async (name) => {
    if (process.env.DESIGN_BESIDE_CARDS_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_BESIDE_CARDS_SHOTS}/${name}.png` });
  };
  const open = async (flags = "&layoutGestures") => {
    await page.goto(`${origin}/${HARNESS}?newDesignTab&panelClosed${flags}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await open();
  await view("view", { zoom: 0.45, panX: 60, panY: 90 });
  await select("home-heading");
  await press("s");
  await expect(style).toBeVisible();
  await page.waitForTimeout(300);
  const before = await box(style), fill = edit(style, "Edit fill");
  await fill.click();
  await shown("Fill");
  const card = await box(style), color = await box(beside("Fill")), row = await box(fill);
  check("a color opens as a card beside the style card, which stays as it was", near(color.x, card.right + 8) && near(card.x, before.x) && near(card.height, before.height) &&
    await style.getByText("Size", { exact: true }).isVisible(), JSON.stringify([before, card, color]));
  check("its head is level with the row that opened it", near((await box(beside("Fill").locator("[data-design-card-head]"))).middle, row.middle), JSON.stringify([row, color]));
  check("and the layer stays free", apart(color, await layer()));
  await shot("1-fill");

  await fill.click();
  await expect(beside()).toHaveCount(0);
  await fill.click();
  await shown("Fill");
  await edit(beside("Fill"), "Close").click();
  await expect(beside()).toHaveCount(0);
  check("the same button or its cross closes it, and the style card stays", await style.isVisible());

  await fill.focus();
  await page.keyboard.press("Enter");
  await expect(beside("Fill")).toBeVisible();
  await expect.poll(focused).toBe("Solid");
  await page.keyboard.press("Escape");
  await expect(beside()).toHaveCount(0);
  await expect.poll(focused).toBe("Edit fill");
  check("from the keyboard it starts at its first value, and Escape leads back to the row", (await view("read")).selectedNodeId === "home-heading");

  // One more card from a card.
  await style.locator("[data-design-card-add]").click();
  await page.getByRole("menuitem", { name: "Shadow", exact: true }).click();
  await edit(style, "Edit drop shadow").click();
  await shown("Drop shadow");
  await edit(beside("Drop shadow"), "Edit drop shadow color").click();
  await shown("Drop shadow color");
  const three = [await box(style), await box(beside("Drop shadow")), await box(beside("Drop shadow color"))];
  check("a color of a shadow is one more card, and none covers another", await names() === "Drop shadow,Drop shadow color" &&
    apart(three[0], three[1]) && apart(three[1], three[2]) && apart(three[0], three[2]), JSON.stringify(three));
  await shot("2-shadow-color");
  await page.keyboard.press("Escape");
  await expect.poll(names).toBe("Drop shadow");
  await edit(beside("Drop shadow"), "Edit drop shadow color").click();
  await shown("Drop shadow color");
  await beside("Drop shadow").getByText("Blur", { exact: true }).click();
  await expect.poll(names).toBe("Drop shadow");
  check("Escape or a press in the card before closes only the last one", true);
  await fill.click();
  await expect.poll(names).toBe("Fill");
  check("another row opens its own card with one click", true);
  await shown("Fill");
  const pulled = [];
  for (const [strip, out, by] of [["hue", -8, 60], ["opacity", 8, -60]]) {
    const slider = beside("Fill").getByRole("slider", { name: new RegExp(`${strip}$`) }), at = await box(slider), x = (out < 0 ? at.x : at.right) + out;
    const start = await slider.getAttribute("aria-valuenow");
    await page.mouse.move(x, at.middle);
    await page.mouse.down();
    await page.mouse.move(x + by, at.middle, { steps: 4 });
    await page.mouse.up();
    pulled.push([start, await slider.getAttribute("aria-valuenow")]);
  }
  check("a knob at the end of its strip can be taken by its outer half", pulled[0][0] === "0" && pulled[1][0] === "100" && pulled.every(([start, end]) => start !== end) &&
    await names() === "Fill", JSON.stringify(pulled));
  await page.mouse.click(400, 760);
  await expect(beside()).toHaveCount(0);
  check("a click on the canvas closes it", true);

  // It goes along with its card, or stays where a person puts it.
  await select("home-heading");
  await expect(style).toBeVisible();
  await page.waitForTimeout(300);
  await fill.click();
  await shown("Fill");
  await move(style, -80, 140, { drop: false });
  const held = [await box(style), await box(beside("Fill"))];
  check("in the hand the style card takes it along", near(held[0].x, card.x - 80) && near(held[1].x, held[0].right + 8) && near(held[1].y - held[0].y, color.y - card.y), JSON.stringify(held));
  await page.mouse.up();
  await move(style, 480, 0);
  await shown("Fill");
  const flipped = [await box(style), await box(beside("Fill"))];
  check("without room it changes the side", near(flipped[1].right, flipped[0].x - 8), JSON.stringify(flipped));
  await shot("3-other-side");
  const head = await box(style.locator("[data-design-card-head]").first());
  await page.mouse.dblclick(head.x + 110, head.middle);
  await expect.poll(async () => near((await box(beside("Fill"))).x, color.x) && near((await box(style)).x, card.x)).toBe(true);
  check("a double-click brings both back", true);

  await move(beside("Fill"), -330, 230);
  const dropped = await box(beside("Fill"));
  check("its own head moves only it", near(dropped.x, color.x - 330) && near(dropped.y, color.y + 230) && near((await box(style)).x, card.x), JSON.stringify([color, dropped]));
  await move(style, 40, 30);
  const kept = await box(beside("Fill"));
  check("it stays there when the style card is moved", near(kept.x, dropped.x) && near(kept.y, dropped.y), JSON.stringify([dropped, kept]));
  await edit(style, "Edit drop shadow").click();
  await shown("Drop shadow");
  check("and while another row opens a card", await names() === "Fill,Drop shadow" && apart(await box(beside("Fill")), await box(beside("Drop shadow"))));
  await shot("4-dropped");
  await page.keyboard.press("Escape");
  await expect.poll(names).toBe("Fill");
  await edit(beside("Fill"), "Close").click();
  await fill.click();
  await shown("Fill");
  check("closed and opened again it stands beside the style card", near((await box(beside("Fill"))).x, (await box(style)).right + 8));
  await move(beside("Fill"), -330, 230);
  await select("home-copy");
  await expect(beside()).toHaveCount(0);
  check("another layer closes it", await style.isVisible());

  // The canvas moves under them.
  await select("home-heading");
  const again = await box(style.locator("[data-design-card-head]").first());
  await page.mouse.dblclick(again.x + 110, again.middle);
  await fill.click();
  await shown("Fill");
  const still = await box(beside("Fill"));
  await page.mouse.move(300, 760);
  await page.keyboard.down("Space");
  await page.waitForTimeout(50);
  await page.mouse.down();
  await page.mouse.move(340, 740, { steps: 5 });
  const along = await box(beside("Fill"));
  await page.mouse.up();
  await page.keyboard.up("Space");
  check("the space bar moves the canvas with it open, and it goes along", near(along.x, still.x + 40) && near(along.y, still.y - 20) &&
    await beside("Fill").getAttribute("data-aside") === null, JSON.stringify([still, along]));
  await page.mouse.wheel(30, 0);
  await page.waitForTimeout(400);
  check("scrolling too", near((await box(beside("Fill"))).x, along.x - 30) && await names() === "Fill", JSON.stringify(await box(beside("Fill"))));
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, 20);
  await page.keyboard.up("Control");
  await expect(beside("Fill")).toHaveAttribute("data-aside", "");
  await expect(style).toHaveAttribute("data-aside", "");
  await shown("Fill");
  const back = [await box(style), await box(beside("Fill"))];
  check("zooming puts both away until it rests, and they come back together", near(back[1].x, back[0].right + 8), JSON.stringify(back));

  // The full panel opens the same cards over the canvas.
  await press("Shift+S");
  await expect(panel).toBeVisible();
  await expect(beside()).toHaveCount(0);
  const part = (name) => panel.locator(`[data-design-card-row="${name}"]`).first();
  await part("Fill").getByRole("button", { name: "Edit fill" }).click();
  await shown("Fill");
  const side = await box(panel), left = await box(beside("Fill"));
  check("from the full panel it opens at its left, and every row stays", near(left.right, side.x - 8) && await part("Radius").isVisible(), JSON.stringify([side, left]));
  await shot("5-panel");
  await part("Drop shadow").getByRole("button", { name: "Edit drop shadow" }).click();
  await shown("Drop shadow");
  await beside("Drop shadow").getByRole("combobox").first().click();
  const list = await box(page.getByRole("listbox")), shadow = await box(beside("Drop shadow"));
  check("a list in it opens at its value, not in the panel", list.x < shadow.right && list.right <= shadow.right + 9, JSON.stringify([list, shadow]));
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  check("and Escape closes only the list", await names() === "Drop shadow");
  const edge = await box(page.locator("[data-design-panel-resize]"));
  await page.mouse.move(edge.x + 2, edge.middle);
  await page.mouse.down();
  await page.mouse.move(edge.x - 58, edge.middle, { steps: 4 });
  const wider = [await box(panel), await box(beside("Drop shadow"))];
  await page.mouse.up();
  check("it stays at the edge of the panel while that gets wider", wider[0].x < side.x - 40 && near(wider[1].right, wider[0].x - 8), JSON.stringify(wider));
  for (const [name, title] of [["Transform", "Transform"], ["Transition", "Transition"]]) {
    await part(name).scrollIntoViewIfNeeded();
    await part(name).getByRole("button").first().click();
    if (name === "Transition") await part(name).getByRole("button", { name: "Edit transition" }).click();
    await shown(title);
    const at = await box(beside(title)), beside_ = await box(panel);
    check(`${title} opens a card of its own`, await names() === title && near(at.right, beside_.x - 8) && at.bottom <= 900, JSON.stringify([at, beside_]));
  }
  await shot("6-transition");

  await page.setViewportSize({ width: 620, height: 640 });
  await expect.poll(async () => { const at = await box(beside("Transition")); return at.x >= 0 && at.y >= 0 && at.bottom <= 640; }).toBe(true);
  check("a narrow tab keeps all of it in view", true);

  // Little room: what is changed and the small icons stay free.
  const styled = async ({ width, height, flags, zoom, panX, panY, nodeId }) => {
    await page.setViewportSize({ width, height });
    await open(flags);
    await view("view", { zoom, panX, panY });
    await select(nodeId);
    await press("s");
    await expect(style).not.toHaveAttribute("data-aside", "");
    await page.waitForTimeout(300);
  };
  const icons = page.locator("[data-design-selection-tools]");
  await styled({ width: 1000, height: 640, flags: "", zoom: 0.45, panX: 60, panY: 90, nodeId: "home-heading" });
  const usual = await box(icons);
  await edit(style, "Edit color").click();
  await shown("Color");
  const narrow = [await box(beside("Color")), await box(icons), await layer()];
  check("the small icons make way for a card that would cover them", !apart(usual, narrow[0]) && apart(narrow[0], narrow[1]) && apart(narrow[1], narrow[2]), JSON.stringify([usual, narrow]));
  await shot("7-narrow");
  await page.keyboard.press("Escape");
  await expect(beside()).toHaveCount(0);
  await expect.poll(async () => near((await box(icons)).y, usual.y)).toBe(true);
  check("and come back when it closes", true);

  await styled({ width: 1000, height: 800, zoom: 2, panX: 120, panY: -50, nodeId: "home-heading" });
  const line = await box(fill), large = await layer();
  await fill.click();
  await shown("Fill");
  const lower = await box(beside("Fill"));
  check("the card goes a little lower to leave the end of the layer free", lower.x < large.right && line.middle - 20 < large.bottom && apart(lower, large) && lower.y - line.middle < 120, JSON.stringify([line, large, lower]));
  await shot("8-lower");

  await styled({ width: 1300, height: 640, zoom: 0.45, panX: 60, panY: 220, nodeId: "home-heading" });
  await fill.click();
  await shown("Fill");
  const film = async (act) => {
    await beside("Fill").evaluate((element) => {
      const tops = window.__tops = [], until = performance.now() + 600;
      const note = () => { tops.push(element.getBoundingClientRect().y); if (performance.now() < until) requestAnimationFrame(note); };
      note();
    });
    await act();
    await page.waitForTimeout(700);
    const tops = await page.evaluate(() => window.__tops), start = tops[0], end = tops.at(-1);
    return { start, end, between: tops.filter((top) => Math.abs(top - start) > 1 && Math.abs(top - end) > 1).length };
  };
  const tab = (name) => beside("Fill").getByText(name, { exact: true }).first();
  const up = await film(() => tab("Gradient").click()), down = await film(() => tab("Solid").click());
  check("at the lower edge it glides up when it gets taller, and back", up.start - up.end > 20 && up.between > 0 && near(down.end, up.start) && down.between > 0, JSON.stringify([up, down]));
  await page.emulateMedia({ reducedMotion: "reduce" });
  const calm = await film(() => tab("Gradient").click());
  check("and stands there at once for people who want less motion", near(calm.end, up.end) && calm.between === 0, JSON.stringify(calm));
  await page.emulateMedia({ reducedMotion: null });
  await page.setViewportSize({ width: 1440, height: 900 });
}
