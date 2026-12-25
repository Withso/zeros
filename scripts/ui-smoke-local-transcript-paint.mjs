import { expect } from "@playwright/test";

const DEV_PAINT_REGRESSION_GUARD_MS = 250;
const STORE = "/apps/desktop/src/renderer/features/agent/sessions-store.ts";
const PERFORMANCE = "/apps/desktop/src/renderer/features/agent/local-transcript-performance.ts";

/** Local Personal and organization-local chats through the production
 * AgentChat. A cold Local chat paints its remembered window (the Local boot
 * cache) with no "Loading conversation…", stays read-only until the engine
 * confirms it, keeps its DOM through that confirmation, and a window that
 * starts inside one long turn still shows that turn's opening prompt. The
 * provider/cache wiring itself is covered by local-transcript-hydrate.test.ts. */
export async function checkLocalTranscriptPaint({ page, check, screenshotDir }) {
  await page.clock.resume();
  const benchmarkUrl = new URL(page.url());
  benchmarkUrl.searchParams.set("transcript-paint-benchmark", "true");
  await page.addInitScript(() => {
    if (new URLSearchParams(location.search).has("transcript-paint-benchmark")) {
      window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ = true;
    }
  });
  await page.goto(benchmarkUrl.toString());
  const loading = page.getByLabel("Loading conversation", { exact: true });
  const samples = [];
  for (const [label, chatId] of [["Local", "composer-chat-1"], ["Organization local", "composer-chat-2"]]) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.evaluate(async ({ chatId, store }) => {
      const { useSessionsStore } = await import(store);
      const state = useSessionsStore.getState();
      state.setScrollPosition(chatId, { top: 0, anchorId: `${chatId}-60`, anchorOffset: 0 });
      // Seed known history explicitly: an empty message patch derives this
      // flag from the existing slot and cannot turn a new chat into an old one.
      state.setSession(chatId, { ...state.sessions[chatId], messages: [], hasTranscript: true,
        transcriptState: "loading", transcriptPresentation: null });
    }, { chatId, store: STORE });
    // A genuine cold read with nothing remembered stays truthful.
    await expect(loading).toBeVisible();

    const sample = await page.evaluate(async ({ chatId, store, performanceModule, limitMs }) => {
      const { useSessionsStore } = await import(store);
      const { localTranscriptPerformance } = await import(performanceModule);
      const messages = Array.from({ length: 200 }, (_, index) => ({ id: `${chatId}-${index}`, kind: "text",
        role: index % 2 ? "agent" : "user", text: `${chatId} transcript row ${index}`, createdAt: index + 1 }));
      const started = performance.now();
      localTranscriptPerformance.rememberCacheWindow(chatId, messages.map(message => message.id));
      useSessionsStore.getState().patchSession(chatId, { messages, transcriptState: "loading",
        transcriptPresentation: { source: "cache" }, transcriptDirty: false });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      // A turn away from the reading position is filled once the browser reports it near, now and then a frame later.
      const transcriptRoots = () => [...document.querySelectorAll(".zeros-agent-messages")];
      const painted = () => transcriptRoots().some(node => node.textContent.includes(`${chatId} transcript row 199`));
      while (!painted() && performance.now() - started < limitMs) await new Promise(resolve => requestAnimationFrame(resolve));
      const anchor = document.querySelector(`[data-checkpoint-id="${chatId}-60"]`);
      const root = anchor?.closest(".zeros-agent-body")?.querySelector(".zeros-agent-messages");
      return { durationMs: performance.now() - started,
        authority: useSessionsStore.getState().sessions[chatId].transcriptState,
        painted: painted(),
        renderedTurnCounts: transcriptRoots().map(node => node.querySelectorAll(".zeros-agent-turn").length),
        row199NodeCount: document.querySelectorAll(`[data-checkpoint-id="${chatId}-199"]`).length,
        storeMessageCount: useSessionsStore.getState().sessions[chatId].messages.length,
        windowVersion: localTranscriptPerformance.windowVersion(chatId),
        paintSource: root?.dataset.localTranscriptPaint ?? null,
        loading: !!document.querySelector('[aria-label="Loading conversation"]') };
    }, { chatId, store: STORE, performanceModule: PERFORMANCE, limitMs: DEV_PAINT_REGRESSION_GUARD_MS });
    const transcriptRoot = page.locator(".zeros-agent-messages").filter({
      has: page.locator(`[data-checkpoint-id="${chatId}-60"]`),
    });
    await expect(transcriptRoot).toHaveAttribute("data-local-transcript-paint", "cache");
    sample.paintSource = await transcriptRoot.getAttribute("data-local-transcript-paint");
    samples.push(sample.durationMs);
    expect(sample.authority).toBe("loading");
    expect(sample.loading).toBe(false);
    expect(sample.painted, JSON.stringify({ renderedTurnCounts: sample.renderedTurnCounts, row199NodeCount: sample.row199NodeCount,
      storeMessageCount: sample.storeMessageCount, windowVersion: sample.windowVersion })).toBe(true);
    expect(sample.paintSource).toBe("cache");
    await expect(page.getByText(`${chatId} transcript row 199`, { exact: true })).toBeVisible();
    // Provisional rows are presentation only: no edit, usage or reset controls.
    await expect(page.getByRole("button", { name: "Edit message", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Turn usage,/ })).toHaveCount(0);
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/local-transcript-${chatId}.png`, animations: "disabled" });

    // Engine confirmation with unchanged rows keeps the painted DOM.
    const initial = await page.evaluate(async ({ chatId, store, performanceModule }) => {
      const { useSessionsStore } = await import(store);
      const { localTranscriptPerformance } = await import(performanceModule);
      const windowVersionProgression = [localTranscriptPerformance.windowVersion(chatId)];
      const before = document.querySelector(`[data-checkpoint-id="${chatId}-198"]`);
      const oldest = document.querySelector(`[data-checkpoint-id="${chatId}-0"]`);
      const anchor = document.querySelector(`[data-checkpoint-id="${chatId}-60"]`);
      const messages = useSessionsStore.getState().sessions[chatId].messages;
      localTranscriptPerformance.rememberAuthoritativeWindow(chatId, ["unrelated-turn"]);
      windowVersionProgression.push(localTranscriptPerformance.windowVersion(chatId));
      useSessionsStore.getState().patchSession(chatId, { messages, transcriptState: "resident", transcriptPresentation: null });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        node: document.querySelector(`[data-checkpoint-id="${chatId}-198"]`) === before && before !== null,
        messages: useSessionsStore.getState().sessions[chatId].messages === messages,
        oldestDeferred: oldest?.hasAttribute("data-transcript-deferred") ?? false,
        oldestMounted: oldest?.textContent.includes(`${chatId} transcript row 0`) ?? false,
        anchorMounted: anchor?.textContent.includes(`${chatId} transcript row 60`) ?? false,
        windowVersionProgression,
      };
    }, { chatId, store: STORE, performanceModule: PERFORMANCE });
    await expect(transcriptRoot).toHaveAttribute("data-transcript-content-revision", "2", { timeout: 5_000 });
    await expect(transcriptRoot).toHaveAttribute("data-transcript-window-version", "2", { timeout: 5_000 });
    const stable = await page.evaluate(async ({ chatId, store, performanceModule, windowVersionProgression }) => {
      const { useSessionsStore } = await import(store);
      const { localTranscriptPerformance } = await import(performanceModule);
      const anchor = document.querySelector(`[data-checkpoint-id="${chatId}-60"]`);
      const root = anchor?.closest(".zeros-agent-body")?.querySelector(".zeros-agent-messages");
      const messages = useSessionsStore.getState().sessions[chatId].messages;
      const wrongWitnessSource = root?.dataset.localTranscriptPaint ?? null;
      const wrongWindowVersion = root?.dataset.transcriptWindowVersion ?? null;
      const wrongContentRevision = root?.dataset.transcriptContentRevision ?? null;
      localTranscriptPerformance.rememberAuthoritativeWindow(chatId, messages.filter(message => message.role === "user").map(message => message.id));
      windowVersionProgression.push(localTranscriptPerformance.windowVersion(chatId));
      useSessionsStore.getState().patchSession(chatId, { messages, transcriptState: "resident", transcriptPresentation: null });
      useSessionsStore.setState(state => ({
        sessions: { ...state.sessions, [chatId]: { ...state.sessions[chatId] } },
      }));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        wrongWitnessSource,
        wrongWindowVersion,
        wrongContentRevision,
        windowVersionProgression,
      };
    }, { chatId, store: STORE, performanceModule: PERFORMANCE, windowVersionProgression: initial.windowVersionProgression });
    await expect(transcriptRoot).toHaveAttribute("data-transcript-content-revision", "3", { timeout: 5_000 });
    await expect(transcriptRoot).toHaveAttribute("data-transcript-window-version", "3", { timeout: 5_000 });
    const committedWindow = await page.evaluate(chatId => {
      const anchor = document.querySelector(`[data-checkpoint-id="${chatId}-60"]`);
      const root = anchor?.closest(".zeros-agent-body")?.querySelector(".zeros-agent-messages");
      return {
        acceptedRevision: root?.getAttribute("data-transcript-content-revision") ?? null,
        windowVersion: root?.getAttribute("data-transcript-window-version") ?? null,
      };
    }, chatId);
    expect({ ...initial, ...stable, ...committedWindow }).toEqual({ node: true, messages: true, oldestDeferred: true,
      oldestMounted: false, anchorMounted: true, wrongWitnessSource: null, wrongWindowVersion: "2",
      wrongContentRevision: "2", windowVersionProgression: [1, 2, 3],
      acceptedRevision: "3", windowVersion: "3" });
    await expect(transcriptRoot).toHaveAttribute("data-local-transcript-paint", "authoritative");
    await expect(loading).toHaveCount(0);
  }
  check("A remembered Local window paints without Loading for Personal and organization Local, read-only until confirmed (dev regression guard)",
    samples.every(duration => duration < DEV_PAINT_REGRESSION_GUARD_MS), `visible paint samples (ms): ${samples.map(value => value.toFixed(2)).join(", ")}`);

  for (const [label, chatId] of [["Local", "composer-chat-1"], ["Organization local", "composer-chat-2"]]) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect(page.getByText(`${chatId} transcript row 60`, { exact: true })).toBeVisible();
    await expect(page.locator(`[data-checkpoint-id="${chatId}-0"][data-transcript-deferred]`)).toHaveCount(1);
  }
  await page.getByRole("button", { name: "Local", exact: true }).click();
  const localRoot = page.locator(".zeros-agent-body:visible");
  const oldestLocal = localRoot.locator('[data-checkpoint-id="composer-chat-1-0"]');
  await expect(page.getByText("composer-chat-1 transcript row 60", { exact: true })).toBeVisible();
  await expect(oldestLocal).toHaveAttribute("data-transcript-deferred", "");
  await expect(localRoot).toHaveCount(1);
  const rootBox = await localRoot.boundingBox();
  const oldestBox = await oldestLocal.boundingBox();
  if (!rootBox || !oldestBox) throw new Error("Visible Local transcript root or oldest turn has no bounds");
  const deltaY = oldestBox.y - rootBox.y;
  if (deltaY >= 0) throw new Error(`Expected oldest turn above the viewport, got wheel delta ${deltaY}`);
  await page.mouse.move(rootBox.x + rootBox.width / 2, rootBox.y + rootBox.height / 2);
  await page.mouse.wheel(0, deltaY);
  await expect(page.getByText("composer-chat-1 transcript row 0", { exact: true })).toBeVisible();
  await expect(oldestLocal).not.toHaveAttribute("data-transcript-deferred", "");
  await page.getByRole("button", { name: "Organization local", exact: true }).click();
  await page.getByRole("button", { name: "Local", exact: true }).click();
  await expect(page.getByText("composer-chat-1 transcript row 0", { exact: true })).toBeVisible();
  check("Authoritative offscreen Local turns reveal on scroll and remain available through workspace/chat revisits", true);

  const largeChats = [
    { label: "Local", chatId: "composer-chat-1" },
    { label: "Organization local", chatId: "composer-chat-2" },
    { label: "Cloud", chatId: "composer-chat-0" },
  ];
  await page.evaluate(async ({ chats, store }) => {
    const { useSessionsStore } = await import(store);
    const state = useSessionsStore.getState();
    for (const { chatId } of chats) {
      state.setScrollPosition(chatId, { top: 0, anchorId: `large-${chatId}-400`, anchorOffset: 24 });
      const messages = Array.from({ length: 800 }, (_, index) => ({ id: `large-${chatId}-${index}`, kind: "text",
        role: index % 2 ? "agent" : "user", text: `${chatId} large transcript row ${index}`, createdAt: index + 1 }));
      state.setSession(chatId, { ...state.sessions[chatId], messages, hasTranscript: true,
        status: "ready", transcriptState: "resident", transcriptPresentation: null, leadingPrompt: null });
    }
  }, { chats: largeChats, store: STORE });

  await page.getByRole("button", { name: "Local", exact: true }).click();
  await page.getByRole("button", { name: "Remount chat", exact: true }).click();
  const localAnchorOffset = () => page.evaluate(() => {
    const anchor = document.querySelector('[data-checkpoint-id="large-composer-chat-1-400"]');
    const root = anchor?.closest(".zeros-agent-body");
    return anchor && root ? root.getBoundingClientRect().top - anchor.getBoundingClientRect().top : Infinity;
  });
  await expect.poll(async () => Math.abs((await localAnchorOffset()) - 24)).toBeLessThanOrEqual(1);
  await expect(page.getByText("composer-chat-1 large transcript row 400", { exact: true })).toBeVisible();
  await expect(page.locator('[data-checkpoint-id="large-composer-chat-1-798"][data-transcript-deferred]')).toHaveCount(1);
  await expect(page.getByText("composer-chat-1 large transcript row 799", { exact: true })).toHaveCount(0);
  await page.clock.runFor(32);
  const localAnchorAfterFrames = await localAnchorOffset();
  expect(Math.abs(localAnchorAfterFrames - 24)).toBeLessThanOrEqual(1);
  check("Cold authoritative Local restore mounts the saved anchor neighborhood rather than the tail, within 1px and without a scroll jump", true);

  const switchSequence = [largeChats[0], largeChats[1], largeChats[0], largeChats[2],
    largeChats[0], largeChats[1], largeChats[2], largeChats[0]];
  for (const { label, chatId } of switchSequence) {
    await page.getByRole("button", { name: label, exact: true }).click();
    if (label === "Cloud") {
      await expect(page.locator('[data-checkpoint-id="large-composer-chat-0-400"]')).toBeVisible();
      const cloudPaintSource = await page.evaluate(() => document
        .querySelector('[data-checkpoint-id="large-composer-chat-0-400"]')
        ?.closest(".zeros-agent-messages")?.getAttribute("data-local-transcript-paint") ?? null);
      expect(cloudPaintSource).toBeNull();
    }
    await expect(page.getByText(`${chatId} large transcript row 400`, { exact: true })).toBeVisible();
    await page.clock.runFor(32);
    await expect(page.locator(`[data-checkpoint-id="large-${chatId}-798"][data-transcript-deferred]`)).toHaveCount(1);
    await expect(page.getByText(`${chatId} large transcript row 799`, { exact: true })).toHaveCount(0);
    const anchorOffset = await page.evaluate(chatId => {
      const anchor = document.querySelector(`[data-checkpoint-id="large-${chatId}-400"]`);
      const root = anchor?.closest(".zeros-agent-body");
      return anchor && root ? root.getBoundingClientRect().top - anchor.getBoundingClientRect().top : Infinity;
    }, chatId);
    expect(Math.abs(anchorOffset - 24)).toBeLessThanOrEqual(1);
    await expect(page.locator(`[data-checkpoint-id="large-${chatId}-0"]`)).toHaveAttribute("data-transcript-deferred", "");
    const mounted = await page.locator(`[data-checkpoint-id^="large-${chatId}-"]:not([data-transcript-deferred])`).count();
    expect(mounted).toBeLessThan(40);
  }
  const residency = await page.evaluate(chats => chats.map(({ chatId }) => {
    const turns = [...document.querySelectorAll(`[data-checkpoint-id^="large-${chatId}-"]`)];
    return { chatId, turns: turns.length, mounted: turns.filter(turn => !turn.hasAttribute("data-transcript-deferred")).length };
  }), largeChats);
  expect(residency).toHaveLength(3);
  expect(residency.every(({ turns, mounted }) => turns === 400 && mounted < 40)).toBe(true);
  check("Before scrolling, 800-row synthetic transcripts keep rich turn content bounded through repeated Local, organization-Local, and Cloud workspace switches",
    true, JSON.stringify(residency));

  await page.evaluate(async store => {
    const { useSessionsStore } = await import(store);
    const state = useSessionsStore.getState(), slot = state.sessions["composer-chat-1"];
    state.setPendingLocalTurn("composer-chat-1", "large-composer-chat-1-798");
    state.setSession("composer-chat-1", { ...slot, status: "streaming", foregroundTurnId: "large-composer-chat-1-798",
      activeTurnStartedAt: Date.now(), messages: slot.messages.map(message =>
        message.id === "large-composer-chat-1-799" ? { ...message, text: "Live Local turn output\n\nStill streaming", phase: "final_answer" } : message) });
  }, STORE);
  await page.getByRole("button", { name: "Local", exact: true }).click();
  await page.getByRole("button", { name: "Remount chat", exact: true }).click();
  const liveLocalRoot = page.locator(".zeros-agent-body:visible");
  const liveTurn = liveLocalRoot.locator('[data-checkpoint-id="large-composer-chat-1-798"]');
  const liveOutput = liveLocalRoot.getByText("Live Local turn output", { exact: true });
  await expect(liveLocalRoot).toHaveCount(1);
  await expect(liveTurn).not.toHaveAttribute("data-transcript-deferred", "");
  await expect(liveOutput).toBeAttached();
  await page.clock.runFor(32);
  await expect.poll(async () => Math.abs((await localAnchorOffset()) - 24)).toBeLessThanOrEqual(1);
  const outputInRootViewport = () => liveOutput.evaluate(element => {
    const root = element.closest(".zeros-agent-body");
    const output = element.getBoundingClientRect();
    const viewport = root?.getBoundingClientRect();
    return !!viewport && output.bottom > viewport.top && output.top < viewport.bottom;
  });
  if (!await outputInRootViewport()) {
    const rootBox = await liveLocalRoot.boundingBox();
    const scrollDelta = await liveLocalRoot.evaluate(root => root.scrollHeight - root.clientHeight - root.scrollTop);
    expect(rootBox).not.toBeNull();
    expect(scrollDelta).toBeGreaterThan(0);
    await page.mouse.move(rootBox.x + rootBox.width / 2, rootBox.y + rootBox.height / 2);
    await page.mouse.wheel(0, scrollDelta);
  }
  await expect.poll(outputInRootViewport).toBe(true);
  await expect(liveOutput).toBeVisible();
  check("A live Local turn mounts without moving the saved anchor; scrolling to its offscreen output reveals it", true);
  await page.evaluate(async store => {
    const { useSessionsStore } = await import(store);
    const state = useSessionsStore.getState(), slot = state.sessions["composer-chat-1"];
    state.setPendingLocalTurn("composer-chat-1", null);
    state.setSession("composer-chat-1", { ...slot, status: "ready", activeTurnStartedAt: null });
  }, STORE);

  await page.evaluate(() => {
    window.__retainedLargeTurn = document.querySelector('[data-checkpoint-id="large-composer-chat-1-0"]');
  });
  const oldestLargeLocal = page.locator('[data-checkpoint-id="large-composer-chat-1-0"]');
  await oldestLargeLocal.evaluate(turn => {
    const root = turn.closest(".zeros-agent-body");
    if (!root) throw new Error("Large Local transcript scroll root is missing");
    root.scrollTop = turn.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
  });
  await page.clock.runFor(32);
  await expect(page.getByText("composer-chat-1 large transcript row 0", { exact: true })).toBeVisible();
  await expect(oldestLargeLocal).not.toHaveAttribute("data-transcript-deferred", "");
  for (const label of ["Organization local", "Cloud", "Local"]) {
    await page.getByRole("button", { name: label, exact: true }).click();
  }
  await expect(page.getByText("composer-chat-1 large transcript row 0", { exact: true })).toBeVisible();
  const retainedTurnIdentity = await page.evaluate(() => window.__retainedLargeTurn ===
    document.querySelector('[data-checkpoint-id="large-composer-chat-1-0"]'));
  expect(retainedTurnIdentity).toBe(true);
  check("A revealed large-transcript turn keeps its identity and content through cross-workspace revisits", true);

  // One autonomous turn longer than the window: its opening prompt travels
  // beside the rows and renders as the turn's prompt and checkpoint.
  await page.getByRole("button", { name: "Local", exact: true }).click();
  await page.evaluate(async ({ store }) => {
    const { useSessionsStore } = await import(store);
    const tail = Array.from({ length: 40 }, (_, index) => ({ id: `long-${index}`, kind: "text", role: "agent",
      text: `Long turn output ${index}`, createdAt: 100 + index }));
    useSessionsStore.getState().patchSession("composer-chat-1", { messages: tail,
      leadingPrompt: { id: "long-turn-opening", kind: "text", role: "user", text: "Opening prompt of a long turn", createdAt: 99 },
      transcriptState: "resident", transcriptPresentation: null });
  }, { store: STORE });
  await expect(page.getByText("Opening prompt of a long turn", { exact: true })).toBeVisible();
  await expect(page.locator('[data-checkpoint-id="long-turn-opening"]')).toHaveCount(1);
  await expect(page.getByText("Long turn output 39", { exact: true })).toBeVisible();
  await page.getByText("Opening prompt of a long turn", { exact: true }).scrollIntoViewIfNeeded();
  if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/local-transcript-long-turn.png`, animations: "disabled" });
  check("A Local window that begins inside one long turn still shows that turn's opening prompt", true);
  expect(await page.evaluate(() => window.composerSendFailureFixture.sends)).toBe(0);
  // Earlier scenarios advance the browser clock; never rewind to host time.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
}
