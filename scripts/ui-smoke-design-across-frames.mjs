import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): layers selected in
// different frames have one card for the look they share. A change reaches all
// of them and is one step back.
// DESIGN_ACROSS_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const HOME = "home.html", PRICING = "pricing.html";

export async function runDesignAcrossFramesSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const card = page.locator('[data-design-card="style"]');
  const rows = page.locator("[data-design-across-inspector]");
  const canvas = page.locator("[data-design-canvas-viewport]");
  const words = async () => (await rows.innerText()).replace(/\s+/g, " ").trim();
  const field = (name) => rows.getByRole("textbox", { name, exact: true });
  const shot = async (name) => {
    if (process.env.DESIGN_ACROSS_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_ACROSS_SHOTS}/${name}.png` });
  };
  const layer = ([file, id]) => page.frameLocator(`[data-design-frame="${file}"] iframe[data-design-document-buffer="displayed"]`).locator(`[data-oid="${id}"]`);
  /** What the frames show, in the order of the layers. */
  const shown = (property, ...layers) => Promise.all(layers.map((each) =>
    // A frame that is replaced this moment shows nothing.
    layer(each).evaluate((node, name) => getComputedStyle(node).getPropertyValue(name), property).catch(() => null)));
  /** What a save wrote, which a value that is only shown cannot fake. */
  const versions = () => page.evaluate(async (id) => {
    const { designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    return Object.fromEntries(designWorkspaceSnapshotCache.peekSnapshot(id).data.frames.map(({ file, sourceVersion }) => [file, sourceVersion]));
  }, ID);
  const selected = () => page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id]
    .selectedTargets.map(({ frame, nodeId }) => `${frame}#${nodeId ?? ""}`).join(), ID);
  /** The last one is the one clicked last. */
  const select = async (...layers) => {
    await page.evaluate(async ([workspaceId, targets]) => {
      const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
      await selectDesignTargets({ workspaceId, folder: useDesignRuntimeStore.getState().byWorkspace[workspaceId].folder, targets });
    }, [ID, layers.map(([frame, nodeId]) => nodeId ? { frame, nodeId } : { frame }).reverse()]);
  };
  const press = async (keys) => {
    await canvas.focus();
    await page.keyboard.press(keys);
  };
  const beside = async (file) => {
    const [box, frame] = [await card.boundingBox(), await page.locator(`[data-design-frame="${file}"]`).boundingBox()];
    return Math.round(box.x - frame.x - frame.width);
  };

  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?${query}&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
    for (const file of [HOME, PRICING]) await page.locator(`[data-design-frame="${file}"] iframe[data-design-document-ready]`).first().waitFor({ timeout: 30_000 });
    await page.evaluate(([id, camera]) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, camera), [ID, { zoom: 0.3, panX: 60, panY: 160 }]);
  };

  await open("autoLayout&layoutGestures&measureManipulation&engineDelayMs=60");

  const headings = [[HOME, "home-heading"], [PRICING, "pricing-heading"]];
  await select(headings[0]);
  await canvas.focus();
  await page.keyboard.press("s");
  await expect(card).toBeVisible();
  await select(...headings);
  await expect.poll(words).toContain("2 layers in 2 frames");
  check("a layer in another frame joins, and the card is about both", await card.isVisible());
  check("it has the look of texts, without place and size", /^2 layers in 2 frames Font Size .*Align .*Color/.test(await words()) && !/Width|Layout|Fill/.test(await words()), await words());
  await expect.poll(() => beside(PRICING)).toBe(12);
  check("it stands at the frame of the layer clicked last", true);
  const toolsAtLayer = async () => {
    const tools = await page.locator("[data-design-selection-tools]").boundingBox(), text = await page.locator('[data-design-element-overlay="pricing-heading"]').boundingBox();
    return Boolean(tools && text && Math.abs(tools.y - text.y - text.height - 16) < 2 && Math.abs(tools.x + tools.width - text.x - text.width) < 2);
  };
  await expect.poll(toolsAtLayer).toBe(true);
  check("the three icons stand at that layer", true);
  // On a slow computer the card can move after the icons have taken their place.
  await card.evaluate((element) => { element.style.transform = "translate(540px, 170px)"; });
  await expect.poll(async () => await toolsAtLayer() && await beside(PRICING)).toBe(12);
  check("a card that comes to lie over them doesn't stay there", true);
  await shot("1-texts");

  // One value for both.
  const sizes = await shown("font-size", ...headings), first = await versions();
  const size = rows.locator('[data-design-style-property="font-size"] input');
  await expect(size).toHaveAttribute("placeholder", "Mixed");
  await size.fill("40");
  await page.keyboard.press("Enter");
  await expect.poll(() => shown("font-size", ...headings)).toEqual(["40px", "40px"]);
  await expect.poll(async () => { const now = await versions(); return [HOME, PRICING].every((file) => now[file] !== first[file]); }).toBe(true);
  await expect(size).toHaveValue("40");
  check("a typed value reaches the layer in every frame", true);
  await shot("2-one-size");

  await press("ControlOrMeta+z");
  await expect.poll(() => shown("font-size", ...headings)).toEqual(sizes);
  await expect.poll(versions).toEqual(first);
  check("one step back takes it back in every frame", true);
  check("the layers stay selected", await selected() === `${PRICING}#pricing-heading,${HOME}#home-heading`, await selected());
  await expect.poll(words).toContain("2 layers in 2 frames");
  await press("ControlOrMeta+Shift+z");
  await expect.poll(() => shown("font-size", ...headings)).toEqual(["40px", "40px"]);
  check("one step forward brings it to both again", true);
  await press("ControlOrMeta+z");
  await expect.poll(versions).toEqual(first);

  // Values that differ move by the same step.
  await size.focus();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  const wanted = sizes.map((value) => `${Math.round(parseFloat(value)) + 2}px`);
  await expect.poll(() => shown("font-size", ...headings)).toEqual(wanted);
  check("values that differ move by the same step", true);
  await press("ControlOrMeta+z");
  await expect.poll(() => shown("font-size", ...headings)).toEqual(sizes);

  // Esc takes back what was only tried.
  await expect.poll(versions).toEqual(first);
  await size.fill("90");
  await page.keyboard.press("Escape");
  await expect.poll(() => shown("font-size", ...headings)).toEqual(sizes);
  check("Esc writes nothing", JSON.stringify(await versions()) === JSON.stringify(first));

  // Texts and boxes share a color and an opacity.
  const start = [PRICING, "pricing-start"];
  await select(headings[0], start);
  await expect.poll(words).toMatch(/^2 layers in 2 frames Color .*Opacity %$/);
  check("a text and a box share color and opacity", true, await words());
  await shot("3-text-and-box");
  const colors = async () => [...await shown("color", headings[0]), ...await shown("background-color", start)];
  const plain = await colors();
  const color = rows.locator('[data-design-style-property="background-color"] input').first();
  await expect(color).toHaveAttribute("placeholder", "Mixed");
  await color.fill("teal");
  await page.keyboard.press("Enter");
  await expect.poll(async () => new Set(await colors()).size).toBe(1);
  check("one color is the ink of the text and the fill of the box", (await colors())[0] !== plain[0], await colors());
  await expect(color).toHaveValue("008080");
  check("and the card then shows that color", true);
  await shot("4-color");
  await press("ControlOrMeta+z");
  await expect.poll(colors).toEqual(plain);
  await field("Opacity").fill("50");
  await page.keyboard.press("Enter");
  await expect.poll(() => shown("opacity", headings[0], start)).toEqual(["0.5", "0.5"]);
  await press("ControlOrMeta+z");
  await expect.poll(() => shown("opacity", headings[0], start)).toEqual(["1", "1"]);
  check("opacity of both, one step back", true);
  for (const value of ["80", "60", "40"]) {
    await field("Opacity").fill(value);
    await page.keyboard.press("Enter");
  }
  await press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => shown("opacity", headings[0], start)).toEqual(["0.8", "0.8"]);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => shown("opacity", headings[0], start)).toEqual(["0.4", "0.4"]);
  for (let step = 0; step < 3; step++) await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => shown("opacity", headings[0], start)).toEqual(["1", "1"]);
  check("presses one after the other take one change each", true);

  // A new value right after quick presses waits for all of them.
  for (const value of ["80", "60"]) {
    await field("Opacity").fill(value);
    await page.keyboard.press("Enter");
    await expect.poll(() => shown("opacity", headings[0], start)).toEqual([`0.${value[0]}`, `0.${value[0]}`]);
  }
  await press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  await field("Opacity").fill("30");
  await page.keyboard.press("Enter");
  const settled = () => page.evaluate(async (id) => {
    const { hasPendingDesignEdits } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    return !hasPendingDesignEdits(id);
  }, ID);
  await expect.poll(settled).toBe(true);
  await expect.poll(() => shown("opacity", headings[0], start)).toEqual(["0.3", "0.3"]);
  await press("ControlOrMeta+z");
  await expect.poll(() => shown("opacity", headings[0], start)).toEqual(["1", "1"]);
  check("a new value right after quick undos stays, and stands on the first state", true);

  // A click takes one out again, or picks it alone.
  const click = async (target, ...keys) => {
    const { x, y, width, height } = await layer(target).boundingBox();
    for (const key of keys) await page.keyboard.down(key);
    await page.mouse.click(x + width / 3, y + height / 2);
    for (const key of keys) await page.keyboard.up(key);
    // Two clicks at one place would be a double-click.
    await page.waitForTimeout(700);
  };
  // The card of a layer in the first frame covers the boxes next to it.
  const custom = [PRICING, "pricing-custom"];
  await select(headings[0], custom);
  await click(custom, "ControlOrMeta", "Shift");
  await expect.poll(selected).toBe(`${HOME}#home-heading`);
  await expect.poll(() => rows.count()).toBe(0);
  await click(custom, "ControlOrMeta", "Shift");
  await expect.poll(selected).toBe(`${PRICING}#pricing-custom,${HOME}#home-heading`);
  await click(custom, "ControlOrMeta");
  await expect.poll(selected).toBe(`${PRICING}#pricing-custom`);
  check("a click takes a layer out, adds it, or picks it alone", true);

  // A whole frame and a layer have nothing to share.
  await select([HOME], start);
  await expect.poll(words).toBe("2 selected Select only layers, or only frames.");
  check("a frame with a layer says what to select", true);

  // The full panel says the same.
  await select(...headings);
  await expect.poll(words).toContain("2 layers in 2 frames");
  await canvas.focus();
  await page.keyboard.press("Shift+S");
  await expect(card).toBeHidden();
  await expect(rows).toHaveAttribute("data-design-inspector-view", "panel");
  await expect(rows.getByText("Look", { exact: true })).toBeVisible();
  check("the full panel has their look and no place", !/Position|Width/.test(await words()), await words());
  await shot("5-panel");
  await page.keyboard.press("Shift+S");
  await expect(card).toBeVisible();

  // What a component owns stays with its main.
  // Another set of frames: what the first ones saved for a quick start is not theirs.
  await page.addInitScript(() => { if (window === window.top) localStorage.clear(); });
  await open("componentOptions&styleOrigins");
  await select([HOME, "home-composer"]);
  await press("s");
  await expect(card).toBeVisible();
  await select([HOME, "home-composer"], [PRICING, "cc-prompt"]);
  await expect.poll(words).toBe("2 layers in 2 frames Parts of components change one at a time.");
  check("a copy of a component is not changed with others", true);

  // The same headline on five screens, all of them far from what is in view.
  await page.goto(`${origin}/${HARNESS}?lazyPreparation&sizedFrames&layoutGestures&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.evaluate(() => window.__zerosHarnessDesignSurface.lazy.release());
  await page.locator(`[data-design-frame="${HOME}"] iframe[data-design-document-ready]`).first().waitFor({ timeout: 30_000 });
  await select([HOME, "home-heading"]);
  await press("s");
  await expect(card).toBeVisible();
  const far = [0, 1, 2, 3, 4].map((index) => [`distant-${index}.html`, "home-heading"]);
  await select(...far);
  await canvas.focus();
  await page.keyboard.press("Shift+S");
  await expect.poll(words, { timeout: 20_000 }).toContain("5 layers in 5 frames Look");
  await field("Opacity").fill("40");
  await page.keyboard.press("Enter");
  const written = () => page.evaluate(() => [0, 1, 2, 3, 4].filter((index) =>
    /data-oid="home-heading"[^>]*opacity: 0\.4/.test(window.__zerosHarnessDesignSurface.lazy.source(`distant-${index}.html`))).length);
  await expect.poll(written).toBe(5);
  check("layers of frames out of view change too", true);
}
