/* global window */
import { expect } from "@playwright/test";

/** ↑ and ↓ in the real chat's empty message box, for all three placements. */
export async function checkPromptRecall({ page, check, harnessBase, screenshotDir }) {
  const editor = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
  const chat = name => page.getByRole("button", { name, exact: true }).click();
  const post = (index, text, more) => page.evaluate(([index, text, more]) => window.composerSendFailureFixture.post(index, text, more), [index, text, more]);
  const draft = index => page.evaluate(index => window.composerSendFailureFixture.draft(index), index);
  for (const [index, placement, other] of [[0, "Cloud", "Local"], [1, "Local", "Cloud"], [2, "Organization local", "Local"]]) {
    await page.goto(`${harnessBase}/harness-composer-send-failures.html`);
    // An earlier check can leave a saved draft behind.
    for (const name of [other, placement]) {
      await chat(name);
      await editor.fill("");
    }
    await editor.click();
    await page.keyboard.press("ArrowUp");
    await expect(editor).toBeEmpty();
    for (const text of ["Run the tests", "Fix the first failure\nand run them again"]) {
      await editor.fill(text);
      await page.keyboard.press("Enter");
      await expect(editor).toBeEmpty();
    }
    await post(index, "Create PR", { autoAction: "create-pr" });
    await post(index, "Fix the first failure\nand run them again");

    await page.keyboard.press("ArrowUp");
    await expect(editor).toHaveText(/Fix the first failure\s+and run them again/);
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/prompt-recall-${index}.png` });
    await page.keyboard.press("ArrowUp");
    await expect(editor).toHaveText("Run the tests");
    await page.keyboard.press("ArrowUp");
    await expect(editor).toHaveText("Run the tests");
    expect(await draft(index)).toBe("");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(editor).toBeEmpty();

    // Another chat finds its own box, and this one is empty again.
    await page.keyboard.press("ArrowUp");
    await chat(other);
    await expect(editor).toBeEmpty();
    await chat(placement);
    await expect(editor).toBeEmpty();

    await editor.click();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.type(" once more");
    await expect(editor).toHaveText("Run the tests once more");
    await page.keyboard.press("ArrowUp");
    await expect(editor).toHaveText("Run the tests once more");
    expect(await draft(index)).toBe("Run the tests once more");
    await page.keyboard.press("Enter");
    await expect(editor).toBeEmpty();
    expect(await page.evaluate(() => window.composerSendFailureFixture.sentTexts.at(-1))).toBe("Run the tests once more");

    await page.evaluate(index => window.composerSendFailureFixture.queue(index, "This one waits"), index);
    await editor.click();
    await page.keyboard.press("ArrowUp");
    await expect(page.locator("[data-queued-id]:visible")).toHaveClass(/(?:^|\s)bg-bg2-hover(?:\s|$)/);
    await expect(editor).toBeEmpty();
  }
  check("↑ in an empty composer brings earlier prompts back for Local, organization-local and cloud chats, never Zeros' own, and saves none as a draft", true);
}
