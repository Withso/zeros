import { chooseMoreTool } from "./ui-smoke-design-helpers.mjs";
/* global document, localStorage, requestAnimationFrame */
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
    const tools = canvas.locator("[data-design-canvas-tools-rail]");
    const column = page.getByRole("region", { name: "Agent Workspace", exact: true });
    const columnComposer = column.locator('[data-composer-ask="composer"]');
    await expect(columnComposer).toBeVisible();
    await expect(tools).not.toHaveAttribute("inert");
    const editor = columnComposer.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.type("Make the hero shorter");

    await chooseMoreTool(page, "Ask agent");
    const slot = canvas.locator("[data-design-canvas-ask]");
    const slotComposer = slot.locator('[data-composer-ask="composer"]');
    await expect(slotComposer).toBeVisible();
    check("the chat's composer moves onto the canvas", (await column.locator('[data-composer-ask="composer"]').count()) === 0);
    check("its draft comes with it", (await slotComposer.textContent())?.includes("Make the hero shorter") === true);
    check(
      "the caret lands in it",
      await page.evaluate(() => Boolean(document.activeElement?.closest("[data-design-canvas-ask]"))),
    );
    check("the toolbar is inert while the composer is open", (await tools.getAttribute("inert")) !== null);
    const placeholder = column.locator("[data-canvas-composer-placeholder]");
    check("the chat column says where it went", await placeholder.isVisible());
    if (process.env.DESIGN_ASK_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_ASK_SHOTS}/ask-agent-open.png` });

    // The harness opens with the hero heading selected.
    const heading = canvas.frameLocator('iframe[data-design-document-buffer="displayed"]').first().locator('[data-oid="home-heading"]');
    await expect(heading).toHaveCount(1);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Delete");
    // Delete and tool keys on the composer buttons must stay off the canvas.
    await slotComposer.locator("button").last().focus();
    await page.keyboard.press("Delete");
    await page.keyboard.press("v");

    // Key handlers run synchronously; two painted frames let any state they set render.
    await paintedFrames(page);
    check("keys in the composer never edit the canvas", (await heading.count()) === 1);
    check("nor switch its tool", (await viewport.getAttribute("data-design-active-tool")) === "select");
    const world = canvas.locator("[data-design-canvas-world]");
    const camera = await world.getAttribute("style");
    await slotComposer.hover();
    await page.mouse.wheel(0, 240);
    // The wheel event is delivered before mouse.wheel resolves; a pan would
    // land in the next frames.
    await paintedFrames(page);
    check("scrolling over the composer leaves the canvas still", (await world.getAttribute("style")) === camera);
    await slotComposer.locator('[contenteditable="true"]').first().focus();

    // With no editor menu left to close, Escape returns the draft to chat.
    await page.keyboard.press("Escape");
    await expect(slot).toHaveCount(0);
    await expect(columnComposer).toContainText("Make the hero short");
    await expect(heading).toHaveCount(1);
    await viewport.focus();
    await page.keyboard.press("ControlOrMeta+l");
    await expect(slotComposer).toBeVisible();
    await slotComposer.locator('[contenteditable="true"]').first().focus();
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
    check(
      "⌘L on the canvas opens Ask agent",
      (await tools.getAttribute("inert")) !== null &&
        (await page.evaluate(() => Boolean(document.activeElement?.closest("[data-design-canvas-ask]")))),
    );
    await placeholder.getByRole("button", { name: "Bring back" }).click();
    await expect(slot).toHaveCount(0);
    await expect(columnComposer).toBeVisible();
    check("Bring back returns the composer and closes Ask agent", (await tools.getAttribute("inert")) === null);
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[data-composer-ask="composer"]')))).toBe(true);
    check("and puts the caret back in it", true);
  } finally {
    await page.evaluate((entries) => {
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, storage);
  }
}

function paintedFrames(page) {
  return page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
