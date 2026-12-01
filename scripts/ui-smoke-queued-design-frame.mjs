import { expect } from "@playwright/test";

export async function runQueuedDesignFrameSmoke({ page, check }) {
  const base = new URL("/apps/desktop/src/renderer/harnesses/harness-pr-actions.html", page.url());
  base.search = "?composer=1&holdPrompt=1&draftRace=frame";
  await page.goto(base.href);
  const composer = page.locator(".composer-pm:visible");
  const prompts = () => page.evaluate(() => window.prActionsFixture.requests.filter(request => request.type === "AGENT_PROMPT"));
  await page.evaluate(() => window.prActionsFixture.prepareSession());
  await expect(composer).toHaveText("Draft held during send preparation");
  await page.evaluate(() => window.prActionsFixture.startRunningPrompt());
  await expect.poll(prompts).toHaveLength(1);

  await page.evaluate(() => window.prActionsFixture.releaseDraftPreparation());
  await composer.press("Enter");
  const edit = page.getByRole("button", { name: "Edit", exact: true });
  await edit.click();
  await expect(composer).not.toContainText("design-frame.html.md");
  await expect(page.locator("[data-composer-design-hint]")).toHaveText("Frame · Start here");
  await composer.evaluate((editor) => {
    const text = editor.querySelector("p").firstChild;
    const selection = window.getSelection();
    selection.setBaseAndExtent(text, 0, text, text.length);
  });
  await page.keyboard.insertText("Edited follow-up");
  await expect(composer).toContainText("Edited follow-up");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Edited follow-up", { exact: true })).toBeVisible();
  expect(await prompts()).toHaveLength(1);
  await page.evaluate(() => window.prActionsFixture.completePrompt());
  await expect.poll(prompts).toHaveLength(2);
  const [, submitted] = await prompts();
  expect(submitted.prompt[0].text).toContain("Edited follow-up");
  expect(submitted.prompt.filter(block => block.text?.includes("design-frame.html.md"))).toHaveLength(1);
  expect(submitted.prompt.some(block => block.text?.includes("design-frame.html.png"))).toBe(false);
  check("Saving the edited follow-up attaches the selected frame once without a manual chip", true);
}
