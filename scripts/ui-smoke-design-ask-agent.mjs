/* global document, localStorage */
import { expect } from "@playwright/test";

// Ask agent (harness `?workbench`: the real conversation pane beside the
// Design tab, which opens with one chat). Ask agent moves that chat's own composer over the canvas, draft and all, and
// leaves Bring back in the column; ⌘L opens it from the canvas and closes it
// from the composer; typing there never edits the canvas.
// DESIGN_ASK_SHOTS=<dir> saves a picture of the open composer for review.
export async function runDesignAskAgentSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const storage = await page.evaluate(() => Object.entries(localStorage));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?workbench`, { waitUntil: "networkidle" });
    const canvas = page.locator('[data-design-retained-workspace="ws_design_harness"]');
    const viewport = canvas.locator("[data-design-canvas-viewport]");
    await viewport.waitFor({ state: "visible" });
    await canvas.locator('iframe[data-design-document-buffer="displayed"]').first().waitFor();
    const ask = canvas.locator("[data-design-ask-agent]");
    const column = page.getByRole("region", { name: "Agent Workspace", exact: true });
    const columnComposer = column.locator('[data-composer-ask="composer"]');
    await expect(columnComposer).toBeVisible();
    await expect(ask).toBeEnabled();
    const editor = columnComposer.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.type("Make the hero shorter");

    await ask.click();
    const slot = canvas.locator("[data-design-canvas-ask]");
    const slotComposer = slot.locator('[data-composer-ask="composer"]');
    await expect(slotComposer).toBeVisible();
    check("the chat's composer moves onto the canvas", (await column.locator('[data-composer-ask="composer"]').count()) === 0);
    check("its draft comes with it", (await slotComposer.textContent())?.includes("Make the hero shorter") === true);
    check(
      "the caret lands in it",
      await page.evaluate(() => Boolean(document.activeElement?.closest("[data-design-canvas-ask]"))),
    );
    check("the button shows it is open", (await ask.getAttribute("aria-pressed")) === "true");
    const placeholder = column.locator("[data-canvas-composer-placeholder]");
    check("the chat column says where it went", await placeholder.isVisible());
    if (process.env.DESIGN_ASK_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_ASK_SHOTS}/ask-agent-open.png` });

    const frames = await canvas.locator("[data-design-frame]").count();
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Delete");
    check("typing in the composer never edits the canvas", (await canvas.locator("[data-design-frame]").count()) === frames);

    await page.keyboard.press("ControlOrMeta+l");
    await expect(slot).toHaveCount(0);
    await expect(columnComposer).toBeVisible();
    check("⌘L in the composer sends it back to the chat", (await columnComposer.textContent())?.includes("Make the hero short") === true);
    check(
      "and hands the keyboard back to the canvas",
      await page.evaluate(() => Boolean(document.activeElement?.closest("[data-design-workspace-surface]"))),
    );

    await page.keyboard.press("ControlOrMeta+l");
    await expect(slotComposer).toBeVisible();
    check("⌘L on the canvas opens Ask agent", true);
    await placeholder.getByRole("button", { name: "Bring back" }).click();
    await expect(slot).toHaveCount(0);
    await expect(columnComposer).toBeVisible();
    check("Bring back returns the composer and closes Ask agent", (await ask.getAttribute("aria-pressed")) === "false");
  } finally {
    await page.evaluate((entries) => {
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, storage);
  }
}
