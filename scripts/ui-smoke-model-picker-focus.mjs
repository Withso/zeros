import { expect } from "@playwright/test";

/** Picking a model (Enter or click) or closing the picker with Escape hands the
 *  keyboard back to the composer: the next keystrokes land in the message. */
export async function checkModelPickerFocus({ page, check }) {
  const composer = page.locator('[data-slot="prompt-input"]:visible');
  const editor = composer.locator('[contenteditable="true"]');
  const pill = composer.getByRole("button", { name: /GPT-/ }).first();
  // The scenario pauses the page clock; the popover's close-time focus step runs on a timer.
  const settle = () => page.clock.runFor(250);
  const typed = async (text) => {
    await settle();
    await editor.evaluate(node => { node.editor?.commands.clearContent(true); });
    await page.keyboard.type(text);
    return editor.innerText();
  };
  await editor.click();
  await pill.click();
  await page.locator("[cmdk-input]").waitFor();
  await page.keyboard.type("sol");
  await page.keyboard.press("Enter");
  await expect(page.locator("[cmdk-input]")).toHaveCount(0);
  const afterEnter = await typed("abc");
  await editor.click();
  await pill.click();
  await page.locator("[cmdk-input]").waitFor();
  await page.keyboard.press("Escape");
  await expect(page.locator("[cmdk-input]")).toHaveCount(0);
  const afterEscape = await typed("xyz");
  // A click elsewhere keeps that click's focus: the picker does not pull it back.
  await editor.click();
  await pill.click();
  await page.locator("[cmdk-input]").waitFor();
  await page.getByRole("button", { name: "Remount chat" }).focus();
  await page.mouse.click(5, 300);
  await expect(page.locator("[cmdk-input]")).toHaveCount(0);
  await settle();
  const outsideStaysOut = await editor.evaluate(node => !node.contains(document.activeElement));
  check("Model picker returns focus to the composer after Enter and Escape, and not after an outside click",
    afterEnter.includes("abc") && afterEscape.includes("xyz") && outsideStaysOut);
}
