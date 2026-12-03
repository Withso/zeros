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
  await expect(composer).toHaveText("Draft held during send preparation");
  const pill = page.locator("[data-composer-design-pill]");
  await expect(pill).toHaveText("Frame");
  const pillBox = await pill.boundingBox();
  const editorBox = await composer.boundingBox();
  expect(pillBox.width, "short frame pill fits its label").toBeLessThan(editorBox.width / 2);
  const remove = pill.getByRole("button", { name: "Remove Frame", exact: true });
  const jump = pill.getByRole("button", { name: "Show Frame in Design", exact: true });
  await remove.hover();
  await expect(remove.locator(".lucide-x")).toHaveCSS("opacity", "1");
  const removeBox = await remove.boundingBox();
  const jumpBox = await jump.boundingBox();
  expect(removeBox.x + removeBox.width).toBeLessThanOrEqual(jumpBox.x);
  check("The frame pill fits its label and exposes separate remove and jump targets", true);
  await composer.fill("Edited follow-up");
  await expect(composer).toHaveText("Edited follow-up");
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
