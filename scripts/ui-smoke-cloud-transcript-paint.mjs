// Production ChatView/provider with saved native-cache rows simulated; auth,
// refresh and bridge promises stay held through the first frame.
import { chromium, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STORE = "/apps/desktop/src/renderer/features/agent/sessions-store.ts";

export async function checkCloudTranscriptPaint({ page, check, harnessBase, screenshotDir, theme }) {
  await page.clock.resume();
  const url = `${harnessBase}/harness-cloud-transcript.html`;
  await page.goto(`${url}?seed`);
  await expect.poll(() => page.evaluate(() => window.cloudTranscriptFixture?.seeded), { timeout: 60000 }).toBe(true);
  await page.goto(url);
  // Vite's cold module graph is outside the paint measurement. The fixture
  // records the first actual frame once React mounts, without a grace period.
  await expect.poll(() => page.evaluate(() => window.cloudTranscriptFixture?.firstFrame), { timeout: 60000 }).toBeTruthy();
  expect(await page.evaluate(() => window.cloudTranscriptFixture.firstFrame)).toEqual({ painted: true, loading: false, provisional: true });
  const fixture = await page.evaluate(() => ({ boot: window.cloudTranscriptFixture.bootReads, history: window.cloudTranscriptFixture.historyReads }));
  expect(fixture.boot.length).toBeGreaterThan(0);
  expect(new Set(fixture.boot).size).toBe(1);
  expect(fixture.history).toHaveLength(1);
  expect(fixture.history[0]).toBe(fixture.boot[0]);
  check("After restart the cloud transcript paints in its first frame while token, bridge and history promises remain held", true);
  await expect(page.getByLabel("Loading conversation", { exact: true })).not.toBeVisible();
  await expect(page.getByRole("button", { name: "Edit message", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Turn actions", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Turn usage,/ })).toHaveCount(0);
  const editor = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
  await editor.fill("A draft while history revalidates");
  await expect(editor).toContainText("A draft while history revalidates");
  check("Cached cloud rows expose no edit/retry/fork controls and the composer remains editable; the hidden chat starts no reads", true);
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    if (theme) await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const renderedTheme = await page.locator("html").getAttribute("data-theme");
    expect(["dark", "light"]).toContain(renderedTheme);
    await page.screenshot({ path: `${screenshotDir}/cloud-transcript-${renderedTheme}.png`, animations: "disabled" });
  }
  await page.evaluate(async store => {
    const { useSessionsStore } = await import(store);
    const chatId = window.cloudTranscriptFixture.historyReads[0];
    const messages = useSessionsStore.getState().sessions[chatId].messages;
    window.cloudTranscriptBefore = { messages, node: document.querySelector('[data-checkpoint-id="cached-796"]') };
    // Remove the last turn and edit one row without changing its ID.
    window.cloudTranscriptFixture.releaseHistory(messages.slice(0, -2).map(message => message.id === "cached-797"
      ? { ...message, text: "Revalidated cloud answer" } : { ...message }));
  }, STORE);
  await expect(page.getByText("Revalidated cloud answer", { exact: true })).toBeVisible();
  await expect(page.getByText("Cloud cached transcript row 799", { exact: true })).toHaveCount(0);
  const stable = await page.evaluate(async store => {
    const { useSessionsStore } = await import(store);
    const slot = useSessionsStore.getState().sessions[window.cloudTranscriptFixture.historyReads[0]];
    const before = window.cloudTranscriptBefore;
    const priorById = new Map(before.messages.map(message => [message.id, message]));
    const currentById = new Map(slot.messages.map(message => [message.id, message]));
    const oldestId = slot.messages.find(message => message.role === "user")?.id ?? null;
    const oldestIndex = oldestId ? Number(oldestId.split("-").at(-1)) : -1;
    const oldest = oldestId ? document.querySelector(`[data-checkpoint-id="${oldestId}"]`) : null;
    return { row: currentById.get("cached-796") !== undefined && currentById.get("cached-796") === priorById.get("cached-796"),
      edited: currentById.has("cached-797") && currentById.get("cached-797") !== priorById.get("cached-797"),
      node: before.node !== null && document.querySelector('[data-checkpoint-id="cached-796"]') === before.node,
      oldestDeferred: oldest?.hasAttribute("data-transcript-deferred") ?? false,
      oldestMounted: oldest?.textContent.includes(`Cloud cached transcript row ${oldestIndex}`) ?? false,
      cachedZeroAbsent: !document.querySelector('[data-checkpoint-id="cached-0"]'),
      tailMounted: document.querySelector('[data-checkpoint-id="cached-796"]')?.textContent.includes("Revalidated cloud answer") ?? false,
      authority: slot.transcriptState, presentation: slot.transcriptPresentation,
      loadedOldestId: oldestId, messageCount: slot.messages.length, priorMessageCount: before.messages.length };
  }, STORE);
  const { loadedOldestId, messageCount, priorMessageCount, ...stableState } = stable;
  expect(messageCount).toBe(priorMessageCount - 2);
  expect(stableState).toEqual({ row: true, edited: true, node: true, oldestDeferred: true, oldestMounted: false,
    cachedZeroAbsent: true, tailMounted: true, authority: "resident", presentation: null });
  await expect(editor).toContainText("A draft while history revalidates");
  check("Authoritative cloud revalidation retains unchanged rows and DOM, applies edits/deletions, and preserves the draft", true);
  const cloudTailOffset = () => page.locator('[data-checkpoint-id="cached-796"]').evaluate(turn => {
    const root = turn.closest(".zeros-agent-body");
    return root ? turn.getBoundingClientRect().top - root.getBoundingClientRect().top : Infinity;
  });
  const cloudTailOffsetBeforeActivity = await cloudTailOffset();
  await page.evaluate(async store => {
    const { useSessionsStore } = await import(store);
    const state = useSessionsStore.getState(), chatId = window.cloudTranscriptFixture.historyReads[0], slot = state.sessions[chatId];
    state.setSession(chatId, { ...slot, status: "streaming", foregroundTurnId: "cached-700", activeTurnStartedAt: Date.now(),
      cloudOutbox: { rows: [], states: { "cached-700": "accepted" }, activeId: "cached-700", waiting: false, pendingCount: 1 } });
  }, STORE);
  await expect(page.getByText("Cloud cached transcript row 700", { exact: true })).toBeVisible();
  await expect(page.locator('[data-checkpoint-id="cached-700"]')).not.toHaveAttribute("data-transcript-deferred", "");
  expect(Math.abs((await cloudTailOffset()) - cloudTailOffsetBeforeActivity)).toBeLessThanOrEqual(1);
  check("Live Cloud activity keeps its offscreen provider turn mounted without a scroll jump", true);
  await page.evaluate(async store => {
    const { useSessionsStore } = await import(store);
    const state = useSessionsStore.getState(), chatId = window.cloudTranscriptFixture.historyReads[0], slot = state.sessions[chatId];
    state.setSession(chatId, { ...slot, status: "ready", foregroundTurnId: null, activeTurnStartedAt: null, cloudOutbox: undefined });
  }, STORE);
  const oldest = page.locator(`[data-checkpoint-id="${loadedOldestId}"]`);
  const cloudRoot = page.locator(".zeros-agent-body:visible");
  const oldestBox = await oldest.boundingBox();
  const rootBox = await cloudRoot.boundingBox();
  expect(oldestBox).not.toBeNull();
  expect(rootBox).not.toBeNull();
  const wheelToOldest = oldestBox.y - rootBox.y;
  expect(wheelToOldest).toBeLessThan(0);
  await page.mouse.move(rootBox.x + rootBox.width / 2, rootBox.y + rootBox.height / 2);
  await page.mouse.wheel(0, wheelToOldest);
  await expect(page.getByText(`Cloud cached transcript row ${Number(loadedOldestId.split("-").at(-1))}`, { exact: true })).toBeVisible();
  await expect(oldest).not.toHaveAttribute("data-transcript-deferred", "");
  const wheelToTail = await cloudRoot.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
  await page.mouse.move(rootBox.x + rootBox.width / 2, rootBox.y + rootBox.height / 2);
  await page.mouse.wheel(0, wheelToTail);
  await expect(page.getByText("Revalidated cloud answer", { exact: true })).toBeVisible();
  check("Authoritative cloud turns reveal on scroll and the tail remains available afterward", true);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const port = await new Promise((done, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => done(port)); });
  });
  const vite = spawn("pnpm", ["exec", "vite", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
    cwd: root, env: { ...process.env, VITE_CONTROL_PLANE_URL: "https://api.example.test" }, stdio: ["ignore", "ignore", "pipe"], detached: true,
  });
  vite.stderr.on("data", data => process.stderr.write(data));
  const harnessBase = `http://127.0.0.1:${port}/apps/desktop/src/renderer/harnesses`;
  let browser;
  try {
    const deadline = Date.now() + 45000;
    for (;;) {
      try { if ((await fetch(`${harnessBase}/harness-cloud-transcript.html`)).ok) break; } catch { /* starting */ }
      if (Date.now() > deadline) throw new Error("Cloud transcript harness did not start");
      await new Promise(done => setTimeout(done, 200));
    }
    browser = await chromium.launch({ headless: true });
    for (const theme of ["dark", "light"]) {
      const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
      await context.addInitScript(theme => { window.__ZEROS_APPEARANCE_MODE__ = theme; document.documentElement?.setAttribute("data-theme", theme); }, theme);
      const page = await context.newPage(), errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.clock.install();
      await checkCloudTranscriptPaint({ page, check: name => console.log(`[ok] ${theme}: ${name}`), harnessBase, theme,
        screenshotDir: process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR });
      expect(errors).toEqual([]);
      await context.close();
    }
    console.log("Cloud transcript smoke: all checks passed in both themes");
  } finally {
    await browser?.close();
    try { process.kill(-vite.pid, "SIGTERM"); } catch { vite.kill("SIGTERM"); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(error => { console.error(error); process.exitCode = 1; });
