import { expect } from "@playwright/test";

/** A question with long text and many options stays within half the window:
 * its options scroll between a fixed question and a fixed Submit. */
export async function runQuestionCardScrollSmoke({ page, check, harnessBase }) {
  for (const height of [900, 640]) {
    await page.setViewportSize({ width: 860, height });
    await page.goto(`${harnessBase}/harness-composer-send-failures.html`);
    await page.waitForFunction(() => window.composerSendFailureFixture?.cloudChatId);
    await page.evaluate(async () => {
      const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
      const id = window.composerSendFailureFixture.cloudChatId;
      const options = Array.from({ length: 14 }, (_, i) => ({
        id: `o${i}`,
        label: `Option ${i + 1}: migrate this module to the new storage layer and keep the old adapter until every caller has moved`,
      }));
      useSessionsStore.getState().patchSession(id, { pendingQuestions: [{ agentId: "codex", questionId: "q1", request: {
        sessionId: "s", questionId: "q1", nativeRequestId: "n1", source: "native_dialog", blocking: true,
        questions: [{ id: "q0", multiSelect: true, prompt: "Which modules should I migrate first?", options, allowOther: true }],
      } }] });
    });
    const card = page.locator("[data-question-card]");
    const list = card.locator("[data-question-options]");
    const submit = card.getByRole("button", { name: "Submit answer" });
    await expect(card).toBeVisible();
    const box = await card.boundingBox();
    expect(box.height).toBeLessThanOrEqual(height / 2 + 1);
    expect(await list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    await expect(list).toHaveAttribute("data-cut-bottom", "true");
    await expect(submit).toBeInViewport();
    await expect(card.getByText("Which modules should I migrate first?")).toBeInViewport();
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.waitForTimeout(300);
    await page.keyboard.press("9");
    await expect(list.locator("[data-question-option]").nth(8)).toBeInViewport({ ratio: 1 });
    await expect(list).toHaveAttribute("data-cut-top", "true");
    await page.keyboard.press("0");
    await expect(list.locator("textarea")).toBeInViewport();
    await expect(submit).toBeInViewport();
    check(`a long question scrolls its options inside a capped card at ${height}px`, true);
  }
}
