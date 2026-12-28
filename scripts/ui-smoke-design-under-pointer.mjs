import { expect } from "@playwright/test";
import { openDesignFramesAtRest } from "./ui-smoke-design-source-surfaces.mjs";

/** Command+click in a frame that only shows its picture selects the layer
 * under the pointer, never the frame. */
export async function runDesignUnderPointerSmoke({ page: parent, check }) {
  for (const [tab, query] of [["today's tab", "layoutGestures"], ["the new tab", "layoutGestures&newDesignTab"]]) {
    const { page, editor, picture, hold, release, close } = await openDesignFramesAtRest(parent, query);
    const selected = () => page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace.ws_design_harness.selectedTargets
      .map(({ frame, nodeId }) => nodeId ?? frame));
    const press = async ({ x, y }, ...keys) => {
      for (const key of keys) await page.keyboard.down(key);
      await page.mouse.move(x, y, { steps: 3 });
      await page.mouse.down();
      await page.mouse.up();
      for (const key of keys) await page.keyboard.up(key);
    };
    try {
      const open = async (nodeId) => {
        await page.evaluate((nodeId) => window.__zerosHarnessDesignSurface.ui.getState().setSelection("ws_design_harness", "home.html", nodeId), nodeId);
        await expect(editor).toHaveCount(1);
      };
      await open("home-heading");
      const middle = async (oid) => {
        const box = await editor.contentFrame().locator(`[data-oid="${oid}"]`).boundingBox();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      const heading = await middle("home-heading"), action = await middle("home-action");
      await picture();
      hold();
      await press(heading, "Meta");
      await page.waitForTimeout(200);
      expect(await selected(), "the frame isn't selected while it opens").toEqual([]);
      release();
      await expect.poll(selected).toEqual(["home-heading"]);
      check(`${tab}: Command and a click select the layer under the pointer when nothing was selected`, true);

      await picture();
      hold();
      await press(heading, "Meta");
      await press(action, "Meta");
      release();
      await expect.poll(selected).toEqual(["home-action"]);
      await page.waitForTimeout(300);
      expect(await selected()).toEqual(["home-action"]);
      check(`${tab}: of two such clicks the last one counts`, true);

      await picture();
      hold();
      await press(heading, "Meta");
      await press({ x: 1000, y: 780 });
      release();
      await page.waitForTimeout(600);
      expect(await selected()).toEqual([]);
      check(`${tab}: a click beside the frames ends the search`, true);

      const readAgain = (whole, errors = {}) => page.evaluate(async ([whole, errors]) => {
        const state = "/apps/desktop/src/renderer/features/design-workspace/state";
        const { designWorkspaceSnapshotCache: cache } = await import(`${state}/design-workspace-cache.ts`);
        const { normalizeDesignPagesSnapshot } = await import("/packages/protocol/src/design-pages.ts");
        const { preparation: _, ...data } = cache.peekSnapshot("ws_design_harness").data;
        cache.setData("ws_design_harness", whole ? data : { ...data, preparation: { revision: "r".repeat(64), epoch: 2, errors,
          current: data.frames.filter(({ file }) => file !== "home.html").map(({ file }) => file),
          descriptions: normalizeDesignPagesSnapshot(data).frames.map(({ sourceVersion: _s, nodeCount: _n, layerCount: _l, modifiedAt: _m, instances: _i, ...rest }) => ({ ...rest, preparation: "unprepared" })) } });
      }, [whole, errors]);
      await open("home-action");
      await readAgain(false);
      await expect(page.locator('[data-design-frame="home.html"][data-design-preparing]')).toHaveCount(1);
      await press(heading, "Meta");
      await page.waitForTimeout(200);
      expect(await selected()).toEqual(["home-action"]);
      await readAgain(true);
      await expect.poll(selected).toEqual(["home-heading"]);
      check(`${tab}: the same while the frame's file is read again`, true);

      await open("home-action");
      await readAgain(false, { "home.html": "It has an error." });
      await expect(page.locator('[data-design-frame="home.html"][data-design-preparing]')).toHaveCount(1);
      await press(heading, "Meta");
      await expect.poll(selected).toEqual(["home.html"]);
      check(`${tab}: a frame that can't open, because its file has an error, is selected itself`, true);
    } finally { await close(); }
  }
}
