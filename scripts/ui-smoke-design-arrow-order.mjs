import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): an arrow key on a layer
// in a row, a column or a grid changes its place in that order.
// DESIGN_ORDER_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";

export async function runDesignArrowOrderSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const frame = page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]');
  const layer = (id) => frame.locator(`[data-oid="${id}"]`);
  const outline = (id) => page.locator(`[data-design-element-overlay="${id}"]`);
  const order = () => layer("home-hero").evaluate((hero) => [...hero.children].map((child) => child.getAttribute("data-oid").slice(5)).join());
  const written = (id) => layer(id).evaluate((node) => ["position", "left", "top", "order"].map((name) => node.style.getPropertyValue(name)).join("|"));
  const shot = async (name) => {
    if (process.env.DESIGN_ORDER_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_ORDER_SHOTS}/${name}.png` });
  };
  const open = async (query = "") => {
    await page.goto(`${origin}/${HARNESS}?layoutGestures&newDesignTab&panelClosed${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate((id) => {
      const ui = window.__zerosHarnessDesignSurface.ui.getState();
      ui.setViewport(id, { zoom: 0.5, panX: 300, panY: 120 });
      ui.setPanels(id, { propertiesOpen: false, layersDrawerOpen: false });
    }, ID);
  };
  const select = async (...ids) => {
    await page.evaluate(async ([workspaceId, targets]) => {
      const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
      const { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
      await selectDesignTargets({ workspaceId, folder, targets });
    }, [ID, ids.map((nodeId) => ({ frame: "home.html", nodeId }))]);
    for (const id of ids) await expect(outline(id)).toBeVisible();
    await canvas.focus();
  };
  /** The outline lies on its layer, as it is drawn right now. */
  const fits = (id) => expect.poll(async () => {
    const [box, line] = [await layer(id).boundingBox(), await outline(id).boundingBox()];
    return Math.max(...["x", "y", "width", "height"].map((side) => Math.abs(box[side] - line[side]))) < 2;
  }).toBe(true);
  const saved = async (id, before) => expect.poll(() => outline(id).getAttribute("data-design-overlay-source-version")).not.toBe(before);
  const version = (id) => outline(id).getAttribute("data-design-overlay-source-version");
  /** Nothing is being saved, so the next key doesn't have to wait. */
  const quiet = async () => {
    await expect.poll(() => page.evaluate(async (workspaceId) => {
      const { hasPendingDesignEdits } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
      return hasPendingDesignEdits(workspaceId);
    }, ID)).toBe(false);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };

  await open();
  expect(await order()).toBe("heading,copy,action");
  await select("home-copy");
  const first = await version("home-copy"), untouched = await written("home-copy");
  await page.keyboard.down("ArrowLeft");
  await expect.poll(order).toBe("copy,heading,action");
  await fits("home-copy");
  await expect(page.locator("[data-design-selection-tools]")).toHaveCSS("opacity", "0");
  await shot("1-held");
  await page.keyboard.up("ArrowLeft");
  await saved("home-copy", first);
  check("an arrow key takes the layer one place on, and its outline with it", await order() === "copy,heading,action");
  check("only the order changes, no style", await written("home-copy") === untouched, await written("home-copy"));
  await fits("home-copy");

  await page.keyboard.press("Control+z");
  await expect.poll(order).toBe("heading,copy,action");
  await expect.poll(() => version("home-copy")).toBe(first);
  await fits("home-copy");
  check("one press is one undo", true);

  await quiet();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Control+z");
  await saved("home-copy", first);
  await expect.poll(() => version("home-copy")).toBe(first);
  await page.waitForTimeout(300);
  check("undo right after a key takes it back", await order() === "heading,copy,action" && await version("home-copy") === first, await order());
  await fits("home-copy");

  await quiet();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+z");
  await quiet();
  const taken = await order();
  await page.keyboard.press("Control+z");
  await expect.poll(order).toBe("heading,copy,action");
  await quiet();
  check("undo takes back a key that still waits, and only that one", taken === "copy,heading,action" && await order() === "heading,copy,action", taken);
  await fits("home-copy");

  // The next press waits for the save of the one before.
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect.poll(order).toBe("heading,action,copy");
  await fits("home-copy");
  await page.waitForTimeout(400);
  check("quick presses all count", await order() === "heading,action,copy", await order());

  await select("home-heading");
  await page.keyboard.down("ArrowRight");
  await expect.poll(order).toBe("action,heading,copy");
  await page.keyboard.press("Escape");
  await expect.poll(order).toBe("heading,action,copy");
  await fits("home-heading");
  await page.keyboard.up("ArrowRight");
  await page.waitForTimeout(300);
  check("Escape puts it back", await order() === "heading,action,copy" && await outline("home-heading").count() === 1);

  const before = await written("home-heading");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(400);
  check("across the row, and at its end, nothing happens", await order() === "heading,action,copy" && await written("home-heading") === before, await written("home-heading"));

  await select("home-heading", "home-action");
  await page.keyboard.press("ArrowRight");
  await expect.poll(order).toBe("copy,heading,action");
  await fits("home-heading");
  await fits("home-action");
  check("several layers go together", true);
  const together = await version("home-heading");
  await page.keyboard.press("Control+z");
  await expect.poll(order).toBe("heading,action,copy");
  await saved("home-heading", together);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(order).toBe("copy,heading,action");
  await expect.poll(() => version("home-heading")).toBe(together);
  check("and undo and redo put all of them in their place", true);
  await page.keyboard.press("Control+z");
  await saved("home-heading", together);
  await quiet();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+z");
  await quiet();
  await page.waitForTimeout(100);
  check("and an undo that overtakes the save", await order() === "heading,action,copy", await order());
  const undone = await version("home-heading");
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(order).toBe("copy,heading,action");
  await saved("home-heading", undone);
  await shot("2-two");

  await select("home-copy");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+d");
  // The copy shows at once, beside the layer that is still on its way.
  await expect.poll(order).toMatch(/^heading,copy,copy-copy-[^,]+,action$/);
  check("a copy made right after a key waits for the move", await page.locator("[data-sonner-toast]").count() === 0, await order());

  const edit = (operations) => page.evaluate(async ([workspaceId, operations]) => {
    const { applyDesignEditCached, designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const frame = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data.frames.find(({ file }) => file === "home.html");
    await applyDesignEditCached(workspaceId, frame, { schemaVersion: 1, transactionId: crypto.randomUUID(), actor: { kind: "human", id: "desktop" }, intent: "Prepare", createdAt: Date.now(),
      operations: operations.map((operation) => ({ operationId: crypto.randomUUID(), ...operation })) });
  }, [ID, operations]);

  // Several layers, several steps, of which the second moves only one of them.
  await open();
  await edit([["home-heading", "home-b"], ["home-copy", "home-d"], ["home-action", "home-f"]].map(([nodeId, duplicateNodeId]) => ({ type: "node.duplicate", nodeId, duplicateNodeId })));
  await expect.poll(order).toBe("heading,b,copy,d,action,f");
  await select("home-heading", "home-d", "home-action");
  const steps = ["b,heading,copy,f,d,action", "b,copy,heading,f,d,action"], versions = [];
  for (const step of steps) {
    const resting = await version("home-heading");
    await page.keyboard.press("ArrowRight");
    await expect.poll(order).toBe(step);
    await saved("home-heading", resting);
    versions.push(await version("home-heading"));
  }
  await layer("home-hero").evaluate((hero) => {
    hero.shown = [];
    new MutationObserver(() => hero.shown.push([...hero.children].map((child) => child.getAttribute("data-oid").slice(5)).join())).observe(hero, { childList: true });
  });
  await page.keyboard.press("Control+z");
  await expect.poll(() => version("home-heading")).toBe(versions[0]);
  await page.waitForTimeout(200);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(() => version("home-heading")).toBe(versions[1]);
  const shown = await layer("home-hero").evaluate((hero) => hero.shown);
  check("undo and redo of one step show no other order on the way", await order() === steps[1] && shown.length > 0 && shown.every((one) => steps.includes(one)), JSON.stringify(shown));

  // A grid whose first layer stands in a cell of its own, the next in a column.
  await open();
  await select("home-heading");
  await edit(Object.entries({ "home-hero": { display: "grid", "grid-template-columns": "repeat(3, 1fr)" }, "home-heading": { "grid-column": "3", "grid-row": "1" }, "home-copy": { "grid-column": "2" } })
    .map(([nodeId, styles]) => ({ type: "node.set-styles", nodeId, styles, scope: "auto", responsiveContext: "base", stateContext: "default" })));
  await expect(layer("home-hero")).toHaveCSS("display", "grid");
  await fits("home-heading");
  await canvas.focus();
  const x = (await layer("home-heading").boundingBox()).x, resting = await version("home-heading");
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await layer("home-heading").boundingBox()).x).toBeGreaterThan(x);
  check("a layer with a cell of its own is pushed by pixels", await order() === "heading,copy,action", await written("home-heading"));
  await saved("home-heading", resting);
  await select("home-copy");
  const inColumn = await version("home-copy");
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(300);
  check("one held in a column doesn't leave it", await order() === "heading,copy,action" && await version("home-copy") === inColumn);

  // The file watcher can report our last save after the next preview has
  // started. Hold that recheck across both keyup and the following presses.
  const holdRecheck = async () => {
    await page.evaluate(async (id) => {
      const { applyDesignFramesChange } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
      const surface = window.__zerosHarnessDesignSurface;
      surface.lazy.hold();
      const { directoryId } = surface.snapshots.peekSnapshot(id).data;
      applyDesignFramesChange(id, { directoryId, sequence: 1, frames: ["home.html"], catalog: false, all: false });
    }, ID);
    await page.locator('[data-design-frame="home.html"][data-design-preparing]').waitFor();
  };
  // Keep the original target when a file notice interrupts a command.
  const releaseRecheck = () => page.evaluate(() => window.__zerosHarnessDesignSurface.lazy.release());
  const pickAction = () => page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().setSelection(id, "home.html", "home-action"), ID);
  const remaining = () => page.evaluate(() => {
    const doc = new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html");
    return ["home-heading", "home-action"].map(id => !!doc.querySelector(`[data-oid="${id}"]`));
  });
  const writes = () => page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.requests
    .filter(request => request.op === "design.transaction.apply").length);
  for (const held of [false, true]) {
    await open("&autoLayout&measureManipulation&engineDelayMs=60");
    await select("home-heading");
    await holdRecheck();
    if (held) {
      await page.keyboard.down("Delete");
      await page.keyboard.down("Delete");
      await page.keyboard.up("Delete");
    } else {
      await page.keyboard.press("Delete");
      await page.keyboard.press("Delete");
    }
    await releaseRecheck();
    await expect.poll(remaining).toEqual([false, true]);
    await quiet();
    expect(await writes()).toBe(1);
    await page.keyboard.press("Control+z");
    await expect.poll(remaining).toEqual([true, true]);
    check(`${held ? "Holding Delete" : "Pressing Delete twice"} during a recheck removes a layer once without a warning`, await page.locator("[data-sonner-toast]").count() === 0);
  }

  await open("&autoLayout&measureManipulation&engineDelayMs=60");
  await select("home-heading");
  await holdRecheck();
  await page.keyboard.press("Delete");
  await pickAction();
  await page.keyboard.press("Backspace");
  await releaseRecheck();
  await expect.poll(remaining).toEqual([false, false]);
  await page.keyboard.press("Control+z");
  await expect.poll(remaining).toEqual([false, true]);
  await page.keyboard.press("Control+z");
  await expect.poll(remaining).toEqual([true, true]);
  check("Delete and Backspace keep their own targets through one recheck, with one undo each", true);

  await open("&autoLayout&measureManipulation&engineDelayMs=60");
  await select("home-heading");
  await holdRecheck();
  await page.keyboard.press("Delete");
  await page.keyboard.press("Escape");
  await pickAction();
  await page.keyboard.press("Control+d");
  await releaseRecheck();
  await expect.poll(() => page.evaluate(() => window.__zerosHarnessHomeSource().includes("home-action-copy-"))).toBe(true);
  check("Escape cancels a waiting Delete and a later Duplicate still runs", (await remaining()).every(Boolean));

  await open("&autoLayout&measureManipulation&engineDelayMs=60");
  await select("home-heading");
  await holdRecheck();
  await page.keyboard.press("Delete");
  await page.evaluate((id) => {
    const surface = window.__zerosHarnessDesignSurface;
    const { frames } = surface.snapshots.peekSnapshot(id).data;
    surface.frames(frames.map(frame => frame.file === "home.html" ? { ...frame, sourceVersion: "c".repeat(24) } : frame));
    surface.lazy.release();
  }, ID);
  await expect(page.locator("[data-sonner-toast]")).toContainText("The frame changed. Try again.");
  check("a different version refuses Delete once and keeps both layers", (await remaining()).every(Boolean));

  await open("&autoLayout&measureManipulation&engineDelayMs=60");
  await select("home-heading");
  await holdRecheck();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText("Before Cut"));
  await page.evaluate(() => {
    const write = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = async text => {
      await write(text);
      await new Promise(resolve => { window.releaseCut = resolve; });
    };
  });
  await page.keyboard.press("Control+x");
  await page.waitForFunction(() => !!window.releaseCut);
  await pickAction();
  await page.evaluate(() => window.releaseCut());
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("Zeros Design selection:");
  await releaseRecheck();
  await expect.poll(remaining).toEqual([false, true]);
  await quiet();
  check("Cut removes only the layer from the key press and keeps the later selection",
    await page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeId, ID) === "home-action");

  await open("&autoLayout&measureManipulation&engineDelayMs=60");
  await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setSelectedTargets(id, [
    { frame: "home.html", nodeId: "home-heading" }, { frame: "pricing.html", nodeId: "pricing-heading" },
  ], { activeFrame: "home.html" }), ID);
  await canvas.focus();
  await holdRecheck();
  await page.keyboard.press("Control+d");
  await releaseRecheck();
  await expect.poll(() => page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id]
    .selectedTargets.map(target => target.nodeId).sort(), ID)).toEqual([expect.stringMatching(/^home-heading-copy-/), expect.stringMatching(/^pricing-heading-copy-/)]);
  check("Duplicate waits for both selected frames before copying either layer", true);

  await open("&autoLayout&measureManipulation&engineDelayMs=60");
  const positions = () => page.evaluate(() => {
    const doc = new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html");
    return ["home-heading", "home-action"].map((id) => {
      const { left, top } = doc.querySelector(`[data-oid="${id}"]`).style;
      return [left, top];
    });
  });
  await select("home-heading", "home-action");
  await page.keyboard.down("ArrowRight");
  await expect(layer("home-heading")).toHaveCSS("left", "17px");
  await holdRecheck();
  await page.keyboard.up("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("ArrowRight");
  await releaseRecheck();
  await expect.poll(positions).toEqual([["18px", "30px"], ["198px", "30px"]]);
  await fits("home-heading");
  await fits("home-action");
  check("arrows during a frame recheck move both layers by the full distance", true);
  await quiet();
  await page.keyboard.press("Control+z");
  await expect.poll(positions).toEqual([["17px", "20px"], ["197px", "20px"]]);
  await page.keyboard.press("Control+z");
  await expect.poll(positions).toEqual([["16px", "20px"], ["196px", "20px"]]);
  check("Escape drops only the waiting key and Undo returns both layers to their start", await page.locator("[data-sonner-toast]").count() === 0);

  await open("&autoLayout&measureManipulation&engineDelayMs=200");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.hold("design.transaction.apply"));
  await select("home-heading");
  await page.keyboard.down("Control");
  await page.keyboard.down("ArrowRight");
  await expect(layer("home-heading")).toHaveCSS("width", "81px");
  await holdRecheck();
  await page.keyboard.up("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await releaseRecheck();
  await page.locator('[data-design-frame="home.html"][data-design-preparing]').waitFor({ state: "detached" });
  for (let press = 2; press < 20; press++) await page.keyboard.press("ArrowRight");
  await page.keyboard.up("Control");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.transaction.apply"));
  await expect.poll(() => page.evaluate(() => {
    const doc = new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html");
    return doc.querySelector('[data-oid="home-heading"]').style.width;
  })).toBe("100px");
  await expect(layer("home-heading")).toHaveCSS("width", "100px");
  check("all twenty keyboard resize steps count across a refresh and a slow save", await page.locator("[data-sonner-toast]").count() === 0);
  await page.evaluate(() => localStorage.clear());
}
