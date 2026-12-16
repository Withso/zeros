import { expect } from "@playwright/test";

/** A Local first message sent while its new workspace is still setting up
 * waits as a row in the queue card under "Waiting for workspace", and the
 * composer is free for the next message. Edit returns it to the composer,
 * Delete cancels it, and once setup finishes it sends exactly once. */
export async function runParkedFirstTurnSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${harnessBase}/harness-composer-send-failures.html?parked-first-turn`);
  const fixture = (name, ...args) => page.evaluate(([name, args]) => {
    const value = window.composerSendFailureFixture[name];
    return typeof value === "function" ? value(...args) : value;
  }, [name, args]);
  const editor = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
  const card = page.locator("[data-queued-messages]:visible");
  const row = card.locator('[data-queued-id="parked-first-turn"]');
  const first = "Fix the flaky upload test and explain the cause";
  const next = "Also check the retry path";

  await editor.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Enter");
  await expect(card.getByText("Waiting for workspace", { exact: true })).toBeVisible();
  await expect(row).toHaveText(first);
  await expect(editor).toHaveText("");
  expect(await fixture("parked", 1)).toBe(first);
  expect(await fixture("sends")).toBe(0);
  await page.keyboard.type(next);
  await expect(row).toHaveText(first);
  expect(await fixture("armed", 1)).toBe(true);
  await page.screenshot({ path: ".context/parked-first-turn.png" });
  check("A first message sent during setup waits as a queue row under Waiting for workspace, and typing the next one keeps it", true);

  await page.getByRole("button", { name: "Remount chat", exact: true }).click();
  await expect(row).toHaveText(first);
  await expect(editor).toHaveText(next);
  check("The waiting row and the next draft both survive a remount", true);

  await row.hover();
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(editor).toContainText(first);
  await expect(editor).toContainText(next);
  expect(await fixture("armed", 1)).toBe(false);
  await page.keyboard.press("Enter");
  await expect(row).toContainText(first);
  await expect(row).toContainText(next);
  await expect(editor).toHaveText("");
  check("Edit returns the waiting message to the composer ahead of the next one, and Send parks them again", true);

  await row.hover();
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(await fixture("parked", 1)).toBe(null);
  expect(await fixture("armed", 1)).toBe(false);
  await fixture("finishSetup");
  await page.waitForTimeout(300);
  expect(await fixture("sends")).toBe(0);
  check("Delete cancels the waiting message: finishing setup sends nothing", true);

  await editor.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Enter");
  await expect.poll(() => fixture("sends")).toBe(1);
  await expect(card).toHaveCount(0);
  check("Without setup to wait for, Send goes straight out", true);
  expect(errors).toEqual([]);
}

/** Setup finishing sends the waiting row exactly once, from the row, while the
 * composer keeps the next draft. */
export async function runParkedFirstTurnSendSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${harnessBase}/harness-composer-send-failures.html?parked-first-turn`);
  const fixture = (name, ...args) => page.evaluate(([name, args]) => {
    const value = window.composerSendFailureFixture[name];
    return typeof value === "function" ? value(...args) : value;
  }, [name, args]);
  const editor = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
  const card = page.locator("[data-queued-messages]:visible");
  const first = "Fix the flaky upload test and explain the cause";
  const next = "Also check the retry path";
  await editor.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Enter");
  await expect(card.locator('[data-queued-id="parked-first-turn"]')).toHaveText(first);
  await page.keyboard.type(next);
  await fixture("finishSetup");
  await expect.poll(() => fixture("sends")).toBe(1);
  await expect(card).toHaveCount(0);
  await expect(page.getByText(first, { exact: true }).filter({ visible: true })).toHaveCount(1);
  await expect(editor).toHaveText(next);
  await page.waitForTimeout(300);
  expect(await fixture("sends")).toBe(1);
  expect(await fixture("parked", 1)).toBe(null);
  check("Setup finishing sends the waiting row exactly once and keeps the next draft in the composer", true);
  expect(errors).toEqual([]);
}
