import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): ] brings what is
// selected to the front, [ sends it to the back.
// DESIGN_STACK_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const STATE = "/apps/desktop/src/renderer/features/design-workspace/state";

export async function runDesignFrontAndBackSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const box = (file) => page.locator(`[data-design-frame="${file}"]`);
  const drawn = () => Promise.all(["home.html", "pricing.html"].map((file) => box(file).evaluate((frame) => Number(getComputedStyle(frame).zIndex))));
  const saved = () => page.evaluate(async ([id, state]) => {
    const { designWorkspaceSnapshotCache } = await import(`${state}/design-workspace-cache.ts`);
    return designWorkspaceSnapshotCache.peekSnapshot(id).data.frames.slice(0, 2).map(({ z }) => z);
  }, [ID, STATE]);
  const layer = (id) => page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').locator(`[data-oid="${id}"]`);
  const order = () => layer("home-hero").evaluate((hero) => [...hero.children].map((child) => child.getAttribute("data-oid").slice(5)).join());
  const height = (id) => layer(id).evaluate((node) => node.style.zIndex);
  const shot = async (name) => {
    if (process.env.DESIGN_STACK_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_STACK_SHOTS}/${name}.png` });
  };
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?${query}newDesignTab&panelClosed`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate((id) => {
      const ui = window.__zerosHarnessDesignSurface.ui.getState();
      ui.setViewport(id, { zoom: 0.4, panX: 120, panY: 120 });
      ui.setPanels(id, { propertiesOpen: false, layersDrawerOpen: false });
    }, ID);
  };
  const select = async (...targets) => {
    await page.evaluate(async ([workspaceId, targets, state]) => {
      const { selectDesignTargets } = await import(`${state}/design-selection.ts`);
      const { useDesignRuntimeStore } = await import(`${state}/design-runtime-store.ts`);
      await selectDesignTargets({ workspaceId, folder: useDesignRuntimeStore.getState().byWorkspace[workspaceId].folder, targets });
    }, [ID, targets, STATE]);
    for (const { nodeId } of targets) if (nodeId) await expect(page.locator(`[data-design-element-overlay="${nodeId}"]`)).toBeVisible();
    await canvas.focus();
  };
  const selectLayers = (...ids) => select(...ids.map((nodeId) => ({ frame: "home.html", nodeId })));
  const writes = () => page.evaluate(() => (window.__zerosHarnessFrameMoves ?? []).map((moves) => moves.map(({ frame, to }) => `${frame} ${to.z}`).join()));

  await open("layoutGestures&");
  await select({ frame: "home.html" });
  await page.keyboard.press("]");
  await page.waitForTimeout(200);
  check("a frame that covers nothing keeps its height", (await saved()).join() === "0,1", (await saved()).join());

  // The second frame over the right half of the first.
  await page.evaluate(async ([id, state]) => {
    const { designWorkspaceSnapshotCache, moveDesignFramesCached } = await import(`${state}/design-workspace-cache.ts`);
    const [home, pricing] = designWorkspaceSnapshotCache.peekSnapshot(id).data.frames;
    const from = { x: pricing.x, y: pricing.y, w: pricing.width, h: pricing.height, z: pricing.z };
    await moveDesignFramesCached(id, [{ frame: pricing.file, from, to: { ...from, x: home.x + 300, y: home.y + 200 } }]);
  }, [ID, STATE]);
  await expect.poll(async () => (await box("pricing.html").boundingBox()).x).toBeLessThan((await box("home.html").boundingBox()).x + 200);
  await shot("1-frames");
  const place = await box("home.html").boundingBox();
  await page.keyboard.press("]");
  check("] shows the frame in front at once", (await drawn()).join() === "2,1", (await drawn()).join());
  await expect.poll(async () => (await saved()).join()).toBe("2,1");
  await expect.poll(async () => (await drawn()).join()).toBe("2,1");
  await shot("2-front");
  check("nothing moves and no other frame changes", JSON.stringify(await box("home.html").boundingBox()) === JSON.stringify(place));
  await page.keyboard.press("]");
  await page.waitForTimeout(200);
  check("one press is one write of this frame alone, and none where it is in front already", (await writes()).slice(1).join(" / ") === "home.html 2", (await writes()).join(" / "));

  await select({ frame: "pricing.html" });
  await page.keyboard.press("]");
  await expect.poll(async () => (await saved()).join()).toBe("2,3");
  await page.keyboard.press("[");
  await expect.poll(async () => (await saved()).join()).toBe("2,1");
  check("[ sends a frame behind what it covers", true);
  await page.keyboard.press("]");
  await page.keyboard.press("[");
  await page.keyboard.press("]");
  await expect.poll(async () => (await saved()).join()).toBe("2,3");
  await expect.poll(async () => (await drawn()).join()).toBe("2,3");
  check("keys right after each other wait in line", true);

  await selectLayers("home-copy");
  const before = await order();
  await page.keyboard.press("]");
  await page.waitForTimeout(300);
  check("a layer in a row keeps its place", await order() === before && await height("home-copy") === "", await order());

  await open("autoLayout&layoutGestures&");
  await selectLayers("home-heading");
  await page.keyboard.press("]");
  await expect.poll(order).toBe("copy,action,heading");
  await expect(page.locator('[data-design-element-overlay="home-heading"]')).toBeVisible();
  check("a free layer goes to the front, without a height of its own", await height("home-heading") === "", await height("home-heading"));
  await page.keyboard.press("Control+z");
  await expect.poll(order).toBe("heading,copy,action");
  check("and one undo takes it back", true);

  await page.evaluate(async ([id, state]) => {
    const { applyDesignEditCached, designWorkspaceSnapshotCache } = await import(`${state}/design-workspace-cache.ts`);
    const frame = designWorkspaceSnapshotCache.peekSnapshot(id).data.frames.find(({ file }) => file === "home.html");
    await applyDesignEditCached(id, frame, { schemaVersion: 1, transactionId: crypto.randomUUID(), actor: { kind: "human", id: "desktop" }, intent: "Raise", createdAt: Date.now(),
      operations: [{ operationId: crypto.randomUUID(), type: "node.set-styles", nodeId: "home-copy", styles: { "z-index": "4" }, scope: "auto", responsiveContext: "base", stateContext: "default" }] });
  }, [ID, STATE]);
  await expect.poll(() => height("home-copy")).toBe("4");
  await selectLayers("home-heading", "home-action");
  await page.keyboard.press("]");
  await expect.poll(order).toBe("copy,heading,action");
  await expect.poll(async () => `${await height("home-heading")},${await height("home-action")}`).toBe("4,4");
  check("several go together, above one with a height of its own", await height("home-copy") === "4");
  await page.keyboard.press("Control+z");
  await expect.poll(order).toBe("heading,copy,action");
  await expect.poll(async () => `${await height("home-heading")},${await height("home-action")}`).toBe(",");
  check("order and height are one undo", true);
}
