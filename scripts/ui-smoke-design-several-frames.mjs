import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): several selected frames
// have one card for what they share, their place to each other and their size.
// DESIGN_FRAMES_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";

export async function runDesignSeveralFramesSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const card = page.locator('[data-design-card="style"]');
  const rows = page.locator("[data-design-frames-inspector]");
  const title = () => card.locator("[data-design-inspector-title]:visible").innerText();
  const field = (name) => rows.getByRole("textbox", { name, exact: true });
  const button = (name) => rows.getByRole("button", { name, exact: true });
  const shot = async (name) => {
    if (process.env.DESIGN_FRAMES_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_FRAMES_SHOTS}/${name}.png` });
  };
  /** "x y width height" of each frame as painted. */
  const places = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-design-frame]")].map(({ dataset, style }) =>
    [dataset.designFrame, [style.left, style.top, style.width, style.height].map(parseFloat).join(" ")])));
  const saves = () => page.evaluate(() => (window.__zerosHarnessFrameMoves ?? []).length);
  const selected = () => page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id]
    .selectedTargets.map(({ frame, nodeId }) => nodeId ? `${frame}#${nodeId}` : frame).sort().join(), ID);
  const pick = async (file, options) => {
    const name = await page.locator(`[data-design-frame="${file}"] [data-design-frame-label]`).boundingBox();
    if (options?.shift) await page.keyboard.down("Shift");
    await page.mouse.click(name.x + 8, name.y + name.height / 2);
    if (options?.shift) await page.keyboard.up("Shift");
  };
  const undo = async () => {
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press("ControlOrMeta+z");
  };

  await page.goto(`${origin}/${HARNESS}?layoutGestures&measureManipulation&engineDelayMs=60&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  await page.evaluate(([id, camera]) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, camera), [ID, { zoom: 0.22, panX: 60, panY: 160 }]);

  await pick("pricing.html");
  await page.keyboard.press("s");
  await expect.poll(title).toBe("Pricing");
  await pick("home.html", { shift: true });
  await expect.poll(title).toBe("2 frames");
  const both = "home.html,pricing.html";
  check("a frame that joins the selection turns the card into one for both", await selected() === both);
  check("the card has only what frames share", (await card.innerText()).replace(/\s+/g, " ") === "2 frames Align Gap Size W H", await card.innerText());
  const beside = async () => {
    const [box, last] = [await card.boundingBox(), await page.locator('[data-design-frame="pricing.html"]').boundingBox()];
    return Math.round(box.x - last.x - last.width);
  };
  await expect.poll(beside).toBe(12);
  check("it stands beside the box around them", true);
  await shot("1-two-frames");

  await field("Gap").fill("40");
  await page.keyboard.press("Enter");
  await expect.poll(places).toEqual({ "home.html": "0 0 1440 900", "pricing.html": "1480 0 1440 900" });
  await field("Width").fill("1000");
  await page.keyboard.press("Enter");
  await expect.poll(places).toEqual({ "home.html": "0 0 1000 900", "pricing.html": "1040 0 1000 900" });
  check("one width for both keeps the room between them", await field("Gap").inputValue() === "40", await field("Gap").inputValue());

  await undo();
  await expect.poll(places).toEqual({ "home.html": "0 0 1440 900", "pricing.html": "1480 0 1440 900" });
  await undo();
  await expect.poll(places).toEqual({ "home.html": "0 0 1440 900", "pricing.html": "1560 0 1440 900" });
  check("each change is one step back, and both stay selected", await selected() === both && await title() === "2 frames", await selected());

  await field("Width").fill("1000");
  await page.keyboard.press("Enter");
  await expect.poll(places).toEqual({ "home.html": "0 0 1000 900", "pricing.html": "1120 0 1000 900" });
  await undo();
  await field("Height").fill("500");
  await page.keyboard.press("Enter");
  await expect.poll(places).toEqual({ "home.html": "0 0 1440 500", "pricing.html": "1560 0 1440 500" });
  await undo();
  await expect.poll(places).toEqual({ "home.html": "0 0 1440 900", "pricing.html": "1560 0 1440 900" });
  check("a new value right after an undo starts where the undo leaves them", true);

  // Without a move in between, a click means this one.
  await page.waitForTimeout(600);
  await pick("home.html");
  await expect.poll(selected).toBe("home.html");
  check("a click on the name of one picks it alone", true);

  await pick("pricing.html");
  await page.keyboard.press("ControlOrMeta+d");
  await expect(page.locator("[data-design-frame]")).toHaveCount(3);
  const copy = (await page.locator("[data-design-frame]").evaluateAll((frames) => frames.map((frame) => frame.dataset.designFrame)))
    .find((file) => !both.includes(file));
  await expect.poll(selected).toBe(copy);
  await page.keyboard.press("s");
  await expect(card).toBeVisible();
  await pick("pricing.html", { shift: true });
  await expect.poll(title).toBe("2 frames");
  await field("Width").fill("800");
  await page.keyboard.press("Enter");
  const start = { "home.html": "0 0 1440 900", "pricing.html": "1560 0 800 900", [copy]: "2480 0 800 900" };
  await expect.poll(places).toEqual(start);
  await pick("home.html", { shift: true });
  await expect.poll(title).toBe("3 frames");
  await expect(field("Width")).toHaveValue("");
  await expect(field("Width")).toHaveAttribute("placeholder", "Mixed");
  check("different values read Mixed", await field("Height").inputValue() === "900");
  await shot("2-mixed");

  const before = await saves();
  await field("Width").click();
  await page.keyboard.press("ArrowUp");
  await expect.poll(places).toEqual({ "home.html": "0 0 1441 900", "pricing.html": "1561 0 801 900", [copy]: "2482 0 801 900" });
  check("an arrow key changes each one's own width, not saved yet", await saves() === before);
  await page.keyboard.press("Escape");
  await expect.poll(places).toEqual(start);
  check("Esc gives all of them back", await saves() === before);

  await field("Height").fill("600");
  await page.keyboard.press("Enter");
  // The next ones don't wait for the ones before.
  await button("Align right").click();
  await button("Align left").click();
  await expect.poll(places).toEqual({ "home.html": "1840 0 1440 600", "pricing.html": "1840 0 800 600", [copy]: "1840 0 800 600" });
  await expect(rows.getByText("Gap")).toHaveCount(0);
  check("changes right after each other start where the last one ends", true);
  await expect.poll(saves).toBe(before + 3);
  await undo();
  await expect.poll(places).toEqual({ "home.html": "1840 0 1440 600", "pricing.html": "2480 0 800 600", [copy]: "2480 0 800 600" });
  await undo();
  await expect.poll(places).toEqual({ "home.html": "0 0 1440 600", "pricing.html": "1560 0 800 600", [copy]: "2480 0 800 600" });
  await undo();
  await expect.poll(places).toEqual(start);
  check("and step back one by one", await selected() === [copy, "home.html", "pricing.html"].sort().join(), await selected());

  // One key turns the card into the panel at the side and back.
  await page.keyboard.press("Shift+S");
  await expect(card).toBeHidden();
  await expect(rows).toBeVisible();
  await expect(rows.locator("[data-design-inspector-title]")).toHaveText("3 frames");
  await shot("3-panel");
  await button("Close the full panel").click();
  await expect(card).toBeVisible();
  await expect.poll(title).toBe("3 frames");
  check("the full panel shows the same rows, and gives the card back", true);

  await runFramesNotOpen({ page, check });
}

/** On a large page most of the selected frames have no running document. */
async function runFramesNotOpen({ page, check }) {
  const card = page.locator('[data-design-card="style"]');
  const width = card.getByRole("textbox", { name: "Width", exact: true });
  /** What each frame's root says about its size, by how often. */
  const roots = () => page.evaluate(() => {
    const found = {};
    for (let index = 0; index < 10; index++) {
      const own = /data-zeros-frame-root[^>]*?style="([^"]*)"/.exec(window.__zerosHarnessDesignSurface.lazy.source(`distant-${index}.html`))?.[1];
      found[own] = (found[own] ?? 0) + 1;
    }
    return found;
  });
  const operations = () => page.evaluate(() => window.__zerosHarnessDesignSurface.lazy.operations.filter((op) => /apply|move|undo/.test(op)));
  const boxes = () => page.locator("[data-design-frame^=distant-]").evaluateAll((frames) => [...new Set(frames.slice(0, 3).map(({ style }) => style.width))].join());

  await page.evaluate(() => localStorage.clear());
  await page.goto(`${new URL(page.url()).origin}/${HARNESS}?lazyPreparation&sizedFrames&layoutGestures&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => window.__zerosHarnessDesignSurface?.lazy);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.lazy.release());
  await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, { zoom: 0.3, panX: -5940, panY: 200 }), ID);
  await page.locator('[data-design-frame="distant-0.html"]').waitFor();
  await page.evaluate(async (workspaceId) => {
    const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
    await selectDesignTargets({ workspaceId, folder: "/fixture", targets: Array.from({ length: 10 }, (_, index) => ({ frame: `distant-${index}.html` })) });
  }, ID);
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("s");
  await expect(card.locator("[data-design-inspector-title]:visible")).toHaveText("10 frames");
  await width.fill("1000");
  await page.keyboard.press("Enter");
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(operations, { timeout: 20_000 }).toEqual([...Array(10).fill("design.transaction.apply"), ...Array(10).fill("design.history.undo")]);
  await expect.poll(roots).toEqual({ "width: 1440px; height: 900px": 10 });
  await expect.poll(boxes).toBe("1440px");
  check("a width reaches frames that aren't open, and one Undo waits for it and takes all of it back", true);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(roots, { timeout: 20_000 }).toEqual({ "width: 100%; height: 100vh;": 10 });
  await expect.poll(boxes).toBe("1000px");
  check("then each root follows its frame", true);
}
