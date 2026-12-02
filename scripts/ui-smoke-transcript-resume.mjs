import { expect } from "@playwright/test";

/** Unknown coverage is not perpetual work. Keep readable rows and make an
 * empty unknown transcript recoverable without claiming it is empty. */
export async function checkTranscriptResumePresentation({ page, check, screenshotDir }) {
  const unavailable = page.getByRole("status", { name: "Chat history unavailable", exact: true });
  const waiting = page.getByRole("status", { name: "Waiting for conversation", exact: true });
  const loading = page.getByLabel("Loading conversation", { exact: true });
  const editor = page.locator('[data-slot="prompt-input"]:visible [contenteditable="true"]');
  await page.getByRole("button", { name: "Cloud", exact: true }).click();
  await page.evaluate(async () => {
    const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
    // Readable rows revalidate silently while the history read is still open.
    useSessionsStore.getState().patchSession("composer-chat-0", {
      messages: Array.from({ length: 17 }, (_, index) => ({ id: `preserved-${index}`, kind: "text",
        role: index % 2 === 0 ? "user" : "agent", text: `Preserved native row ${index}`, createdAt: index + 1 })),
      hasTranscript: true, transcriptState: "loading", transcriptPresentation: null, status: "ready",
    });
  });
  await page.clock.runFor(3_000);
  await expect(page.getByText("Preserved native row 16", { exact: true })).toBeVisible();
  await expect(unavailable).toHaveCount(0);
  await expect(loading).toHaveCount(0);
  await page.locator(".zeros-agent-body:visible").evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(unavailable).toHaveCount(0);
  for (const theme of ["dark", "light"]) {
    await page.evaluate(async theme => {
      const { setPrefs } = await import("/apps/desktop/src/renderer/shared/theme/store.ts");
      setPrefs({ mode: theme });
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/native-history-unknown-${theme}.png`, animations: "disabled" });
  }
  check("Readable rows never show a coverage spinner or an unavailable notice while history revalidates", true);

  // A freshly created chat has no known prior history. Hold its initial read
  // beyond the old 180ms loading delay: neither a loader nor a false empty
  // claim should appear. The composer remains available.
  await page.evaluate(async () => {
    const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
    const store = useSessionsStore.getState(), id = "composer-chat-0";
    store.setSession(id, { ...store.sessions[id], messages: [], hasTranscript: false,
      transcriptState: "loading", transcriptPresentation: null });
  });
  await page.clock.runFor(3_000);
  await expect(loading).toHaveCount(0);
  await expect(unavailable).toHaveCount(0);
  await expect(editor).toBeVisible();
  await expect(page.getByText("Add chat transcripts", { exact: true })).toHaveCount(0);
  await expect(page.getByText("No chat history.", { exact: true })).toHaveCount(0);
  check("An empty new chat does not announce loading or infer confirmed-empty from a held read", true);

  // Known old history gets a short loading animation, then quiet static
  // loading text. Time alone cannot manufacture an unavailable notice.
  await page.evaluate(async () => {
    const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
    useSessionsStore.getState().patchSession("composer-chat-0", { hasTranscript: true });
  });
  await page.clock.runFor(250);
  await expect(loading).toBeVisible();
  await page.clock.runFor(3_000);
  await expect(loading).toHaveCount(0);
  await expect(unavailable).toHaveCount(0);
  await expect(waiting).toBeVisible();
  for (const label of ["Local", "Organization local"]) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.clock.runFor(3_000);
    await expect(loading).toHaveCount(0);
    await expect(unavailable).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Cloud", exact: true }).click();
  await expect(loading).toHaveCount(0);
  await expect(waiting).toBeVisible();
  await expect(unavailable).toHaveCount(0);
  const stillUnknown = await page.evaluate(async () => {
    const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
    const state = useSessionsStore.getState();
    return { residency: state.sessions["composer-chat-0"].transcriptState,
      rows: state.sessions["composer-chat-0"].messages.length,
      sends: window.composerSendFailureFixture.sends };
  });
  expect(stillUnknown).toEqual({ residency: "loading", rows: 0, sends: 0 });
  check("A held history read stays pending without a false error on reveal and never changes transcript or send authority", true);

  await page.evaluate(async () => {
    const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
    useSessionsStore.getState().patchSession("composer-chat-0", { transcriptReadError: "Could not read history" });
  });
  await expect(unavailable).toHaveCount(0);
  await page.clock.runFor(1_500);
  await expect(unavailable).toBeVisible();
  await unavailable.getByRole("button", { name: "Retry", exact: true }).click();
  for (const theme of ["dark", "light"]) {
    await page.evaluate(async theme => {
      const { setPrefs } = await import("/apps/desktop/src/renderer/shared/theme/store.ts");
      setPrefs({ mode: theme });
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(unavailable.getByRole("button", { name: "Retrying in 3s" })).toBeDisabled();
  }
  await page.clock.runFor(1_000);
  await expect(unavailable.getByRole("button", { name: "Retrying in 2s" })).toBeDisabled();
  await page.clock.runFor(2_000);
  await expect(unavailable.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  await page.evaluate(async () => {
    const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
    useSessionsStore.getState().patchSession("composer-chat-0", { transcriptReadError: null, transcriptState: "resident" });
  });
  await expect(unavailable).toHaveCount(0);
  check("An actual persistent history failure remains retryable and clears on confirmed recovery", true);

  // The shared UI follows the same new/known distinction for both Local
  // owners. Retire the visible timer while hidden, then catch up immediately
  // from its original deadline instead of showing another loading cycle.
  for (const [label, id] of [["Local", "composer-chat-1"], ["Organization local", "composer-chat-2"]]) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.evaluate(async id => {
      const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
      const store = useSessionsStore.getState();
      store.setSession(id, { ...store.sessions[id], messages: [], hasTranscript: false,
        transcriptState: "loading", transcriptPresentation: null });
    }, id);
    await page.clock.runFor(3_000);
    await expect(loading).toHaveCount(0);
    await expect(unavailable).toHaveCount(0);
    await page.evaluate(async id => {
      const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
      useSessionsStore.getState().patchSession(id, { hasTranscript: true });
    }, id);
    await page.clock.runFor(250);
    await expect(loading).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(loading).toHaveCount(0);
    await page.clock.runFor(3_000);
    await page.evaluate(() => {
      delete document.visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(loading).toHaveCount(0);
    await expect(waiting).toBeVisible();
    await expect(unavailable).toHaveCount(0);
    await page.evaluate(async id => {
      const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
      useSessionsStore.getState().patchSession(id, { transcriptState: "resident" });
    }, id);
    await expect(unavailable).toHaveCount(0);
  }
  check("Both Local owners suppress new-chat loading and settle a held old-history read across window hide/reveal", true);
}
