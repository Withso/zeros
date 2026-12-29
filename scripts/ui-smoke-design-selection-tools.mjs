/* global document, getComputedStyle, localStorage, window */
import { expect } from "@playwright/test";

// The new Design tab's tools at the selection:
// where they stand, what L and S open, and that they step aside while the
// canvas or the selection changes.
// DESIGN_SELECTION_TOOLS_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const SIZES = "[data-design-selection-size], [data-design-frame-size-badge]";

const WORKSPACE = "ws_design_harness";
const surface = (page, act, value) => page.evaluate(([name, id, argument]) => {
  const ui = window.__zerosHarnessDesignSurface.ui.getState();
  if (name === "view") ui.setViewport(id, argument);
  else if (name === "close") ui.setPanels(id, { propertiesOpen: false, layersDrawerOpen: false });
  else if (name === "clear") ui.setSelection(id, null, null);
  else ui.setSelection(id, argument, undefined, undefined, { frameSelected: true });
}, [act, WORKSPACE, value]);

/** Where the tools stand among a pointer, names and handles. */
async function crowded({ page, check, tools, panel, back, shot }) {
  const view = async (zoom, panX, panY) => { await surface(page, "view", { zoom, panX, panY }); await page.waitForTimeout(400); };
  const middle = (at) => [at.x + at.width / 2, at.y + at.height / 2];
  const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

  // A frame wider and taller than the view has them in itself.
  await surface(page, "select", "home.html");
  await view(2.4, -600, -200);
  await back();
  const [x, y] = middle(await tools.boundingBox());
  await surface(page, "clear");
  await expect(tools).toBeHidden();
  await page.mouse.move(x, y);
  await page.mouse.dblclick(x, y, { delay: 40 });
  await page.waitForTimeout(700);
  check("a double-click where they arrive enters the frame", await panel.isHidden() &&
    await page.evaluate((id) => !!window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeId, WORKSPACE));

  await surface(page, "select", "home.html");
  await view(1.2, -100, -100);
  await back();
  const before = await tools.boundingBox();
  await page.mouse.move(...middle(before));
  await page.mouse.click(...middle(before));
  await expect(panel).toBeVisible();
  await page.waitForTimeout(400);
  const after = await tools.boundingBox();
  await page.mouse.click(...middle(before));
  await expect(panel).toBeHidden();
  check("a click leaves them under the pointer, and the next one closes the panel", after.x === before.x && after.y === before.y,
    JSON.stringify({ before, after }));

  const under = () => page.evaluate(([left, top]) => !document.elementFromPoint(left, top)?.closest("[data-design-selection-tools]"), middle(before));
  await page.mouse.move(...middle(before));
  const free = [await under()];
  await page.keyboard.down("Shift");
  free.push(await under());
  await page.mouse.click(...middle(before));
  await page.keyboard.up("Shift");
  // The click takes the frame out of the selection.
  await expect(tools).toBeHidden();
  check("with Shift held a click reaches what lies under them", free.join() === "false,true" && await panel.isHidden(), free.join());
  await surface(page, "select", "home.html");

  await view(0.6, 40, 40);
  await back();
  await page.mouse.move(700, 850);
  await page.keyboard.press("Enter");
  await back();
  await page.keyboard.press("s");
  const field = await page.locator('[data-design-inspector] input[aria-label="W"]').first().boundingBox();
  await back();
  await page.mouse.move(field.x - 8, field.y + field.height / 2);
  await page.mouse.down();
  const steady = [];
  for (let step = 1; step <= 3; step += 1) {
    await page.mouse.move(field.x - 8 + step * 6, field.y + field.height / 2);
    await page.waitForTimeout(450);
    steady.push(await tools.getAttribute("data-aside") === "" && !await page.locator(SIZES).first().isVisible());
  }
  await page.keyboard.press("s");
  check("a value pulled slowly keeps them and the size away, and S waits", steady.every(Boolean) && await panel.isVisible(), JSON.stringify(steady));
  await page.mouse.up();
  await back();

  await page.keyboard.press("Shift+S");
  await expect(page.locator('[data-design-inspector][data-design-inspector-view="card"]')).toHaveCount(0);
  const tabs = await page.locator('[data-design-inspector] [role="tab"]:visible').count();
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("s");
  await expect(page.locator('[data-design-inspector][data-design-inspector-view="card"]')).toBeVisible();
  check("the full panel has no code to switch to, and S turns it into the card", tabs === 0 && await panel.isVisible());
  await page.keyboard.press("s");
  await expect(panel).toBeHidden();

  await page.keyboard.down("Alt");
  await page.mouse.move(702, 850);
  await expect(tools).toHaveCSS("opacity", "0");
  check("measuring with Option puts them away", true);
  await page.keyboard.up("Alt");
  await page.mouse.move(700, 850);
  await expect(tools).toHaveCSS("opacity", "1");

  // Phones in a grid: the name of the next row is right under the first.
  await page.evaluate(async (id) => {
    const surface = window.__zerosHarnessDesignSurface;
    const frames = surface.snapshots.peekSnapshot(id).data.frames;
    surface.frames(Array.from({ length: 6 }, (_, index) => ({ ...frames[index < 2 ? index : 0],
      ...(index < 2 ? {} : { file: `phone-${index}.html` }), title: `Phone ${index}`,
      x: (index % 3) * 490, y: Math.floor(index / 3) * 944, width: 390, height: 844, z: index })));
  }, WORKSPACE);
  await surface(page, "select", "home.html");
  await view(0.25, 300, 60);
  await back();
  const bar = await tools.boundingBox();
  const names = await page.locator("[data-design-frame-label]").evaluateAll((labels) => labels.map((label) => label.getBoundingClientRect().toJSON()));
  check("the names of the frames around stay free", names.length >= 6 && !names.some((name) => overlap(name, bar)), JSON.stringify({ bar, names }));
  await shot("phones");
  await surface(page, "close");
}

export async function runDesignSelectionToolsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const storage = await page.evaluate(() => Object.entries(localStorage));
  const viewport = page.locator("[data-design-canvas-viewport]");
  const tools = page.getByRole("toolbar", { name: "Selection tools" });
  const panel = page.locator("[data-design-floating-panel]");
  const layers = page.locator('[data-design-card="layers"]');
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?panelClosed&${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').waitFor();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("zeros.internalFeatures")).newDesignTab)).toBe(false);
  };
  const box = (selector) => page.locator(selector).first().evaluate((element) => element.getBoundingClientRect().toJSON());
  const outline = () => page.locator("[data-design-selection-size]").evaluate((element) =>
    element.parentElement.getBoundingClientRect().toJSON());
  const shot = async (name) => {
    if (process.env.DESIGN_SELECTION_TOOLS_SHOTS)
      await page.screenshot({ path: `${process.env.DESIGN_SELECTION_TOOLS_SHOTS}/${name}.png` });
  };
  const away = async () => {
    await expect(tools).toHaveAttribute("data-aside", "");
    return tools.evaluate((element) => getComputedStyle(element).opacity === "0" && getComputedStyle(element).pointerEvents === "none");
  };
  const there = async () => await tools.getAttribute("data-aside") === null && await tools.isVisible();
  const back = async () => {
    await expect(tools).toBeVisible();
    await expect(tools).not.toHaveAttribute("data-aside", "");
  };
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open("autoLayout");
    await page.evaluate(() => localStorage.clear());
    await open("autoLayout");
    await back();
    await viewport.focus();
    await page.keyboard.press("s");
    await expect(page.locator('[data-design-card="style"]')).toBeVisible();
    await viewport.focus();
    await page.keyboard.press("l");
    await expect(layers).toBeVisible();
    check("The tools and both card keys work without an opt-in", await page.getByRole("complementary", { name: "Properties" }).isHidden());

    await open("autoLayout&newDesignTab");
    await back();
    await viewport.focus();
    await page.keyboard.press("Shift+Digit2");
    await back();
    let selected = await outline(), bar = await tools.boundingBox();
    check("a layer has them under its right end",
      Math.abs(bar.x + bar.width - selected.right) <= 1 && Math.abs(bar.y - selected.bottom - 16) <= 1, JSON.stringify({ bar, selected }));
    check("its size rests", await page.locator(SIZES).first().isHidden());
    await shot("layer");

    const center = { x: selected.x + selected.width / 2, y: selected.y + selected.height / 2 };
    await page.mouse.move(center.x, center.y);
    await page.mouse.down();
    await page.mouse.move(center.x + 60, center.y + 40, { steps: 5 });
    check("dragging puts them away", await away());
    await page.mouse.up();
    await back();
    selected = await outline();
    bar = await tools.boundingBox();
    check("and they come back at the new place", Math.abs(bar.x + bar.width - selected.right) <= 1, JSON.stringify({ bar, selected }));

    await page.mouse.move(selected.right, selected.bottom);
    await page.mouse.down();
    await page.mouse.move(selected.right + 40, selected.bottom + 20, { steps: 5 });
    check("resizing shows the size instead", await away() && await page.locator(SIZES).first().isVisible());
    await page.mouse.up();
    await back();
    await expect(page.locator(SIZES).first()).toBeHidden();

    await page.mouse.move(center.x, center.y);
    await page.mouse.wheel(0, 40);
    check("moving the canvas takes them along", await there());
    await page.waitForTimeout(400);

    const held = await tools.boundingBox();
    await page.keyboard.down("ArrowRight");
    check("a held arrow key puts them away", await away());
    await page.waitForTimeout(400);
    check("also before the key repeats", await away());
    await page.keyboard.up("ArrowRight");
    await back();
    selected = await outline();
    bar = await tools.boundingBox();
    check("and they follow the layer", bar.x > held.x && Math.abs(bar.x + bar.width - selected.right) <= 1, JSON.stringify({ held, bar, selected }));

    await page.mouse.wheel(0, 5);
    await page.mouse.down();
    await page.waitForTimeout(500);
    check("a press that holds still leaves them there", await there());
    await page.mouse.up();
    await back();

    await page.mouse.dblclick(center.x, center.y - 40);
    await expect(tools).toBeHidden();
    await page.keyboard.type("ls");
    check("typing hides them, and L and S are letters", await panel.isHidden());
    await page.keyboard.press("Escape");
    await back();

    await page.keyboard.press("l");
    await expect(layers).toBeVisible();
    await expect(tools.getByRole("button", { name: "Layers", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("s");
    await expect(panel).toBeVisible();
    await expect(tools.getByRole("button", { name: "Style", exact: true })).toHaveAttribute("aria-pressed", "true");
    check("L opens Layers and S the style, side by side", await layers.isVisible());
    const width = page.locator('[data-design-inspector] input[aria-label="W"]').first();
    await width.focus();
    await page.keyboard.press("l");
    check("in a field they are letters", await layers.isVisible());
    await page.keyboard.press("Escape");
    // The canvas takes the focus back a moment after the field lets go.
    await expect(page.getByLabel("Design canvas", { exact: true })).toBeFocused();
    await page.getByRole("combobox", { name: "Weight" }).focus();
    await page.keyboard.press("l");
    check("on a closed menu too", await layers.isVisible());
    await width.focus();
    await page.keyboard.press("Shift+ArrowUp");
    check("a step in a field puts them and the size away", await away() && !await page.locator(SIZES).first().isVisible());
    await back();
    await width.focus();
    selected = await outline();
    await page.mouse.move(selected.x + selected.width / 2, selected.y + selected.height / 2);
    await page.mouse.down();
    await page.mouse.move(selected.x + selected.width / 2 + 40, selected.y + selected.height / 2 + 20, { steps: 5 });
    check("dragging from a field puts them away too", await away());
    await page.mouse.up();
    await back();
    await viewport.focus();
    await page.keyboard.press("s");
    await expect(panel).toBeHidden();
    await page.keyboard.press("Shift+S");
    await expect(panel).toBeVisible();
    await page.keyboard.press("Shift+S");
    await expect(panel).toBeHidden();
    await tools.getByRole("button", { name: "Style", exact: true }).click();
    await expect(panel).toBeVisible();
    await tools.getByRole("button", { name: "Style", exact: true }).click();
    await expect(panel).toBeHidden();
    await tools.getByRole("button", { name: "Layers", exact: true }).click();
    await expect(layers).toHaveCount(0);
    check("the same key or icon closes them", true);

    await viewport.focus();
    await page.keyboard.press("Shift+Digit1");
    await page.locator('[data-design-frame="home.html"] [data-design-frame-label]').first().click();
    await viewport.focus();
    await page.keyboard.press("Shift+Digit2");
    await expect.poll(async () => {
      const frame = await box('[data-design-frame="home.html"]'), at = await tools.boundingBox();
      return at ? Math.round(Math.abs(at.x + at.width / 2 - frame.x - frame.width / 2)) : null;
    }).toBeLessThanOrEqual(1);
    await back();
    const rail = await box('[data-design-canvas-tools-rail] [role="toolbar"]');
    bar = await tools.boundingBox();
    check("a frame has them in the middle, clear of the canvas tools", bar.y + bar.height <= rail.y, JSON.stringify({ bar, rail }));
    await shot("frame");
    await page.keyboard.press("s");
    const inspector = await panel.boundingBox();
    await expect.poll(async () => { const at = await tools.boundingBox(); return at.x + at.width; }).toBeLessThan(inspector.x);
    check("an open panel never covers them", true);
    await page.keyboard.press("s");
    await tools.getByRole("button", { name: "Style", exact: true }).focus();
    await page.keyboard.press("t");
    await expect(tools).toBeHidden();
    check("the canvas keeps the keys when they leave", await viewport.evaluate((element) => element === document.activeElement));
    await page.keyboard.press("v");
    await back();

    await page.keyboard.press("Shift+Digit1");
    await page.keyboard.press("Escape");
    await expect(tools).toBeHidden();
    const label = await box('[data-design-frame="pricing.html"] [data-design-frame-label]');
    await page.mouse.move(label.x + 8, label.y + label.height / 2);
    await page.mouse.down();
    await page.mouse.move(label.x + 68, label.y + 40, { steps: 5 });
    check("one press that selects and drags never shows them", await tools.isHidden());
    await page.mouse.up();
    await back();
    check("and they arrive when it ends", true);

    await open("newDesignTab");
    await crowded({ page, check, tools, panel, back, shot });

    await open("autoLayout&newDesignTab");
    await page.locator('[data-design-frame="home.html"] [data-design-frame-label]').first().click();
    await viewport.focus();
    await page.keyboard.press("Shift+Digit2");
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-design-selection-size]")).toHaveCount(1);
    await back();
    await page.evaluate(async () => {
      const { designWorkspaceSnapshotCache: cache, designFrameDocumentCache: documents } =
        await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
      const { getActiveBridge } = await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
      const bridge = getActiveBridge(), request = bridge.request.bind(bridge);
      const snapshot = { ...cache.peekSnapshot("ws_design_harness").data, protocolCapability: "f".repeat(64) };
      bridge.request = async (message, ...args) => {
        if (message.op === "design.frame") throw new Error("Frame is unavailable.");
        return message.op === "design.snapshot" ? { type: "WORKSPACE_RESPONSE", result: { snapshot } } : request(message, ...args);
      };
      documents.clear();
      cache.setData("ws_design_harness", snapshot);
    });
    const retry = page.locator('[data-design-frame="home.html"]').getByRole("button", { name: "Retry frame" });
    await retry.waitFor({ timeout: 20_000 });
    await back();
    const lost = await box('[data-design-frame="home.html"]');
    bar = await tools.boundingBox();
    check("a layer of a frame that can't be shown has them at its frame", bar.y >= lost.bottom &&
      Math.abs(bar.x + bar.width / 2 - lost.x - lost.width / 2) <= 1, JSON.stringify({ bar, lost }));
    await retry.click({ trial: true });
  } finally {
    await page.evaluate((entries) => {
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, storage);
  }
}
