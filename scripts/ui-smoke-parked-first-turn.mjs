import { expect } from "@playwright/test";

/** Each message sent while a Local chat's new workspace is still setting up
 * waits as its own row in the queue card under "Waiting for workspace", in
 * send order, and the composer is free for the next message. Edit returns only
 * that row to the composer, Delete removes only that row, and once setup
 * finishes the rows send in order, each exactly once. */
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
  const rows = card.locator('[data-queued-id^="parked:"]');
  const first = "Fix the flaky upload test and explain the cause";
  const next = "Also check the retry path";
  const draft = "Then open a pull request";

  await editor.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Enter");
  await expect(card.getByText("Waiting for workspace", { exact: true })).toBeVisible();
  await expect(rows).toHaveText([first]);
  await expect(editor).toHaveText("");
  await page.keyboard.type(next);
  await page.keyboard.press("Enter");
  await expect(rows).toHaveText([first, next]);
  await expect(editor).toHaveText("");
  expect(await fixture("parked", 1)).toEqual([first, next]);
  expect(await fixture("sends")).toBe(0);
  await page.keyboard.type(draft);
  expect(await fixture("armed", 1)).toBe(true);
  await page.screenshot({ path: ".context/parked-first-turn.png" });
  check("Each Send during setup waits as its own queue row under Waiting for workspace, in order, and the composer stays free", true);

  await page.getByRole("button", { name: "Remount chat", exact: true }).click();
  await expect(rows).toHaveText([first, next]);
  await expect(editor).toHaveText(draft);
  check("The waiting rows and the next draft all survive a remount", true);

  await rows.nth(1).hover();
  await rows.nth(1).getByRole("button", { name: "Edit", exact: true }).click();
  await expect(rows).toHaveText([first]);
  await expect(editor).toContainText(next);
  await expect(editor).toContainText(draft);
  expect(await fixture("armed", 1)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveText(first);
  await expect(rows.nth(1)).toContainText(next);
  await expect(rows.nth(1)).toContainText(draft);
  await expect(editor).toHaveText("");
  check("Edit returns only that row to the composer, and Send adds it back as the last row", true);

  await rows.nth(0).hover();
  await rows.nth(0).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText(next);
  expect(await fixture("armed", 1)).toBe(true);
  await rows.nth(0).hover();
  await rows.nth(0).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(await fixture("parked", 1)).toEqual([]);
  expect(await fixture("armed", 1)).toBe(false);
  await fixture("finishSetup");
  await page.waitForTimeout(300);
  expect(await fixture("sends")).toBe(0);
  check("Delete removes only that row; with every row deleted, finishing setup sends nothing", true);

  await editor.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Enter");
  await expect.poll(() => fixture("sends")).toBe(1);
  await expect(card).toHaveCount(0);
  check("Without setup to wait for, Send goes straight out", true);
  expect(errors).toEqual([]);
}

/** Setup finishing sends the waiting rows in order, as separate messages,
 * each exactly once, while the composer keeps the next draft. */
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
  const draft = "Then open a pull request";
  await editor.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Enter");
  await page.keyboard.type(next);
  await page.keyboard.press("Enter");
  await expect(card.locator('[data-queued-id^="parked:"]')).toHaveText([first, next]);
  await page.keyboard.type(draft);
  await fixture("finishSetup");
  await expect.poll(() => fixture("sends")).toBe(2);
  expect(await fixture("sentTexts")).toEqual([first, next]);
  await expect(card).toHaveCount(0);
  await expect(page.getByText(first, { exact: true }).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByText(next, { exact: true }).filter({ visible: true })).toHaveCount(1);
  await expect(editor).toHaveText(draft);
  await page.waitForTimeout(300);
  expect(await fixture("sends")).toBe(2);
  expect(await fixture("parked", 1)).toEqual([]);
  check("Setup finishing sends the waiting rows in order, each exactly once, and keeps the next draft in the composer", true);
  expect(errors).toEqual([]);
}
