/* global window, document, requestAnimationFrame */
import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): while the canvas is only
// moved, the Layers card, the style card and the small tools stay in view and
// go along with their frame, up to the edges of the window. Zooming still puts
// them away. DESIGN_CARDS_ALONG_SHOTS=<dir> saves pictures.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const WORKSPACE = "ws_design_harness";

export async function runDesignCardsAlongSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]"), tools = page.locator("[data-design-selection-tools]");
  const card = (kind) => page.locator(`[data-design-card="${kind}"]`);
  const view = (act, value) => page.evaluate(([name, id, argument]) => {
    const { ui } = window.__zerosHarnessDesignSurface, state = ui.getState();
    if (name === "view") state.setViewport(id, argument);
    else if (name === "select") state.setSelection(id, argument.frame, argument.layer ?? null, undefined, { frameSelected: !argument.layer });
    const { zoom, panX, panY } = ui.getState().byWorkspace[id];
    return { zoom, panX, panY };
  }, [act, WORKSPACE, value]);
  const press = async (keys) => { await canvas.focus(); await page.keyboard.press(keys); };
  const shot = async (name) => {
    if (process.env.DESIGN_CARDS_ALONG_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_CARDS_ALONG_SHOTS}/${name}.png` });
  };
  /** Writes down in every picture where everything stands, until `read`. */
  const watch = () => page.evaluate(() => {
    const seen = window.__along = [];
    const at = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const { x, y, right, bottom } = element.getBoundingClientRect();
      return { x, y, right, bottom, shown: element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) };
    };
    const step = () => {
      if (window.__along !== seen) return;
      seen.push({ frame: at('[data-design-frame="home.html"]'), layers: at('[data-design-card="layers"]'), style: at('[data-design-card="style"]'), words: at('[data-design-card="words"]'), tools: at("[data-design-selection-tools]") });
      requestAnimationFrame(step);
    };
    step();
  });
  const read = () => page.evaluate(() => { const seen = window.__along; window.__along = null; return seen; });
  const near = (one, other, room = 1.5) => Math.abs(one - other) <= room;
  /** Everything was there in every picture. */
  const always = (seen, ...names) => seen.length > 5 && seen.every((picture) => names.every((name) => picture[name]?.shown));
  /** Kept the distance to the frame, in every picture. */
  const beside = (seen, name) => seen.every((picture) => near(picture[name].x - picture.frame.x, seen[0][name].x - seen[0].frame.x) &&
    near(picture[name].y - picture.frame.y, seen[0][name].y - seen[0].frame.y));
  const inWindow = (seen, name) => seen.every(({ [name]: at }) => at.x >= 0 && at.y >= 0 && at.right <= 1440 && at.bottom <= 900);
  const span = (seen, name) => JSON.stringify([seen[0]?.[name], seen.at(-1)?.[name], seen.length]);
  const rest = () => page.waitForTimeout(500);
  const pan = async (x, y, steps = 8) => {
    for (let step = 0; step < steps; step += 1) {
      await page.mouse.wheel(x / steps, y / steps);
      await page.waitForTimeout(16);
    }
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/${HARNESS}?newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  const start = { zoom: 0.3, panX: 400, panY: 200 };
  await view("view", start);
  await view("select", { frame: "home.html" });
  await press("l");
  await press("s");
  await expect(card("layers")).toBeVisible();
  await expect(card("style")).toBeVisible();
  await expect(tools).toBeVisible();
  await rest();
  await page.mouse.move(1200, 780);

  await watch();
  await pan(-80, -60);
  await rest();
  let seen = await read();
  check("while the canvas moves, both cards and the small tools stay in view", always(seen, "layers", "style", "tools"));
  check("and keep their place at the frame in every picture", seen.at(-1).frame.x - seen[0].frame.x > 60 && beside(seen, "layers") && beside(seen, "style") && beside(seen, "tools"),
    ["layers", "style", "tools"].map((name) => span(seen, name)).join());
  await shot("1-along");

  await watch();
  await pan(1100, 0, 20);
  await rest();
  seen = await read();
  const last = seen.at(-1);
  check("they stop at the edge of the window, side by side", always(seen, "layers", "style") && inWindow(seen, "layers") && inWindow(seen, "style") &&
    last.frame.right < 0 && last.layers.right <= last.style.x && last.layers.x < 20 && !last.tools?.shown, JSON.stringify(last));
  await shot("2-edge");
  await watch();
  await pan(-1100, 0, 20);
  await rest();
  seen = await read();
  check("and go back with the frame", always(seen, "layers", "style") && near(seen.at(-1).layers.right + 12, seen.at(-1).frame.x) && near(seen.at(-1).style.x - 12, seen.at(-1).frame.right) && seen.at(-1).tools.shown,
    JSON.stringify(seen.at(-1)));

  // Where a card would cover what is selected it gives way, in more than one step.
  await view("select", { frame: "home.html", layer: "home-heading" });
  await rest();
  await watch();
  await pan(-690, 0, 16);
  await rest();
  seen = await read();
  const heading = await page.locator('[data-design-frame="home.html"] [data-design-layout-owner="home-heading"]').first().boundingBox(), aside = seen.at(-1).style;
  const steps = seen.filter((picture, index) => index && picture.frame.x === seen[index - 1].frame.x && (picture.style.x !== seen[index - 1].style.x || picture.style.y !== seen[index - 1].style.y));
  check("at the edge the style card gives way to the selected layer, softly", always(seen, "layers", "style") && steps.length > 2 &&
    (aside.x >= heading.x + heading.width || aside.right <= heading.x || aside.y >= heading.y + heading.height || aside.bottom <= heading.y), JSON.stringify([aside, heading, steps.length]));
  await shot("3-gives-way");
  await pan(690, 0, 16);
  await rest();
  check("and is level with it again where there is room", near((await card("style").boundingBox()).y, heading.y));
  await view("select", { frame: "home.html" });
  await rest();

  await page.keyboard.down("Space");
  await watch();
  await page.mouse.down();
  await page.mouse.move(1160, 740, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up("Space");
  await rest();
  seen = await read();
  check("the same with Space and a drag", seen[0].frame.x - seen.at(-1).frame.x > 30 && always(seen, "layers", "style", "tools") && beside(seen, "style") && beside(seen, "tools"), span(seen, "tools"));
  await press("h");
  await watch();
  await page.mouse.down();
  await page.mouse.move(1200, 780, { steps: 8 });
  await page.mouse.up();
  await rest();
  seen = await read();
  await press("v");
  check("and with the Hand tool", seen.at(-1).frame.x - seen[0].frame.x > 30 && always(seen, "layers", "style", "tools") && beside(seen, "style"), span(seen, "tools"));

  await watch();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -20);
  await page.waitForTimeout(60);
  await page.mouse.wheel(0, -20);
  await page.keyboard.up("Control");
  await page.waitForTimeout(700);
  seen = await read();
  const away = (name) => seen.some((picture) => !picture[name].shown) && seen.at(-1)[name].shown;
  check("zooming puts them away, and they come back", away("layers") && away("style") && away("tools"));

  // A card that comes to lie under two resting fingers doesn't stop them.
  await view("view", start);
  await rest();
  const style = await card("style").boundingBox();
  await page.mouse.move(style.x + 100, style.y + style.height + 60);
  const before = await view("read");
  await pan(0, -120, 6);
  await rest();
  const under = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("[data-design-card]") !== null, [style.x + 100, style.y + style.height + 60]);
  await pan(0, -40, 2);
  await rest();
  check("the canvas goes on moving under a card that came to the pointer", under && near((await view("read")).panY - before.panY, 160), JSON.stringify([under, before, await view("read")]));
  await page.mouse.move(style.x + 110, style.y + style.height + 62);
  const held = await view("read");
  await page.mouse.wheel(0, 60);
  await rest();
  check("until the pointer moves: then the card has it", (await view("read")).panY === held.panY);
  // A trackpad runs out for a while after the fingers left it. Who moves the
  // pointer by then means what is under it.
  await view("select", { frame: "home.html" });
  await rest();
  await page.mouse.move(1200, 780);
  await pan(-60, -30, 4);
  const field = card("style").getByRole("textbox", { name: "W", exact: true });
  const at = await field.boundingBox();
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2, { steps: 2 });
  await page.mouse.down();
  await page.mouse.up();
  await rest();
  const chosen = await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedFrame, WORKSPACE);
  check("a press in a card while the canvas runs out reaches the card", chosen === "home.html" && await card("style").isVisible() &&
    await field.evaluate((element) => element === document.activeElement), JSON.stringify(chosen));
  await page.keyboard.press("Escape");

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
  await rest();
  await press("Enter");
  await expect(page.locator("[data-design-inline-text-editor]")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Home");
  for (let letter = 0; letter < 6; letter += 1) await page.keyboard.press("Shift+ArrowRight");
  await expect(card("words")).toBeVisible();
  await rest();
  await page.mouse.move(700, 780);
  await watch();
  await pan(-60, -40);
  await rest();
  seen = await read();
  check("the card of marked words goes along too", seen.at(-1).frame.x - seen[0].frame.x > 40 && always(seen, "words") && beside(seen, "words"), span(seen, "words"));
}
