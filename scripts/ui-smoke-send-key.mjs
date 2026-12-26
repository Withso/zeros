/* global window */
import { join } from "node:path";
import { expect } from "@playwright/test";

const MOD_ENTER = /(⌘|Ctrl )↵/;

/** "Send messages with" set to ⌘Enter: the rows say what the keys do, and the
 *  message box does it in every placement. */
export async function checkSendKey({ page, check, harnessBase, screenshotDir }) {
  await page.goto(`${harnessBase}/harness-composer-send-failures.html?follow-up&send-key`);
  const rows = page.locator("[data-follow-up-setting]");
  const setting = name => page.getByRole("combobox", { name, exact: true });
  const choose = async (name, option) => {
    await setting(name).click();
    await page.getByRole("option", { name: option, exact: true }).click();
    await expect(setting(name)).toHaveText(option);
  };
  const box = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
  const lines = editor => editor.evaluate(element => [...element.children].map(line => line.textContent));
  const sent = () => page.evaluate(() => window.composerSendFailureFixture.followUps);

  await expect(setting("Send messages with")).toHaveText("Enter");
  await expect(rows).toContainText("↵ sends. ⇧↵ adds a line.");
  await choose("Send messages with", /^(⌘|Ctrl\+)Enter$/);
  await expect(rows).toContainText(/↵ adds a line\. (⌘|Ctrl )↵ sends\./);
  await expect(rows).toContainText("Queue, or steer from the queued message.");

  for (const [index, placement] of [[0, "Cloud"], [1, "Local"], [2, "Organization local"]]) {
    await page.getByRole("button", { name: placement, exact: true }).click();
    await expect(page.getByRole("button", { name: "Send message", exact: true }).filter({ visible: true })).toHaveAttribute("aria-keyshortcuts", /^(Meta|Control)\+Enter$/);
    for (const [behavior, expected] of [["Queue", "queue"], ["Steer", "steer"]]) {
      await choose("Follow-up messages", behavior);
      const before = (await sent()).length;
      await box.fill(`${placement} first`);
      await box.press("Enter");
      await box.pressSequentially("second");
      expect(await lines(box)).toEqual([`${placement} first`, "second"]);
      if (screenshotDir && behavior === "Queue") await page.screenshot({ path: join(screenshotDir, `send-key-${index}.png`) });
      expect((await sent()).length).toBe(before);
      await box.press("ControlOrMeta+Enter");
      await expect.poll(async () => (await sent()).length).toBe(before + 1);
      expect((await sent()).at(-1)).toEqual({ chatId: `composer-chat-${index}`, behavior: expected });
      await expect(box).toBeEmpty();
    }
    await expect(rows).toContainText("Steer mid-turn, or queue with the Send button.");

    // Enter still picks from an open menu.
    const count = (await sent()).length;
    await box.pressSequentially("/");
    const menu = page.locator("[data-composer-suggestions]:visible");
    await expect(menu).toBeVisible();
    await box.press("Enter");
    await expect(menu).toBeHidden();
    await expect(box).toHaveText(/^\/\w+/);
    expect([(await sent()).length, (await lines(box)).length]).toEqual([count, 1]);
    await box.press("ControlOrMeta+a");
    await box.press("Backspace");
    await expect(box).toBeEmpty();

    await page.evaluate(chat => window.composerSendFailureFixture.queue(chat, "Waiting message"), index);
    const waiting = page.locator("[data-queued-messages]:visible");
    await expect(waiting).toContainText("Waiting message");
    await box.press("ArrowUp");
    await expect(waiting).toContainText("↵ edit");
    if (screenshotDir && index === 1) await page.screenshot({ path: join(screenshotDir, "send-key-queued.png") });
    await page.evaluate(chat => window.composerSendFailureFixture.clearQueue(chat), index);

    // A sent message, edited in place.
    await page.evaluate(chat => window.composerSendFailureFixture.post(chat, "Edit me"), index);
    await page.getByText("Edit me", { exact: true }).filter({ visible: true }).hover();
    await page.getByRole("button", { name: "Edit message", exact: true }).filter({ visible: true }).last().click();
    const edit = page.locator(".zeros-agent-turn-prompt.is-editing:visible");
    await edit.locator('[contenteditable="true"]').press("End");
    await edit.locator('[contenteditable="true"]').press("Enter");
    expect(await lines(edit.locator('[contenteditable="true"]'))).toEqual(["Edit me", ""]);
    await edit.getByRole("button", { name: "Resend edited prompt" }).hover();
    // The scenario's clock stands still, and a tooltip waits before it opens.
    await page.clock.runFor(1_000);
    await expect(page.getByRole("tooltip").first()).toHaveText(MOD_ENTER);
    if (screenshotDir && index === 1) await page.screenshot({ path: join(screenshotDir, "send-key-edit.png") });
    await edit.locator('[contenteditable="true"]').press("Escape");
  }

  await page.reload();
  await expect(setting("Send messages with")).toHaveText(/^(⌘|Ctrl\+)Enter$/);
  await choose("Follow-up messages", "Queue");
  await choose("Send messages with", "Enter");
  await box.fill("Enter sends again");
  const before = (await sent()).length;
  await box.press("Enter");
  await expect.poll(async () => (await sent()).length).toBe(before + 1);
  check("With ⌘Enter as the send key, Enter adds a line and ⌘Enter sends by the follow-up setting in Local, organization-local and cloud chats", true);
}
