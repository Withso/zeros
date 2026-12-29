import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): ⌘D and Delete take all
// that is selected in several frames, as one change with one Undo, which also
// brings back what was selected.
// DESIGN_COPY_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const HOME = "home.html", PRICING = "pricing.html";
const BOTH = `${HOME}#,${PRICING}#`, COPIES = "copy-1.html#,copy-2.html#";
const HEADINGS = [[HOME, "home-heading"], [PRICING, "pricing-heading"]];

export async function runDesignCopySeveralSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const shot = async (name) => {
    if (process.env.DESIGN_COPY_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_COPY_SHOTS}/${name}.png` });
  };
  /** "file x y" of each frame, in the order of the page. */
  const frames = () => page.evaluate(async (id) => {
    const { designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    return designWorkspaceSnapshotCache.peekSnapshot(id).data.frames.map(({ file, x, y }) => `${file} ${x} ${y}`);
  }, ID);
  const selected = () => page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id]
    .selectedTargets.map(({ frame, nodeId }) => `${frame}#${nodeId ?? ""}`).sort().join(), ID);
  const select = (...targets) => page.evaluate(async ([workspaceId, targets]) => {
    const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
    const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
    await selectDesignTargets({ workspaceId, folder: useDesignRuntimeStore.getState().byWorkspace[workspaceId].folder, targets });
  }, [ID, targets.map(([frame, nodeId]) => nodeId ? { frame, nodeId } : { frame })]);
  /** How often each heading is there. A frame that is replaced this moment shows nothing. */
  const headings = () => Promise.all(HEADINGS.map(([file, id]) =>
    page.frameLocator(`[data-design-frame="${file}"] iframe[data-design-document-buffer="displayed"]`).locator(`[data-oid^="${id}"]`).count().catch(() => -1)));
  const press = async (...keys) => {
    await canvas.focus();
    for (const key of keys) await page.keyboard.press(key);
  };

  await page.goto(`${origin}/${HARNESS}?autoLayout&layoutGestures&measureManipulation&engineDelayMs=60&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  for (const file of [HOME, PRICING]) await page.locator(`[data-design-frame="${file}"] iframe[data-design-document-ready]`).first().waitFor({ timeout: 30_000 });
  await page.evaluate(([id, camera]) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, camera), [ID, { zoom: 0.18, panX: 60, panY: 160 }]);

  const before = await frames(), after = [...before, "copy-1.html 3120 0", "copy-2.html 4680 0"];
  await select([HOME], [PRICING]);
  await press("ControlOrMeta+d");
  await expect.poll(selected).toBe(COPIES);
  await expect.poll(frames).toEqual(after);
  check("two frames get their copies side by side, and the copies are selected", true);
  await shot("1-copies");

  await press("ControlOrMeta+z");
  await expect.poll(frames).toEqual(before);
  await expect.poll(selected).toBe(BOTH);
  check("one undo takes both back and selects the frames again", true);
  await press("ControlOrMeta+Shift+z");
  await expect.poll(frames).toEqual(after);
  await expect.poll(selected).toBe(COPIES);
  check("one redo brings both, selected", true);

  await press("Backspace");
  await expect.poll(frames).toEqual(before);
  await expect.poll(selected).toBe("");
  await press("ControlOrMeta+z");
  await expect.poll(frames).toEqual(after);
  await expect.poll(selected).toBe(COPIES);
  check("both can go together, and one undo brings them back, selected", true);
  await press("ControlOrMeta+z");
  await expect.poll(frames).toEqual(before);

  // The copies don't exist yet when Delete is pressed. It is still about them.
  await select([HOME], [PRICING]);
  await press("ControlOrMeta+d", "Backspace");
  await expect.poll(selected).toBe("");
  await page.waitForTimeout(500);
  check("a delete right after takes the copies, not the frames", (await frames()).join() === before.join(), (await frames()).join());

  await select(...HEADINGS);
  await press("ControlOrMeta+d");
  await expect.poll(headings).toEqual([2, 2]);
  await expect.poll(selected).toMatch(/^home\.html#home-heading-copy-[\w-]+,pricing\.html#pricing-heading-copy-[\w-]+$/);
  check("layers of two frames are copied in each, and the copies are selected", true);
  await shot("2-layers");
  await press("ControlOrMeta+z");
  await expect.poll(headings).toEqual([1, 1]);
  await expect.poll(selected).toBe(`${HOME}#home-heading,${PRICING}#pricing-heading`);
  check("one undo takes them out of both frames and selects the layers again", true);

  await select([HOME], HEADINGS[1]);
  await press("ControlOrMeta+d");
  await expect.poll(headings).toEqual([1, 2]);
  await expect.poll(async () => (await frames()).length).toBe(3);
  await press("ControlOrMeta+z");
  await expect.poll(headings).toEqual([1, 1]);
  await expect.poll(frames).toEqual(before);
  await expect.poll(selected).toBe(`${HOME}#,${PRICING}#pricing-heading`);
  check("a frame and a layer of another go together too", await page.locator("[data-sonner-toast]").count() === 0);

  // One is deleted after the other, and the undo comes before the last.
  await select(...HEADINGS);
  await press("Backspace", "ControlOrMeta+z");
  await page.waitForTimeout(500);
  await expect.poll(headings).toEqual([1, 1]);
  await expect.poll(selected).toBe(`${HOME}#home-heading,${PRICING}#pricing-heading`);
  await press("ControlOrMeta+Shift+z");
  await expect.poll(headings).toEqual([0, 0]);
  await press("ControlOrMeta+z");
  await expect.poll(headings).toEqual([1, 1]);
  check("an undo right after a delete brings all of it back, and redo takes all of it again", true);

  // A frame may be a picture by now, so its file is looked at.
  const lefts = () => page.evaluate(() => [...new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html")
    .querySelectorAll('[data-oid^="home-heading"]')].map(({ style }) => style.left));
  const atHome = () => lefts().then(({ length }) => length);
  await expect.poll(selected).toBe(`${HOME}#home-heading,${PRICING}#pricing-heading`);
  await select(HEADINGS[0], [HOME, "home-copy"]);
  await press("Backspace");
  await expect.poll(atHome).toBe(0);
  await press("ControlOrMeta+z");
  await expect.poll(atHome).toBe(1);
  await expect.poll(selected).toBe(`${HOME}#home-copy,${HOME}#home-heading`);
  await press("ControlOrMeta+Shift+z");
  await expect.poll(atHome).toBe(0);
  await expect.poll(selected).toBe("");
  await press("ControlOrMeta+z");
  await expect.poll(atHome).toBe(1);
  check("a redo of a delete leaves nothing selected that is gone", true);
  await expect.poll(selected).toBe(`${HOME}#home-copy,${HOME}#home-heading`);
  await press("Backspace", "ControlOrMeta+z");
  await expect.poll(async () => `${await selected()} ${await atHome()}`).toBe(`${HOME}#home-copy,${HOME}#home-heading 1`);
  check("an undo that comes while the delete is saved selects the layers too", true);

  // The copy isn't saved yet when the arrow key comes. It is still about it.
  await select(HEADINGS[0]);
  await press("ControlOrMeta+d", "ArrowRight");
  await expect.poll(lefts).toEqual(["16px", "17px"]);
  await select([HOME]);
  await press("ControlOrMeta+d", "ArrowRight", "ArrowRight");
  const [copy, x] = after[2].split(" ");
  await expect.poll(async () => (await frames()).map((frame) => frame.replace(/^copy-\d+/, "copy")))
    .toEqual([...before, `${copy.replace("-1", "")} ${Number(x) + 2} 0`]);
  check("an arrow key right after a copy moves the copy, not what was copied", true);

  const copies = () => page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.snapshot().frames
    .filter(frame => frame.file.startsWith("copy-")));
  await select([HOME], [(await copies())[0].file]);
  await press("ControlOrMeta+d");
  await expect.poll(async () => (await copies()).map(frame => frame.title)).toEqual([
    "Launch home copy", "Launch home copy 2", "Launch home copy 3",
  ]);
  check("duplicating a frame and its copy together gives each copy its own number", true);

  // Hold the preview reply before the move enters the save queue. A slow
  // save alone leaves that gap to chance.
  for (const [tab, delay] of [["", 60], ["&newDesignTab&panelClosed", 200]]) {
    await page.goto(`${origin}/${HARNESS}?autoLayout&layoutGestures&measureManipulation&engineDelayMs=${delay}${tab}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor();
    for (const mode of ["held", "released", "queued"]) {
      const held = mode === "held", queued = mode === "queued";
      const moved = queued ? "18px" : "17px";
      await select(HEADINGS[0]);
      await page.locator('[data-design-element-overlay="home-heading"]').first().waitFor();
      await canvas.focus();
      await page.evaluate(async (id) => {
        const { designFrameRuntime } = await import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts");
        const runtime = designFrameRuntime(id, "home.html");
        const preview = runtime.previewStyles;
        const gate = new Promise(resolve => { window.__releaseArrowPreview = resolve; });
        runtime.previewStyles = async function (...args) {
          runtime.previewStyles = preview;
          const result = await preview.apply(this, args);
          await gate;
          return result;
        };
      }, ID);
      await page.keyboard.down("ArrowRight");
      if (!held) await page.keyboard.up("ArrowRight");
      if (queued) await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ControlOrMeta+d");
      if (held) await page.keyboard.up("ArrowRight");
      else await page.keyboard.press("ArrowRight");
      await page.evaluate(() => window.__releaseArrowPreview());
      if (!held) {
        await expect.poll(lefts).toEqual([moved, queued ? "19px" : "18px"]);
        await press("ControlOrMeta+z");
      }
      await expect.poll(lefts).toEqual([moved, moved]);
      await press("ControlOrMeta+z");
      if (queued) {
        await expect.poll(lefts).toEqual([moved]);
        await press("ControlOrMeta+z");
      }
      await expect.poll(lefts).toEqual(["17px"]);
      await press("ControlOrMeta+z");
      await expect.poll(lefts).toEqual(["16px"]);
      check(`Duplicate after a ${mode} arrow keeps each move and undo step (${delay} ms)`, await page.locator("[data-sonner-toast]").count() === 0);
    }
  }
}
