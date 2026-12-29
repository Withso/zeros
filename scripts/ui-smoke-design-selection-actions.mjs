import { expect } from "@playwright/test";
import { runDesignFlowGroupSmoke } from "./ui-smoke-design-flow-group.mjs";

// The new Design tab (a staff switch, off by default): what acts on all that
// is selected, and what ⌘K does with a frame: play it, save it as a picture.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";

export async function runDesignSelectionActionsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const frame = (file) => page.locator(`[data-design-frame="${file}"]`);
  const inside = (file, oid) => page.frameLocator(`[data-design-frame="${file}"] iframe[data-design-document-ready]`).first().locator(`[data-oid="${oid}"]`);
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?${query}&panelClosed`, { waitUntil: "networkidle" });
    await frame("pricing.html").locator("iframe[data-design-document-ready]").first().waitFor({ timeout: 30_000 });
  };
  const select = (targets) => page.evaluate(async ([id, to]) => {
    const { useDesignWorkspaceUiStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    useDesignWorkspaceUiStore.getState().setSelectedTargets(id, to);
    document.querySelector("[data-design-canvas-viewport]").focus();
  }, [ID, targets]);
  const selected = () => page.evaluate(async (id) => {
    const { designWorkspaceView } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    return designWorkspaceView(id).selectedTargets;
  }, ID);

  await runDesignFlowGroupSmoke({ page, check });
  await open("newDesignTab&palette");
  await expect.poll(() => page.evaluate(async (id) => {
    const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
    const { frames } = useDesignRuntimeStore.getState().byWorkspace[id] ?? {};
    return Boolean(frames?.["home.html"]?.snapshot && frames["pricing.html"]?.snapshot);
  }, ID), { timeout: 15_000 }).toBe(true);
  await select([{ frame: "home.html", nodeId: "home-heading" }, { frame: "pricing.html", nodeId: "pricing-heading" }]);
  await page.keyboard.press("Delete");
  await expect(inside("home.html", "home-heading")).toHaveCount(0);
  await expect(inside("pricing.html", "pricing-heading")).toHaveCount(0);
  check("Delete takes the selected layers of every frame", true);
  await expect.poll(() => page.evaluate(() => window.__zerosHarnessDesignTransactions ?? 0)).toBe(2);
  check("each frame is saved as one step", true);
  await page.keyboard.press("Delete");
  await page.waitForTimeout(300);
  check("afterwards nothing is selected, and the key takes no frame", (await selected()).length === 0 && await page.locator("[data-design-frame]").count() > 1 &&
    await page.evaluate(() => window.__zerosHarnessDesignTransactions) === 2, JSON.stringify(await selected()));

  const command = async (words) => {
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox").fill(words);
    await page.getByRole("option", { name: words, exact: true }).click();
  };
  await select([{ frame: "home.html" }]);
  const [file] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), command("Save as PNG")]);
  check("⌘K saves the frame as a picture", file.suggestedFilename().endsWith(".png"), file.suggestedFilename());
  await command("Play the frame");
  await expect(page.locator('[data-design-frame="home.html"][data-design-frame-playing]')).toHaveCount(1);
  await command("Stop playing");
  await expect(page.locator("[data-design-frame-playing]")).toHaveCount(0);
  check("⌘K plays the frame and stops it", true);

  // A layer that controls drive, beside one in another frame.
  await open("styleOrigins&componentOptions&newDesignTab");
  const question = page.locator("[data-design-bound-delete]");
  for (const [answer, order] of [["Cancel", 1], ["Delete", -1]]) {
    await select([{ frame: "home.html", nodeId: "home-note" }, { frame: "pricing.html", nodeId: "cc-chips" }].sort(() => order));
    await page.keyboard.press("Delete");
    await expect(question).toHaveCount(1);
    const quiet = await page.evaluate(() => window.__zerosHarnessDesignTransactions ?? 0) === 0;
    await question.getByRole("button", { name: answer }).click();
    await expect(question).toHaveCount(0);
    if (answer === "Cancel") check("where controls drive a layer it asks before anything goes, and Cancel keeps all", quiet && (await selected()).length === 2 &&
      await inside("home.html", "home-note").count() === 1 && await inside("pricing.html", "cc-chips").count() === 1);
  }
  await expect(inside("home.html", "home-note")).toHaveCount(0);
  await expect(inside("pricing.html", "cc-chips")).toHaveCount(0);
  check("one answer is for every frame", true);

  // Last: these pages leave a directory of their own behind.
  await open("selectionReferences&scopedMutations&measureContinuity&engineDelayMs=0&newDesignTab");
  await select([{ frame: "home.html" }, { frame: "pricing.html" }]);
  await page.keyboard.press("Delete");
  await expect(page.locator("[data-design-frame]")).toHaveCount(0);
  check("Delete takes every selected frame", (await selected()).length === 0);

  await open("selectionReferences&scopedMutations&measureContinuity&engineDelayMs=0");
  await select([{ frame: "home.html" }, { frame: "pricing.html" }]);
  await page.keyboard.press("Delete");
  await expect(page.locator("[data-design-frame]")).toHaveCount(1);
  check("without the staff switch Delete takes one frame, as today", true);
}
