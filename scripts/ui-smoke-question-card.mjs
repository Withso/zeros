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
      options[0].label = "a".repeat(256);
      useSessionsStore.getState().patchSession(id, { pendingQuestions: [{ agentId: "codex", questionId: "q1", request: {
        sessionId: "s", questionId: "q1", nativeRequestId: "n1", source: "native_dialog", blocking: true,
        questions: [{ id: "q0", multiSelect: true, prompt: "Which modules should I migrate first?", options, allowOther: true }],
      } }] });
    });
    const card = page.locator("[data-question-card]");
    const list = card.locator("[data-question-options]");
    const submit = card.getByRole("button", { name: "Submit answer" });
    await expect(card).toBeVisible();
    // An unbroken option name must wrap before the checkbox.
    expect(await list.locator("[data-question-option]").first().evaluate(row => {
      const label = row.querySelector("span span"), tick = row.querySelector('[aria-hidden="true"]');
      const range = document.createRange();
      range.selectNodeContents(label);
      const lines = [...range.getClientRects()];
      return lines.length > 1 && lines.every(line => line.right <= tick.getBoundingClientRect().left);
    })).toBe(true);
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
  await runQuestionCardStopSmoke({ page, check });
}

const ask = (page, chat, request) => page.evaluate(async ({ chat, request }) => {
  const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
  const fixture = window.composerSendFailureFixture;
  fixture.questionEnds.length = 0;
  useSessionsStore.getState().patchSession(chat === "cloud" ? fixture.cloudChatId : "composer-chat-1", {
    status: "streaming", pendingQuestions: [{ agentId: "claude", questionId: "q2", request: {
      sessionId: "s", questionId: "q2", nativeRequestId: "n2", source: "native_dialog", blocking: true,
      questions: [{ id: "q0", multiSelect: false, prompt: "Which storage layer should I use?",
        options: [{ id: "a", label: "SQLite" }, { id: "b", label: "Postgres" }] }],
      ...request, ...(request.expiresIn ? { expiresAt: Date.now() + request.expiresIn } : {}),
    } }] });
}, { chat, request });
const ends = page => page.evaluate(() => [...window.composerSendFailureFixture.questionEnds]);

/** × and Esc on an agent's question stop it, Skip lets it go on, and a tool's
 * own request is only cancelled. */
async function runQuestionCardStopSmoke({ page, check }) {
  const card = page.locator("[data-question-card]:visible");
  const button = name => card.getByRole("button", { name, exact: true });
  const minutes = 60_000;

  await ask(page, "cloud", { expiresIn: 4 * minutes });
  await expect(card.getByText(/^Stops in \d/)).toBeVisible();
  await button("Stop agent").hover();
  await expect(page.getByRole("tooltip")).toContainText("Stop agent");
  await page.waitForTimeout(600); // A card takes no answer that was under way when it came.
  await button("Stop agent").click();
  expect(await ends(page)).toEqual([`stop ${await page.evaluate(() => window.composerSendFailureFixture.cloudChatId)}`]);

  await page.getByRole("button", { name: "Local", exact: true }).click();
  await ask(page, "local", { expiresIn: 4 * minutes });
  await expect(card.getByText(/^Skips in \d/)).toBeVisible();
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
  expect(await ends(page)).toEqual(["stop composer-chat-1"]);

  // The card listens again after every render of the chat, so an open menu can close before the card hears the key.
  await ask(page, "local", {});
  await page.locator('button[aria-label^="Add attachment"]:visible').click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.evaluate(async () => {
    const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
    const { patchSession, sessions } = useSessionsStore.getState();
    patchSession("composer-chat-1", { messages: [...sessions["composer-chat-1"].messages] });
  });
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await ends(page)).toEqual([]);

  await page.waitForTimeout(600);
  await button("Skip and let the agent decide").press("Enter");
  await expect(card).toHaveCount(0);
  expect(await ends(page)).toEqual(["dismissed"]);

  await ask(page, "local", { allowDecline: true });
  await expect(button("Skip and let the agent decide")).toHaveCount(0);
  await page.waitForTimeout(600);
  await button("Cancel request").click();
  expect(await ends(page)).toEqual(["dismissed"]);
  check("closing an agent's question stops it, Skip lets it decide, and a tool's request is only cancelled", true);
}
