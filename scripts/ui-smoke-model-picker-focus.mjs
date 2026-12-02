import { expect } from "@playwright/test";

/** Picking a model (Enter or click) or closing the picker with Escape hands the
 *  keyboard back to the composer: the next keystrokes land in the message. */
export async function checkModelPickerFocus({ page, check }) {
  const editor = page.locator('[contenteditable="true"]').first();
  const pill = page.getByRole("button", { name: /GPT-6\.1 Sol|GPT-/ }).first();
  // The scenario pauses the page clock; the editor focuses on a timer.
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
  check("Model picker returns focus to the composer after Enter and Escape", afterEnter.includes("abc") && afterEscape.includes("xyz"));
}
