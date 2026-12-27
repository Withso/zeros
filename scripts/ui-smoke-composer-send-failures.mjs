import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { checkOptimisticSendPresentation } from "./ui-smoke-optimistic-send.mjs";
import { checkLocalTranscriptPaint } from "./ui-smoke-local-transcript-paint.mjs";
import { checkCloudTranscriptPaint } from "./ui-smoke-cloud-transcript-paint.mjs";
import { checkEmptyChatTranscriptRow } from "./ui-smoke-transcript-row.mjs";
import { checkTranscriptResumePresentation } from "./ui-smoke-transcript-resume.mjs";
import { checkAgentPreparationFailures } from "./ui-smoke-agent-preparation.mjs";
import { checkCloudTurnFeedback, checkRestoredCloudPlan } from "./ui-smoke-cloud-turn-feedback.mjs";
import { checkComposerDockFade } from "./ui-smoke-composer-dock-fade.mjs";
import { checkPromptFold } from "./ui-smoke-composer-prompt-fold.mjs";
import { checkModelPickerFocus } from "./ui-smoke-model-picker-focus.mjs";
import { checkPromptRecall } from "./ui-smoke-prompt-recall.mjs";
import { checkSendKey } from "./ui-smoke-send-key.mjs";

export async function runComposerSendFailuresSmoke({ page, check, harnessBase }) {
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const screenshotDir = process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR;
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  const open = () => page.goto(`${harnessBase}/harness-composer-send-failures.html`);
  await checkClaudeModelSwitch({ page, check, harnessBase });
  await open();
  await checkModelPickerFocus({ page, check });
  await open();
  await checkSendPressFeedback({ page, check });
  await open();
  await checkAgentPreparationFailures({ page, check });
  await checkTranscriptResumePresentation({ page, check, screenshotDir });
  await open();
  await checkLocalTranscriptPaint({ page, check, screenshotDir });
  await checkCloudTranscriptPaint({ page, check, harnessBase, screenshotDir });
  await checkCloudTurnFeedback({ page, check, harnessBase, screenshotDir });
  await checkRestoredCloudPlan({ page, check, harnessBase });
  await checkEmptyChatTranscriptRow({ page, check, harnessBase, screenshotDir });
  await open();
  await checkOptimisticSendPresentation({ page, check, screenshotDir });
  await open();
  const { checkRunningTurnPresentation } = await import("./ui-smoke-running-turn.mjs");
  await checkRunningTurnPresentation({ page, check, screenshotDir });
  const { checkStreamingRenderScope } = await import("./ui-smoke-transcript-render-scope.mjs");
  await checkStreamingRenderScope({ page, check });
  await runFollowUpBehaviorSmoke({ page, check, harnessBase });
  await checkSendKey({ page, check, harnessBase, screenshotDir });
  await page.goto(`${harnessBase}/harness-composer-send-failures.html?scheduled-wakeup`);
  for (const placement of ["Local", "Organization local"]) {
    await page.getByRole("button", { name: placement, exact: true }).click();
    await page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]').fill(`Follow up from ${placement}`);
    await page.getByRole("button", { name: "Send message", exact: true }).click({ timeout: 3000 });
    await expect(page.getByText(`Follow up from ${placement}`, { exact: true })).toBeVisible();
  }
  check("A queued wake-up keeps the visible Local composer Send action available", true);
  await checkComposerDockFade({ page, check, harnessBase });
  await checkPromptFold({ page, check, harnessBase });
  await checkPromptRecall({ page, check, harnessBase, screenshotDir });
  await open();
  const { checkIncrementalTranscriptPresentation } = await import("./ui-smoke-transcript-incremental.mjs");
  await checkIncrementalTranscriptPresentation({ page, check });
  await open();
  const { checkInstantCheckpointNavigation } = await import("./ui-smoke-instant-checkpoint.mjs");
  await checkInstantCheckpointNavigation({ page, check });
  expect(errors).toEqual([]);
}

async function checkSendPressFeedback({ page, check }) {
  await page.getByRole("button", { name: "Local", exact: true }).click();
  const editor = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
  const send = () => page.getByRole("button", { name: "Send message", exact: true });

  await editor.fill("Pointer press feedback");
  await expect(send()).toBeEnabled();
  const restingScale = await send().evaluate(button => getComputedStyle(button).scale);
  expect(["none", "1"]).toContain(restingScale);
  await send().hover();
  await page.mouse.down();
  await page.clock.runFor(16);
  const pointerScale = await send().evaluate(button => getComputedStyle(button).scale);
  expect(pointerScale).not.toBe(restingScale);
  await page.clock.runFor(120);
  await expect.poll(() => send().evaluate(button => getComputedStyle(button).scale)).toBe("0.97");
  await page.mouse.up();
  await expect(editor).toBeEmpty();
  await page.clock.runFor(120);
  await expect.poll(() => send().evaluate(button => getComputedStyle(button).scale)).toBe(restingScale);

  await editor.fill("Keyboard press feedback");
  await expect(send()).toBeEnabled();
  await page.keyboard.press("Tab");
  await send().focus();
  await page.keyboard.down("Space");
  const keyboardFrames = [];
  for (let frame = 0; frame < 4; frame++) {
    keyboardFrames.push(await send().evaluate(button => ({
      focusedVisible: button.matches(":focus-visible"),
      pressSelector: button.matches(":active:not(:focus-visible)"),
      scale: getComputedStyle(button).scale,
    })));
    if (frame < 3) await page.clock.runFor(16);
  }
  expect(keyboardFrames.every(frame => frame.focusedVisible && !frame.pressSelector)).toBe(true);
  expect(keyboardFrames.map(frame => frame.scale)).toEqual(Array(4).fill(restingScale));
  await page.keyboard.up("Space");
  await expect(editor).toBeEmpty();

  await page.emulateMedia({ reducedMotion: "reduce" });
  await editor.fill("Reduced motion press feedback");
  await expect(send()).toBeEnabled();
  await send().hover();
  await page.mouse.down();
  const reducedMotionScale = await send().evaluate(button => getComputedStyle(button).scale);
  expect(["none", "1"]).toContain(reducedMotionScale);
  await page.mouse.up();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  check("Send scales on pointer press but stays at rest for keyboard and reduced motion", true);
}

async function checkClaudeModelSwitch({ page, check, harnessBase }) {
  const open = () => page.goto(`${harnessBase}/harness-composer-send-failures.html?claude-model-switch`);
  const model = page.getByRole("button", { name: /^Model:/ });
  const controls = () => page.evaluate(() => window.composerSendFailureFixture.controls);
  const pick = async (name) => {
    await model.click();
    await page.getByPlaceholder("Search models").fill(name, { timeout: 5000 });
    await page.getByRole("option", { name: `Select ${name}`, exact: true }).click({ position: { x: 8, y: 8 } });
  };
  for (const [index, placement] of [[0, "Cloud"], [1, "Local"], [2, "Organization local"]]) {
    const chatId = `composer-chat-${index}`;
    const selectChat = () => page.getByRole("button", { name: placement, exact: true }).click();
    await open();
    await selectChat();
    await pick("Haiku 4.5");
    await expect(model).toHaveAccessibleName(/Haiku 4\.5/);
    expect(await controls()).toEqual([{ chatId, model: "claude-haiku-4-5" }]);
    await expect(page.getByRole("button", { name: "Context · 8% used" })).toBeVisible();
    await page.evaluate(id => window.composerSendFailureFixture.confirmClaudeModel(id), chatId);
    await page.getByRole("button", { name: "Context · 42% used" }).click();
    await expect(page.getByText("84.0k / 200k", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.composerSendFailureFixture.sends)).toBe(0);

    await open();
    await selectChat();
    await page.evaluate(id => window.composerSendFailureFixture.setClaudeBusy(id), chatId);
    await pick("Haiku 4.5");
    await expect(model).toHaveAccessibleName(/Haiku 4\.5/);
    expect(await controls()).toEqual([]);
    await expect(page.getByRole("button", { name: "Context · 8% used" })).toBeVisible();
    await pick("GPT-6.1 Sol");
    await expect(model).toHaveAccessibleName(/Sol/);
    await pick("Haiku 4.5");
    await expect(model).toHaveAccessibleName(/Haiku 4\.5/);
    expect(await controls()).toEqual([]);

    await open();
    await selectChat();
    await pick("GPT-6.1 Sol");
    await expect(model).toHaveAccessibleName(/Sol/);
    expect(await controls()).toEqual([]);
    await pick("Haiku 4.5");
    await expect(model).toHaveAccessibleName(/Haiku 4\.5/);
    expect(await controls()).toEqual([{ chatId, model: "claude-haiku-4-5" }]);
    expect(await page.evaluate(() => window.composerSendFailureFixture.sends)).toBe(0);
  }
  check("Across all three placements, idle Claude picks refresh confirmed context and apply on pick-back, while busy and cross-agent picks stay deferred", true);
}

export async function runFollowUpBehaviorSmoke({ page, check, harnessBase }) {
  await page.goto(`${harnessBase}/harness-composer-send-failures.html?follow-up`);
  const setting = page.getByRole("combobox", { name: "Follow-up messages", exact: true });
  const editor = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
  await expect(setting).toHaveText("Queue");
  const select = async label => {
    await setting.click();
    await page.getByRole("option", { name: label, exact: true }).click();
    await expect(setting).toHaveText(label);
  };
  for (const [index, placement] of [[0, "Cloud"], [1, "Local"], [2, "Organization local"]]) {
    await page.getByRole("button", { name: placement, exact: true }).click();
    for (const [behavior, key, expected] of [
      ["Queue", "Enter", "queue"], ["Queue", "ControlOrMeta+Enter", "steer"],
      ["Steer", "Enter", "steer"], ["Steer", "ControlOrMeta+Enter", "queue"],
    ]) {
      await select(behavior);
      const before = await page.evaluate(() => window.composerSendFailureFixture.followUps.length);
      await editor.fill(`${placement} ${behavior} follow-up`);
      await editor.press(key);
      await expect.poll(() => page.evaluate(() => window.composerSendFailureFixture.followUps.length)).toBe(before + 1);
      expect(await page.evaluate(() => window.composerSendFailureFixture.followUps.at(-1))).toEqual({ chatId: `composer-chat-${index}`, behavior: expected });
      await expect(editor).toBeEmpty();
    }
    await select("Queue");
  }
  await select("Steer");
  await page.reload();
  await expect(setting).toHaveText("Steer");
  await expect(page.locator("[data-follow-up-setting]")).toContainText("Steer mid-turn, or queue with ⌘↵.");
  for (const theme of ["dark", "light"]) {
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await page.locator("[data-follow-up-setting]").screenshot({ path: `.context/follow-up-settings-${theme}.png` });
  }
  await select("Queue");
  check("Follow-up settings default to Queue, persist Steer, and invert Enter for Local, organization-local and cloud composers", true);
}
