/* global document, window */
import { expect } from "@playwright/test";
import { runDesignBesideCardsSmoke } from "./ui-smoke-design-beside-cards.mjs";
import { designFrameElementBox } from "./ui-smoke-design-helpers.mjs";

// The style card of the new Design tab (a staff switch, off by default): what
// the selected layer has, at the right side of its frame.
// DESIGN_STYLE_CARD_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const WORKSPACE = "ws_design_harness";
const HOME = "home.html", HEADING = { frame: HOME, layer: "home-heading" };

const surface = (page, act, value) => page.evaluate(([name, id, argument]) => {
  const { ui } = window.__zerosHarnessDesignSurface, state = ui.getState();
  if (name === "view") state.setViewport(id, argument);
  else if (name === "select") state.setSelection(id, argument.frame, argument.layer ?? null, undefined, { frameSelected: !argument.layer });
  const { zoom, panX, panY, propertiesOpen, selectedNodeId } = ui.getState().byWorkspace[id];
  return { zoom, panX, panY, propertiesOpen, selectedNodeId };
}, [act, WORKSPACE, value]);

export async function runDesignStyleCardSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const card = page.locator('[data-design-card="style"]');
  const panel = page.locator("[data-design-floating-panel]:not([data-design-card])");
  const layers = page.locator('[data-design-card="layers"]');
  const tools = page.locator("[data-design-selection-tools]");
  const canvas = page.locator("[data-design-canvas-viewport]");
  const names = () => card.locator(".zd-card-name").allInnerTexts();
  const shown = async () => { await expect(card).toBeVisible(); await expect(card).not.toHaveAttribute("data-aside", ""); };
  const settled = async () => { await shown(); await page.waitForTimeout(400); };
  const box = async (locator) => { const at = await locator.boundingBox(); return { ...at, right: at.x + at.width, bottom: at.y + at.height }; };
  const frame = (file = HOME) => box(page.locator(`[data-design-frame="${file}"]`));
  const outline = () => box(page.locator('[data-design-frame="home.html"] [data-design-layout-owner="home-heading"]').first());
  const near = (a, b) => Math.abs(a - b) <= 1;
  const beside = async () => near((await box(card)).x, (await frame()).right + 12);
  const shot = async (name) => {
    if (process.env.DESIGN_STYLE_CARD_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_STYLE_CARD_SHOTS}/${name}.png` });
  };
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(400);
  };

  /** A click that reaches the layer itself, not the one around it. */
  const pick = async (at) => {
    await page.keyboard.down("Control");
    await page.mouse.click(at.x + 8, at.y + 8);
    await page.keyboard.up("Control");
    await expect.poll(async () => (await surface(page, "read")).selectedNodeId).toBe(HEADING.layer);
  };
  /** Every different picture of the card while something happens. */
  const looksOf = async (action) => {
    await page.evaluate(() => {
      const looks = window.__cardLooks = [];
      const watch = () => {
        const card = document.querySelector('[data-design-card="style"]'), { y, height } = card.getBoundingClientRect();
        const look = `${card.querySelector("[data-design-inspector-title]").textContent} ${Math.round(y)} ${Math.round(height)}`;
        if (looks.at(-1) !== look) looks.push(look);
        if (window.__cardLooks) requestAnimationFrame(watch);
      };
      watch();
    });
    await action();
    await settled();
    return page.evaluate(() => { const seen = window.__cardLooks; window.__cardLooks = null; return seen; });
  };

  await open("newDesignTab&panelClosed");
  await surface(page, "view", { zoom: 0.45, panX: 640, panY: 90 });
  await surface(page, "select", { frame: HOME });
  await canvas.focus();
  const before = await surface(page, "read");
  await page.keyboard.press("s");
  await settled();
  const made = await surface(page, "read");
  check("S opens the style of the selected frame at its right side, level with it",
    await beside() && near((await box(card)).y, (await frame()).y), JSON.stringify([await box(card), await frame()]));
  check("the canvas made room at the same zoom", made.panX < before.panX && made.zoom === before.zoom && made.panY === before.panY, JSON.stringify([before, made]));
  check("a frame has its size and layout, and nothing it doesn't use",
    (await names()).join() === "Size,Layout,Gap,Padding", JSON.stringify(await names()));
  check("without tabs", await card.getByRole("tab").count() === 0);
  await expect(tools.getByRole("button", { name: "Style", exact: true })).toHaveAttribute("aria-pressed", "true");
  await shot("1-frame");

  await surface(page, "select", HEADING);
  await settled();
  const text = await names();
  check("a text has its type, width and color", ["Font", "Size", "Spacing", "Align", "Width", "Color"].every((name) => text.includes(name)), JSON.stringify(text));
  check("level with the layer", await beside() && near((await box(card)).y, (await outline()).y), JSON.stringify([await box(card), await outline()]));
  await shot("2-text");

  const heading = await outline();
  await surface(page, "select", { frame: HOME });
  await settled();
  const looks = await looksOf(() => pick(heading));
  check("a click on a layer moves the card and changes its rows in one picture", looks.length === 2, JSON.stringify(looks));

  const stands = await box(card);
  const size = card.locator('input[aria-label="Size"]');
  await size.click();
  await page.keyboard.type("96");
  check("a value typed in it keeps its keys", await size.inputValue() === "96" && await layers.count() === 0);
  await page.keyboard.press("Enter");
  await expect(size).toHaveValue("96");
  await expect.poll(async () => page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]')
    .locator('[data-oid="home-heading"]').evaluate((element) => element.ownerDocument.defaultView.getComputedStyle(element).fontSize)).toBe("96px");
  check("and changes the layer", true);

  const name = card.locator("button.zd-card-name", { hasText: "Width" }), at = await box(name);
  const width = card.locator('input[aria-label="W"]'), start = Number(await width.inputValue());
  await page.mouse.move(at.x + 8, at.y + at.height / 2);
  await page.mouse.down();
  const steady = [];
  for (let step = 1; step <= 4; step += 1) {
    await page.mouse.move(at.x + 8 + step * 10, at.y + at.height / 2);
    await page.waitForTimeout(80);
    const now = await box(card);
    steady.push(await card.getAttribute("data-aside") === null && now.x === stands.x && now.y === stands.y && await tools.getAttribute("data-aside") === "");
  }
  await page.mouse.up();
  check("pulling a name changes its value, and the card stands still while the tools step aside",
    steady.every(Boolean) && Number(await width.inputValue()) === start + 40, JSON.stringify([steady, start, await width.inputValue()]));
  const digits = await box(width);
  await page.mouse.move(digits.x + 12, digits.y + digits.height / 2);
  await page.mouse.down();
  await page.mouse.move(digits.x + 40, digits.y + digits.height / 2, { steps: 5 });
  await expect(width).toHaveValue(String(start + 68));
  check("the number itself pulls too, and without an end it has a ruler", await card.locator(".zd-pull-ruler").count() === 1 && await card.locator("[data-pull-track]").count() === 0);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.mouse.click(digits.x + 12, digits.y + digits.height / 2);
  check("Escape puts it back, and a press alone starts typing",
    await width.inputValue() === String(start + 40) && await width.evaluate((input) => input === document.activeElement && input.selectionStart === 0 && input.selectionEnd === input.value.length));
  await page.keyboard.press("Escape");
  await page.mouse.move(at.x + 8, stands.y - 40);

  await card.getByRole("combobox", { name: "Weight" }).click();
  const menu = await box(page.getByRole("listbox"));
  check("a menu is as high as it needs, past the card", menu.bottom > (await box(card)).bottom || menu.height > 250, JSON.stringify([menu, await box(card)]));
  await page.keyboard.press("Escape");
  await card.getByRole("combobox", { name: "Weight" }).click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.mouse.click(at.x + 8, stands.y - 40);
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute("data-design-canvas-viewport"))).toBe(true);
  check("a list closed by the pointer gives the keyboard back to the canvas", true);
  const was = await box(card);
  await card.getByRole("button", { name: "Edit color" }).click();
  const colors = card.locator('[data-design-card="beside"]');
  await expect(colors).toBeVisible();
  const has = await box(card), picker = await box(colors);
  check("a color opens beside the card, which stays", has.x === was.x && near(has.height, was.height) && (picker.x >= has.right || picker.right <= has.x) &&
    await card.locator("[data-design-style-panel]").isVisible(), JSON.stringify([was, has]));
  await shot("3-color");
  await page.keyboard.press("Escape");
  await expect(colors).toHaveCount(0);
  check("Escape closes only the color", near((await box(card)).height, was.height), JSON.stringify([was, await box(card)]));

  const still = await surface(page, "read");
  await page.mouse.move(has.x + 60, has.y + 80);
  for (let turn = 0; turn < 6; turn += 1) await page.mouse.wheel(0, 300);
  await page.mouse.wheel(200, 0);
  await page.waitForTimeout(300);
  const after = await surface(page, "read");
  check("scrolling over it never moves the canvas", after.panX === still.panX && after.panY === still.panY, JSON.stringify([still, after]));

  const free = await frame();
  await page.mouse.move(free.x + 40, free.bottom + 40);
  await page.mouse.wheel(30, 0);
  check("moving the canvas takes it along", await card.getAttribute("data-aside") === null && await beside());
  const inView = await surface(page, "read");
  await surface(page, "view", { ...inView, panX: inView.panX + 3000 });
  await page.waitForTimeout(400);
  check("it waits at the edge when its frame leaves the view, all of it in the window", await card.getAttribute("data-aside") === null && (await box(card)).right <= 1440 && (await box(card)).x > 1000, JSON.stringify(await box(card)));
  await surface(page, "view", inView);
  await settled();

  await surface(page, "select", { frame: "pricing.html" });
  await expect(card).toHaveCount(0);
  await expect(panel).toBeHidden();
  check("another frame puts it away", true);
  await surface(page, "select", HEADING);
  await shown();
  check("and it is back on its own", await beside());

  await card.getByRole("button", { name: "All properties" }).click();
  await expect(panel).toBeVisible();
  await expect(card).toHaveCount(0);
  check("its button opens the full panel instead", await panel.locator("input").count() > 0);
  await canvas.focus();
  await page.keyboard.press("Shift+S");
  await shown();
  await expect(panel).toHaveCount(0);
  check("and closing that brings the card back", await beside());
  await page.keyboard.press("Shift+S");
  await expect(panel).toBeVisible();
  await page.keyboard.press("s");
  await shown();
  check("S turns the panel into the card", await panel.count() === 0 && !(await surface(page, "read")).propertiesOpen);

  await page.keyboard.press("l");
  await expect(layers).toBeVisible();
  await settled();
  const both = [await box(layers), await frame(), await box(card)];
  check("Layers and the style stand at both sides of the frame", both[0].right < both[1].x && both[1].right < both[2].x, JSON.stringify(both));
  await shot("4-both");
  await page.keyboard.press("l");
  await expect(layers).toHaveCount(0);

  await size.focus();
  await page.keyboard.press("Escape");
  await expect(canvas).toBeFocused();
  await page.keyboard.press("s");
  await expect(card).toHaveCount(0);
  check("the same key closes it, and the canvas has the keys", await canvas.evaluate((element) => element === document.activeElement));

  await surface(page, "view", { zoom: 0.8, panX: 40, panY: 60 });
  await page.waitForTimeout(400);
  const wide = await surface(page, "read");
  await page.keyboard.press("s");
  await settled();
  const over = await box(card), chosen = await outline(), view = await box(canvas);
  check("a wide frame has it in the window, and the selected layer stays free",
    over.right <= view.right && (over.x >= chosen.right || over.right <= chosen.x || over.y >= chosen.bottom || over.bottom <= chosen.y), JSON.stringify([over, chosen, view, wide]));
  await shot("5-wide");

  for (const [label, value] of [["Color", "3399AA80"], ["Color opacity", "80"]]) {
    await surface(page, "select", HEADING);
    const field = card.getByRole("textbox", { name: label, exact: true });
    await field.fill(value);
    await field.press("Enter");
    // The very next shortcut must work before the saved color paints.
    await page.keyboard.press("Shift+Enter");
    await expect.poll(async () => (await surface(page, "read")).selectedNodeId).toBe("home-hero");
    await expect(canvas).toBeFocused();
  }
  await expect(page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]')
    .locator('[data-oid="home-heading"]')).toHaveCSS("color", "rgba(51, 153, 170, 0.8)");
  check("after a color or its opacity, Shift+Enter selects the parent at once", true);
  await page.keyboard.press("s");

  await surface(page, "select", { frame: null });
  await page.keyboard.press("s");
  await expect(panel).toBeVisible();
  check("with nothing selected S opens the panel of the page", await card.count() === 0);
  await page.keyboard.press("s");
  await expect(panel).toBeHidden();

  await page.setViewportSize({ width: 580, height: 760 });
  await surface(page, "view", { zoom: 0.2, panX: 64, panY: 96 });
  await surface(page, "select", HEADING);
  await canvas.focus();
  await page.keyboard.press("l");
  await expect(layers).toBeVisible();
  await page.keyboard.press("s");
  await shown();
  await expect(layers).toHaveCount(0);
  await page.keyboard.press("l");
  await expect(layers).toBeVisible();
  await expect(card).toHaveCount(0);
  check("in a narrow tab they take turns", true);
  await page.setViewportSize({ width: 1440, height: 900 });

  await open("newDesignTab&panelClosed&layoutGestures");
  await surface(page, "view", { zoom: 0.45, panX: 120, panY: 90 });
  await surface(page, "select", HEADING);
  await canvas.focus();
  await page.keyboard.press("s");
  await settled();
  const around = card.locator("[data-design-card-around]");
  const drawn = () => page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').locator('[data-oid="home-hero"]')
    .evaluate((element) => { const { columnGap, flexDirection } = element.ownerDocument.defaultView.getComputedStyle(element); return `${flexDirection} ${columnGap}`; });
  const gap = around.locator('input[aria-label="Gap"]'), parent = around.getByRole("button", { name: /^In / });
  check("the card ends with the layout and the gap of the layer around",
    (await around.locator(".zd-card-name").allInnerTexts()).join() === "Layout,Gap" && await gap.inputValue() === "20" && await drawn() === "row 20px");
  const row = around.locator('[data-design-inspector-field][data-design-field-label="Gap"]');
  const track = row.locator("[data-pull-track]"), grip = track.locator("[data-pull-grip]");
  const pull = await box(around.locator("button.zd-card-name", { hasText: "Gap" })), y = pull.y + pull.height / 2;
  const number = async () => Number(await gap.inputValue());
  await page.mouse.move(pull.x + 8, y);
  await page.mouse.down();
  await page.mouse.move(pull.x + 10, y);
  check("a press alone shows no slider", await track.count() === 0);
  await page.mouse.move(pull.x + 38, y, { steps: 6 });
  await expect.poll(number).toBe(45);
  await expect.poll(drawn).toBe("row 45px");
  const first = await box(grip);
  check("pulling its gap changes the frame at once, and the card stays", await card.isVisible());
  await page.mouse.move(pull.x + 78, y, { steps: 6 });
  await expect.poll(number).toBe(81);
  const moved = (await box(grip)).x - first.x;
  check("the row is the slider, and its grip moves as far as the hand", Math.abs(moved - 40) <= 1, String(moved));
  await page.mouse.move(pull.x + 600, y, { steps: 3 });
  await expect.poll(number).toBe(200);
  check("at its end the track gives a little", /^scaleX\(1\.0/.test(await track.evaluate((element) => element.style.transform)));
  await page.mouse.move(pull.x + 8, y, { steps: 3 });
  await expect.poll(number).toBe(20);
  check("back where the pull began it has the old value, also from past the end", true);
  await page.mouse.move(pull.x + 78, y, { steps: 3 });
  await expect.poll(number).toBe(81);
  await page.keyboard.press("Escape");
  await expect.poll(drawn).toBe("row 20px");
  await page.mouse.up();
  await expect(track).toHaveCount(0);
  check("Escape puts the old value back, and the slider goes", await number() === 20 && await card.isVisible());
  await page.mouse.move(pull.x + 8, y);
  await page.mouse.down();
  await page.mouse.move(pull.x + 11, y);
  await page.mouse.move(pull.x + 44, y, { steps: 6 });
  await expect.poll(drawn).toBe("row 50px");
  await page.mouse.up();
  await page.waitForTimeout(400);
  check("and it stays when let go", await gap.inputValue() === "50" && await drawn() === "row 50px");
  await gap.click();
  await page.keyboard.type("8");
  await page.keyboard.press("Enter");
  await expect.poll(drawn).toBe("row 8px");
  const sibling = await outline();
  await around.getByRole("combobox").click();
  const flows = await page.getByRole("option").allInnerTexts();
  await page.getByRole("option", { name: "Column" }).click();
  await expect.poll(drawn).toBe("column 8px");
  await page.waitForTimeout(500);
  check("its layout can change here, but not go away", flows.join() === "Column,Row,Grid" && (await around.getByRole("combobox").innerText()) === "Column", JSON.stringify(flows));
  check("the selected layer stays selected", (await surface(page, "read")).selectedNodeId === HEADING.layer && near((await outline()).x, sibling.x));
  await shot("6-around");
  await canvas.focus();
  for (const [layout, value] of [["row 8px", "8"], ["row 50px", "50"], ["row 20px", "20"]]) {
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(drawn).toBe(layout);
    await expect(gap).toHaveValue(value);
  }
  check("each change is one undo, and the card shows it", (await around.getByRole("combobox").innerText()) === "Row");
  await around.getByRole("button", { name: /^Fold / }).click();
  check("folded it says the same in one line", await gap.count() === 0 && /row, gap 20$/.test((await parent.innerText()).replace(/\s+/g, " ")), await parent.innerText());
  await surface(page, "select", { frame: HOME });
  await settled();
  check("a frame has nothing around it", await around.count() === 0);
  await surface(page, "select", HEADING);
  await settled();
  check("and folded stays folded", await gap.count() === 0 && await parent.isVisible());
  await around.getByRole("button", { name: /^Unfold / }).click();
  await expect(gap).toBeVisible();
  const place = await outline();
  await surface(page, "select", { frame: HOME });
  await settled();
  const turns = await looksOf(() => pick(place));
  check("a layer and what is around it come in one picture", turns.length === 2 && await gap.isVisible(), JSON.stringify(turns));
  await parent.click();
  await expect.poll(async () => (await surface(page, "read")).selectedNodeId).toBe("home-hero");
  check("its name selects it", true);

  // What a layer could have waits behind the plus in the head.
  await settled();
  const field = (name) => card.getByRole("textbox", { name, exact: true });
  const plus = card.locator("[data-design-card-add]"), offer = (name) => page.getByRole("menuitem", { name, exact: true });
  await plus.click();
  const offered = await page.getByRole("menuitem").allInnerTexts();
  await offer("Radius").click();
  const radius = field("Radius");
  await expect(radius).toBeFocused();
  check("a row added from the head is there at once, its number ready", offered.includes("Radius") && await radius.inputValue() === "0", JSON.stringify(offered));
  await page.keyboard.type("12");
  await page.keyboard.press("Enter");
  await settled();
  await plus.focus();
  await page.keyboard.press("Enter");
  await expect(offer("Stroke")).toBeVisible();
  check("what the layer has now isn't offered again", await offer("Radius").count() === 0);
  await offer("Stroke").press("Enter");
  await expect(field("Stroke weight")).toBeFocused();
  await page.keyboard.press("Escape");
  await settled();
  await canvas.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(field("Stroke weight")).toHaveCount(0);
  await plus.click();
  check("undone, it is offered again", await offer("Stroke").count() === 1);
  await offer("Shadow").click();
  await card.getByRole("button", { name: "Edit drop shadow" }).click();
  const blur = card.getByRole("slider", { name: "Drop shadow blur" }), soft = await blur.getAttribute("aria-valuenow");
  await blur.focus();
  await page.keyboard.press("Shift+ArrowUp");
  await expect(blur).toHaveAttribute("aria-valuenow", String(Number(soft) + 10));
  await card.getByRole("button", { name: "Edit drop shadow color" }).click();
  await expect(card.locator('[data-design-card="beside"]').last()).toHaveAttribute("aria-label", "Drop shadow color");
  check("a card can open one more, and both show", await blur.isVisible());
  await page.keyboard.press("Escape");
  await expect(card.locator('[data-design-card="beside"]')).toHaveCount(1);
  await card.getByRole("button", { name: "Remove drop shadow" }).click();
  await expect(card.getByRole("button", { name: "Edit drop shadow" })).toHaveCount(0);
  check("removed, its card goes too", await card.locator('[data-design-card="beside"]').count() === 0 && await radius.isVisible());

  // A button is words on a ground: it has a height, a background and corners too.
  await open("newDesignTab");
  const displayed = '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]';
  const button = await designFrameElementBox(page.locator(displayed), page.frameLocator(displayed).locator('[data-oid="home-action"]'));
  await page.keyboard.down("Control");
  await page.mouse.click(button.x + 6, button.y + 6);
  await page.keyboard.up("Control");
  await expect.poll(async () => (await surface(page, "read")).selectedNodeId).toBe("home-action");
  if (!await card.count()) await page.keyboard.press("s");
  await expect.poll(async () => (await names()).join()).toContain("Width,Height,Color,Background,Radius");
  check("a button shows its height, its background and its corners, and plain words don't", !["Background", "Radius", "Height"].some((name) => text.includes(name)), JSON.stringify(text));
  // Leaving by a workspace tab turns the fields off; the typed value is kept.
  const corner = field("Radius");
  await corner.click();
  await page.keyboard.type("41");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(false));
  await expect(corner).toBeDisabled();
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(true));
  await expect.poll(() => page.frameLocator(displayed).locator('[data-oid="home-action"]').evaluate((element) => getComputedStyle(element).borderRadius)).toBe("41px");
  await expect(corner).toHaveValue("41");
  check("a value typed right before the tab is left is saved", true);

  // A component's controls are rows of the card like every other value.
  await open("newDesignTab&panelClosed&styleOrigins&componentOptions");
  await surface(page, "view", { zoom: 0.4, panX: 280, panY: 90 });
  await surface(page, "select", { frame: HOME });
  await canvas.focus();
  await page.keyboard.press("l");
  await layers.locator('[data-design-layer-id="home-composer"]').click();
  await canvas.focus();
  await page.keyboard.press("s");
  await settled();
  const controls = card.locator('[data-design-component-options="instance"]');
  const control = (name) => controls.locator("[data-option-row]").filter({ has: page.locator("[data-option-row-label]", { hasText: new RegExp(`^${name}$`) }) }).first();
  const value = async (name) => (await control(name).locator("[data-option-row-value]").innerText()).replace(/\s+/g, "");
  check("a copy has its controls as rows, without a heading or boxes",
    await value("Variant") === "Default" && await value("Mode") === "Plan" && await card.getByText("Controls", { exact: true }).count() === 0 &&
    (await controls.locator("[data-option-row]").evaluateAll((all) => all.every((element) => element.offsetHeight === 28 && window.getComputedStyle(element).backgroundColor === "rgba(0, 0, 0, 0)"))));
  const press = async (name, by) => {
    const at = await box(control(name));
    await page.mouse.move(at.x + 24, at.y + 14);
    await page.mouse.down();
    await page.mouse.move(at.x + 24 + by, at.y + 14, { steps: 8 });
  };
  await press("Corner radius", 43);
  const slid = await value("Corner radius");
  check("pulling one slides, and the card stays", Number(slid) > 8 && await control("Corner radius").locator("[data-pull-track]").count() === 1 && await card.isVisible(), slid);
  await page.mouse.up();
  await settled();
  check("it stays when let go", await value("Corner radius") === slid);
  const reset = control("Corner radius").locator("[data-design-component-option-reset]");
  const seen = () => reset.evaluate((element) => window.getComputedStyle(element).opacity);
  await control("Mode").hover();
  const away = await seen();
  await control("Corner radius").hover();
  check("what a copy changed can go back, with the pointer on its row", away === "0" && await seen() === "1");
  await reset.click();
  await expect.poll(() => value("Corner radius")).toBe("8");
  await expect(reset).toHaveCount(0);
  await press("Corner radius", 0);
  await page.mouse.up();
  check("a press alone types", await control("Corner radius").locator("input").evaluate((input) => input === document.activeElement && input.selectionEnd === input.value.length));
  await page.keyboard.press("Escape");
  await press("Easing", 0);
  await page.mouse.up();
  await page.getByRole("menuitemradio", { name: "Spring" }).click();
  await expect.poll(() => value("Easing")).toBe("Spring");
  check("a curve and a spring are one choice", await control("Bounce").count() === 1);
  await shot("7-component");

  await open("panelClosed");
  await surface(page, "select", HEADING);
  await canvas.focus();
  await page.keyboard.press("s");
  await page.waitForTimeout(300);
  check("without the switch there is no card and no key", await card.count() === 0 && !(await surface(page, "read")).propertiesOpen);

  await runDesignBesideCardsSmoke({ page, check });
}
