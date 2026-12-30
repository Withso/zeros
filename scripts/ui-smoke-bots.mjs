import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";

export async function runBotsSmoke({ page, harnessBase, check }) {
  const shots = process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR;
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const ownerUserId = "55555555-5555-4555-8555-555555555555";
  const root = `/v1/cloud-v2/organizations/${organizationId}`;
  const time = new Date().toISOString();
  const bot = {
    id: randomUUID(), name: "Scout", lifecycle: "active", revision: 2, activity: "working",
    avatar: { version: 1, type: "droid", color: "#8f7df2", shading: "plastic", glowColor: "#9fe8ff" },
    updatedAt: time, createdAt: time, organizationId, ownerUserId, projectId: null,
    instructions: null, agent: "cursor", model: "default", effort: null, fast: false,
  };
  const base = `${root}/bots/${bot.id}`;
  const bots = [bot];
  const other = { ...bot, id: randomUUID(), name: "Sprout", activity: "idle" };
  const otherBase = `${root}/bots/${other.id}`;
  const sleepResponse = Promise.withResolvers();
  let sleepReadStarted = false;
  const message = { id: randomUUID(), role: "user", text: "Check checkout.", createdAt: time, status: "working" };
  const pending = { id: randomUUID(), revision: 1, editing: false, text: "Check retries." };
  const queueItems = [pending];
  const writes = [];
  const reads = [];
  const missingOnce = new Set();
  const sendKeys = [];
  let uncertain = false;
  let takes = false;
  const later = [];
  // The service names the message that Retry asks for again; one from before that says nothing.
  let namesRetry = false;
  let refuseRetry = false;
  let failSave = false;
  let loseCreate = false;
  const createKeys = [];
  const options = { agents: [{ id: "claude", defaultModel: "opus", models: [
    { id: "opus", label: "Claude Opus 5.5", effortLevels: ["low", "medium", "high"], defaultEffort: "high", supportsFast: false },
  ] }] };
  let connected = ["claude"];
  let endPoll;
  const closed = new Promise(resolve => { endPoll = resolve; });
  const route = async request => {
    const req = request.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (req.method() === "GET") {
      reads.push(path + url.search);
      if (missingOnce.delete(path)) return request.fulfill({ status: 404, json: { error: { code: "not_found", message: "Not found" } } });
      if (path === root + "/bots/options") return request.fulfill({ json: options });
      if (path.endsWith("/agent-connections")) return request.fulfill({ json: { credentials: [], connections:
        ["claude", "codex", "cursor"].map(provider => ({ provider, revision: 1, credentialId: null, models: [], connected: connected.includes(provider) })) } });
      if (path === root + "/bots") return request.fulfill({ json: { bots } });
      if (path === otherBase) return request.fulfill({ json: { bot: other } });
      if (path === otherBase + "/messages") {
        if (other.activity === "sleeping") {
          sleepReadStarted = true;
          await sleepResponse.promise;
        }
        return request.fulfill({ json: { queue: [], messages: [], nextAfter: null, lifecycle: other.lifecycle, activity: other.activity } });
      }
      if (path === otherBase + "/events" && !url.search) return request.fulfill({ json: { cursor: "a".repeat(64) } });
      if (path === root + "/cloud-projects") return request.fulfill({ json: { projects: [], personalAllowed: true, canCreateOrganization: true } });
      if (path === base) return request.fulfill({ json: { bot } });
      if (path === base + "/messages") return request.fulfill({ json: {
        queue: queueItems, messages: [message, ...later], nextAfter: null, lifecycle: bot.lifecycle, activity: bot.activity, recovery: null,
        ...(namesRetry ? { retryMessageId: bot.activity === "failed" ? message.id : null } : {}),
      } });
      if (path === base + "/events" || path === otherBase + "/events") {
        await closed;
        return request.abort().catch(() => {});
      }
      return request.abort();
    }
    writes.push({ path, body: req.postDataJSON() });
    if (path === base && req.method() === "PATCH") {
      const { expectedRevision, ...edit } = req.postDataJSON();
      if (failSave) return request.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Unavailable" } } });
      if (expectedRevision !== bot.revision) {
        return request.fulfill({ status: 409, json: { error: { code: "bot_revision_conflict", message: "This Bot changed." } } });
      }
      Object.assign(bot, edit, { revision: bot.revision + 1 });
      return request.fulfill({ json: { bot } });
    }
    if (path === root + "/bots" && req.method() === "POST") {
      const body = req.postDataJSON();
      createKeys.push(req.headers()["idempotency-key"]);
      if (loseCreate) {
        loseCreate = false;
        return request.abort();
      }
      return request.fulfill({ json: { bot: {
        ...bot, ...body, id: randomUUID(), revision: 1, activity: "sleeping", lifecycle: "active", projectId: null,
      } } });
    }
    if (path === base + "/messages" && req.method() === "POST") {
      sendKeys.push(req.headers()["idempotency-key"]);
      if (takes) {
        const { text, choice = null } = req.postDataJSON();
        const queued = { id: randomUUID(), revision: 1, editing: false, text, choice, blockedReason: null };
        queueItems.push(queued);
        return request.fulfill({ json: { queued } });
      }
      if (uncertain) return request.fulfill({ status: 503, json: { error: { code: "offline", message: "Offline" } } });
      return request.fulfill({ status: 409, json: { error: { code: "bot_delivery_unavailable", message: "Unavailable" } } });
    }
    if (path === `${base}/messages/${message.id}/retry` && req.method() === "POST") {
      if (refuseRetry) return request.fulfill({ status: 503, json: { error: { code: "unavailable", message: "" } } });
      const next = { ...message, id: randomUUID(), status: "working", failureReason: undefined };
      later.push(next);
      bot.activity = "working";
      return request.fulfill({ status: 202, json: { receipt: { id: next.id, ordinal: 2, sentAt: time } } });
    }
    if (path === base + "/stop" && req.method() === "POST") {
      // Known now, confirmed by the machine later.
      bot.revision++;
      message.stopPending = true;
      return request.fulfill({ json: { ok: true } });
    }
    return request.abort();
  };
  const openBots = async () => {
    await page.waitForFunction(() => typeof globalThis.appSidebarSeedCloud === "function" && globalThis.appSidebarState);
    await page.evaluate(() => globalThis.appSidebarSeedCloud());
    await page.locator("[data-rail-bots]").click();
  };
  await page.route("https://api.example.test/**", route);
  try {
    await page.clock.install();
    await page.goto(`${harnessBase}/harness-app-sidebar.html?bots=1&internal`);
    await page.waitForFunction(() => typeof globalThis.appSidebarSeedCloud === "function" && globalThis.appSidebarState);
    await page.evaluate(() => globalThis.appSidebarSeedCloud());
    await expect(page.locator("[data-rail-bots]")).toHaveCount(0);
    check("A developer build and a Cloud organization do not grant Bots without a staff role", true);
    await page.goto(`${harnessBase}/harness-app-sidebar.html?bots=engineer`);
    await page.waitForFunction(() => typeof globalThis.appSidebarSeedCloud === "function" && globalThis.appSidebarState);
    await expect(page.getByRole("button", { name: "Workspaces", exact: true }).first()).toBeVisible();
    await expect(page.locator("[data-rail-bots]")).toHaveCount(0);
    await page.evaluate(() => globalThis.appSidebarSeedCloud());
    await page.locator("[data-rail-bots]").click();
    const queue = page.locator("[data-bot-queue-row]");
    await expect(page.locator("[data-bot-user-message]")).toHaveText(message.text);
    await expect(page.locator("[data-bot-activity-label]")).toHaveText("Working");
    await expect(queue).toContainText(pending.text);
    check("The Cloud owner sees one live activity line and a queued follow-up", writes.length === 0);
    const tab = page.locator("[data-shell-tab-id]").filter({ has: page.getByRole("button", { name: /^Close (Scout|Bots)$/ }) });
    await expect(tab).toHaveText(bot.name);
    await expect(tab.locator("[data-slot='bot-avatar']")).toBeVisible();
    const paint = selector => page.locator(selector).first().evaluate(el => { const { backgroundColor, color } = getComputedStyle(el); return { backgroundColor, color }; });
    const bubble = await paint("[data-bot-user-message] > div"), composer = await paint("[data-bot-input]");
    check("The tab carries the open Bot's face and name, and the owner's message its colour",
      /^oklch\(/.test(bubble.backgroundColor) && bubble.color !== composer.color);

    await page.locator("[data-bot-stop]").click();
    await expect(page.locator("[data-bot-activity-label]")).toHaveText("Stopping");
    const stopCard = page.locator('[data-bot-pending="stop"]');
    await expect(stopCard).toHaveCount(0);
    await page.clock.runFor(10_500);
    await expect(stopCard).toContainText("Stop not confirmed");
    await expect(stopCard).toContainText(pending.text);
    await expect(page.locator("[data-bot-stop]")).toHaveCount(0);
    await stopCard.getByRole("button", { name: "Check again" }).click();
    await expect(stopCard).toBeVisible();
    bot.activity = "idle";
    message.status = "cancelled";
    delete message.stopPending;
    await stopCard.getByRole("button", { name: "Check again" }).click();
    await expect(stopCard).toHaveCount(0);
    check("Stop waits for the machine, says when it isn't confirmed and never asks twice", writes.length === 1);
    await expect(page.locator('[data-bot-pending-action="send"]')).toBeVisible();
    await expect(page.locator("[data-bot-activity-label]")).toHaveCount(0);
    await expect(queue).toContainText(pending.text);
    await expect(page.getByText("Held", { exact: true })).toHaveCount(0);
    expect(writes).toEqual([{ path: base + "/stop", body: { expectedRevision: 2 } }]);
    check("Stop preserves queued text until the owner chooses to send", true);

    await page.locator("[data-bots-all-toggle]").click();
    await expect(page.locator("[data-bot-tile-open]")).toHaveAccessibleName("Open " + bot.name);
    await expect(tab).toHaveText("Bots");
    await page.locator('[data-all-tab="archived"]').click();
    await expect(page.locator("[data-all-empty]")).toHaveText("No archived Bots");
    await page.keyboard.press("Escape");
    await expect(queue).toContainText(pending.text);
    check("Leaving the directory restores the Bot and queue without a send", writes.length === 1);

    // A failed turn has status on the owner's request and no Bot reply.
    bot.activity = "failed";
    message.status = "failed";
    queueItems.length = 0;
    await page.reload();
    await openBots();
    const failure = page.locator("[data-bot-turn-failure]");
    await expect(failure).toContainText("The agent could not complete this request.");
    await expect(failure.getByRole("button")).toHaveText(["Retry"]);
    await expect(page.locator('[data-bot-pending="recovery"]')).toHaveCount(0);
    check("A failed request on a healthy machine offers a retry without replay on load", writes.length === 1);

    // The login was refused, a second message waits, and the service names the first one for Retry.
    namesRetry = true;
    message.failureReason = "auth-required";
    queueItems.push(pending);
    await page.reload();
    await openBots();
    await expect(failure.getByRole("button")).toHaveText(["Sign in", "Retry"]);
    const box = async selector => page.locator(selector).first().evaluate(el => { const { left, right, width } = el.getBoundingClientRect(); return { left, right, width }; });
    const card = await box("[data-bot-turn-failure] [data-agent-notice]"), row = await box("[data-bot-turn-failure]");
    const edge = await page.locator("[data-bot-turn-failure] [data-agent-notice]").evaluate(el => { const { borderTopWidth, borderRadius } = getComputedStyle(el); return [borderTopWidth, borderRadius]; });
    // An answer starts after a 24px face and an 8px gap, and takes at most 7/8 of what is left.
    check("The error card stands where an answer starts, with its thin border and never wider than one",
      Math.abs(card.left - row.left - 32) < 0.5 && card.width <= (row.width - 32) * 7 / 8 + 0.5 && edge.join() === "1px,12px");
    if (shots) await page.screenshot({ path: `${shots}/bots-error-card.png` });
    await page.locator("[data-bot-input]").fill("Then check payouts.");
    await failure.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("[data-harness-page='settings']")).toBeVisible();
    await page.locator("[data-rail-bots]").click();
    await expect(page.locator("[data-bot-input]")).toHaveValue("Then check payouts.");
    await expect(failure.getByRole("button")).toHaveText(["Sign in", "Retry"]);
    check("Sign in opens Settings and sends nothing; the Bot and the draft are there on return", writes.length === 1);

    const retry = failure.getByRole("button", { name: "Retry" });
    refuseRetry = true;
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(failure.getByRole("alert")).toHaveText("Couldn’t retry. Try again.");
    await expect(retry).toBeFocused();
    refuseRetry = false;
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-bot-user-message]")).toHaveText([message.text, message.text]);
    await expect(failure).toHaveText("The provider rejected its credentials. Reconnect the provider account, then try again.");
    await expect(page.locator("[data-bot-input]")).toBeFocused();
    await expect(queue).toContainText(pending.text);
    expect(writes.slice(1)).toEqual(Array.from({ length: 2 }, () => ({ path: `${base}/messages/${message.id}/retry`, body: {} })));
    check("Retry asks for the first message by its ID and leaves the waiting one, the draft and the keyboard in place", true);
    later.length = 0;
    queueItems.length = 0;
    namesRetry = false;
    delete message.failureReason;
    bot.activity = "failed";
    await page.locator("[data-bot-input]").fill("");
    await page.reload();
    await openBots();
    await expect(failure.getByRole("button")).toHaveText(["Retry"]);

    // A Bot without a project names none and never reads the project list.
    await page.locator("[data-bot-name-pill]").click();
    await expect(page.locator("[data-bot-details] dt")).toHaveText(["Machine", "Model"]);
    if (shots) {
      await page.locator("[data-bot-details]").evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)));
      await page.screenshot({ path: `${shots}/bots-identity.png` });
    }
    await page.keyboard.press("Escape");
    check("A project-independent Bot's details have no project row", !reads.some(read => read.includes("/cloud-projects")));

    // New Bot loads organization options at once and has no project picker.
    // Hold the opening poses while Playwright checks the controls. A plush can wake during those checks.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    await page.locator("[data-bots-new]").first().click();
    const creator = page.locator("[data-bots-creator]");
    await expect(creator.locator("[data-bot-model-trigger]")).toBeVisible();
    await expect(creator.locator("[data-bots-project-trigger]")).toHaveCount(0);
    await expect(creator.locator("dt")).toHaveText(["Machine", "Model"]);
    await expect(creator).not.toContainText(/project/i);
    await expect(creator.locator("[data-bots-create]")).not.toHaveAttribute("aria-disabled", "true");
    expect(new Set(reads.filter(read => read.startsWith(root + "/bots/options")))).toEqual(new Set([root + "/bots/options"]));

    // Gallery tiles start lively and change one at a time; cogs never sleep and at most one plush sleeps.
    // The preview mirrors the selected tile's motion, in the gallery and in Customize.
    const gallery = creator.locator("[role='radiogroup'][aria-label='Shape']");
    const tileCanvases = gallery.locator("[data-slot='avatar-tile'] canvas");
    await expect(tileCanvases).toHaveCount(37);
    await expect(gallery.locator("[data-slot='avatar-tile'] canvas:not([data-ambient])")).toHaveCount(0);
    const cogs = new Set(["droid", "mech", "bracket", "cog", "keycap", "key", "hexplate", "diamond", "arch", "chip",
      "trigon", "shield", "mushroom", "cloudlet", "slant", "stepped", "blossom", "card", "capsule", "pentagon"]);
    const sample = () => creator.evaluate((el) => {
      const radios = [...el.querySelectorAll("[role='radiogroup'][aria-label='Shape'] [role='radio']")];
      const selected = radios.find((radio) => radio.getAttribute("aria-checked") === "true");
      const stage = el.querySelector("[data-bots-creator-stage] canvas");
      return {
        tiles: radios.map((radio) => {
          const canvas = radio.querySelector("canvas"), box = canvas?.getBoundingClientRect();
          return [radio.dataset.value, canvas?.dataset.pose, !!box && radio.contains(el.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))];
        }),
        selected: selected?.dataset.value, selectedPose: selected?.querySelector("canvas")?.dataset.pose,
        follow: stage?.dataset.follow, previewPose: stage?.dataset.pose,
      };
    });
    const watch = async (ms) => {
      const start = await sample();
      expect(start.tiles.every(([, pose]) => pose !== undefined)).toBe(true);
      const changed = new Set();
      let samples = 0, covered = 0;
      for (let at = 0; at < ms; at += 250) {
        const now = await sample();
        samples++;
        if (special.every((state) => now.tiles.some(([, pose]) => pose === state))) covered++;
        expect(now.follow).toBe(now.selected);
        expect(now.previewPose).toBe(now.selectedPose);
        expect(now.tiles.filter(([type, pose]) => pose === "sleeping" && cogs.has(type))).toEqual([]);
        expect(now.tiles.filter(([, pose]) => pose === "sleeping").length).toBeLessThanOrEqual(1);
        expect(now.tiles.filter(([, pose]) => pose === "failed").length).toBeLessThanOrEqual(1);
        // Needs you never shows in New Bot, in the gallery or the preview.
        expect(now.tiles.filter(([, pose]) => pose === "needs")).toEqual([]);
        expect(now.previewPose).not.toBe("needs");
        now.tiles.forEach(([type, pose], i) => { if (pose !== start.tiles[i][1]) changed.add(type); });
        await page.waitForTimeout(250);
      }
      // Thinking and done stay in view.
      expect(covered / samples).toBeGreaterThan(0.9);
      return changed.size;
    };
    // The gallery opens with all six states: thinking and done wherever it is in view, one sleeping and one blocked plush, never needs you.
    const special = ["thinking", "done"];
    await page.clock.runFor(16); // Let the gallery paint its opening frame before rotation starts.
    const { tiles: openingTiles, previewPose } = await sample();
    const opening = openingTiles.map(([, pose]) => pose);
    expect(previewPose).not.toBe("needs");
    expect(new Set(opening)).toEqual(new Set(["idle", "working", ...special, "sleeping", "failed"]));
    // Which tiles show them is chance, but some tile in view always does.
    for (const state of special) expect(openingTiles.filter(([, , inView]) => inView).map(([, pose]) => pose)).toContain(state);
    for (const rest of ["sleeping", "failed"]) {
      expect(openingTiles.filter(([, pose]) => pose === rest)).toHaveLength(1);
      expect(openingTiles.filter(([type, pose]) => pose === rest && cogs.has(type))).toEqual([]);
    }
    await page.clock.resume();
    expect(await watch(4000)).toBeGreaterThan(5);
    if (shots) await creator.screenshot({ path: `${shots}/bots-creator.png` });
    await gallery.locator("[role='radio'][aria-checked='false']").nth(3).click();
    expect(await watch(2000)).toBeGreaterThan(0);
    await creator.locator("[data-bots-customize]").click();
    expect(await watch(2000)).toBeGreaterThan(0);
    await creator.locator("[data-bots-customize-back]").click();
    // With reduced motion nothing moves, and a pick still shows the new tile's pose in the preview.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await gallery.locator("[role='radio'][aria-checked='false']").nth(5).click();
    await expect.poll(async () => { const now = await sample(); return now.follow === now.selected && now.previewPose === now.selectedPose; }).toBe(true);
    const still = await sample();
    await page.waitForTimeout(1500);
    expect((await sample()).tiles).toEqual(still.tiles);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const shapes = creator.locator("[role='radiogroup'][aria-label='Shape']");
    const home = await shapes.locator("[role='radio'][aria-checked='true']").getAttribute("data-value");
    const swatch = creator.locator("[role='radiogroup'][aria-label='Colour'] [role='radio'][aria-checked='false']").first();
    const color = await swatch.getAttribute("value");
    await swatch.click();
    await shapes.locator("[role='radio'][aria-checked='false']").first().click();
    await shapes.locator(`[role='radio'][data-value='${home}']`).click();
    await expect(shapes.locator("[role='radio'][aria-checked='true']")).toHaveAttribute("data-value", home);
    await creator.locator("[data-bots-create]").click();
    await expect(creator).toHaveCount(0);
    const created = writes.find(write => write.path === root + "/bots");
    expect(created?.body).toMatchObject({ agent: "claude", model: "opus", effort: "high", fast: false, instructions: null });
    expect(Object.keys(created?.body ?? {}).filter(key => key.startsWith("project"))).toEqual([]);
    expect(created?.body.avatar).toMatchObject({ type: home, color });
    check("New Bot gallery shows every state, the preview follows its tile, and edits stay with their shape", true);
    check("New Bot is created without a project, a project read or a picker",
      !reads.some(read => read.includes("/cloud-projects")));

    // Only Codex is connected: New Bot says why there is no model, and a trip to Settings keeps the Bot.
    const claude = options.agents;
    options.agents = [];
    connected = ["codex"];
    await page.goto(`${harnessBase}/harness-app-sidebar.html?bots=engineer`);
    await page.waitForFunction(() => typeof window.appSidebarSeedCloud === "function" && window.appSidebarState);
    await page.evaluate(() => window.appSidebarSeedCloud());
    await page.locator("[data-rail-bots]").click();
    await page.locator("[data-bots-new]").first().click();
    const connect = creator.locator("[data-bots-connect-agent]");
    await expect(connect).toHaveText("Connect agents");
    await expect(creator.locator("[data-bots-creator-hint]")).toHaveText("Bots run on Claude or Cursor.");
    await expect(creator.locator("[data-bots-create]")).toHaveAttribute("aria-disabled", "true");
    await creator.locator("[data-bots-creator-name]").fill("Ledger watch");
    const shape = await shapes.locator("[role='radio'][aria-checked='true']").getAttribute("data-value");
    await connect.click();
    await expect(page.locator("[data-harness-page='settings']")).toBeVisible();
    await expect(creator).toHaveCount(0);
    options.agents = claude;
    connected = ["codex", "claude"];
    await page.evaluate(async () => {
      const { cloudOrganizationConnectionsCache: cache } = await import("/apps/desktop/src/renderer/features/settings/cloud-provider-connection.ts");
      for (const key of cache.keys()) cache.invalidate(key);
    });
    await page.locator("[data-rail-bots]").click();
    await expect(creator.locator("[data-bot-model-trigger]")).toHaveAccessibleName("Model: Opus 5.5 High");
    await expect(creator.locator("[data-bots-creator-name]")).toHaveValue("Ledger watch");
    await expect(shapes.locator("[role='radio'][aria-checked='true']")).toHaveAttribute("data-value", shape);
    await expect(creator.locator("[data-bots-create]")).not.toHaveAttribute("aria-disabled", "true");
    check("New Bot says why no model is there, and keeps the Bot while an agent is connected in Settings", true);

    bots.push(other);
    await page.goto(`${harnessBase}/harness-app-sidebar.html?bots=engineer`);
    await openBots();
    await expect(page.locator("[data-bot-user-message]")).toContainText(message.text);
    const showBots = on => page.evaluate(async value => {
      const { setInternalFeatureEnabled } = await import("/apps/desktop/src/renderer/features/settings/internal-features.ts");
      setInternalFeatureEnabled("bots", value);
    }, on);
    try {
      await showBots(false);
      await expect(page.locator("[data-rail-bots]")).toHaveCount(0);
      await expect(page.locator('main[data-harness-page="dashboard"]')).toBeVisible();
      await expect(page.locator("[data-bot-user-message]")).toHaveCount(0);
    } finally {
      await showBots(true);
    }
    await expect(page.locator("[data-rail-bots]")).toBeVisible();
    await expect(page.locator("[data-bot-user-message]")).toContainText(message.text);
    const role = staffRole => page.evaluate(async value => {
      const team = await import("/apps/desktop/src/renderer/features/team/team-store.ts");
      const me = team.getTeamStoreState().me;
      team.acceptOrganizationSnapshot({ ...me, user: { ...me.user, staffRole: value } });
    }, staffRole);
    await role(null);
    await expect(page.locator('main[data-harness-page="dashboard"]')).toBeVisible();
    await expect(page.locator("[data-rail-bots], [data-bot-user-message]")).toHaveCount(0);
    const priorReads = reads.length;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator('main[data-harness-page="dashboard"]')).toBeVisible();
    expect(reads.slice(priorReads).filter(path => path.startsWith(root + "/bots"))).toEqual([]);
    await role("developer");
    await expect(page.locator("[data-bot-user-message]")).toContainText(message.text);
    check("A disabled switch or revoked role hides the saved Bot until access returns", true);

    const blocked = page.locator('[data-bot-pending="blocker"]');
    for (const unknown of [false, true]) {
      uncertain = unknown;
      const text = unknown ? "Check this request" : "Keep this request";
      await page.locator("[data-bot-input]").fill(text);
      await page.locator("[data-bot-send]").click();
      await expect(blocked).toContainText(text);
      const attempted = writes.length;
      missingOnce.add(base);
      missingOnce.add(base + "/messages");
      await page.reload();
      await openBots();
      await expect(blocked).toContainText(text);
      await expect(blocked).toContainText(unknown ? "Delivery unconfirmed" : "Delivery isn’t available");
      check("Reload restores the " + (unknown ? "unconfirmed" : "refused") + " request after temporary 404s without sending it",
        !missingOnce.size && writes.length === attempted);
      if (!unknown) await blocked.locator("[data-bot-queue-delete]").click();
    }
    await blocked.getByRole("button", { name: "Check again" }).click();
    await expect.poll(() => sendKeys.length).toBe(3);
    check("Check again uses the same key after reload", !!sendKeys[1] && sendKeys[2] === sendKeys[1]);

    const writesBeforeSwitch = writes.length;
    const select = async id => {
      await page.locator(`[data-sidebar-bot="${id}"] button`).first().click();
      await expect(page.locator(`[data-bot-view="${id}"]`)).toBeVisible();
    };
    const details = page.locator("[data-bot-details]");
    await select(other.id);
    await page.locator("[data-bot-name-pill]").click();
    await expect(details).toContainText("Cloud · Awake");
    await page.keyboard.press("Escape");
    await select(bot.id);
    other.activity = "sleeping";
    await select(other.id);
    await page.locator("[data-bot-name-pill]").click();
    await expect.poll(() => sleepReadStarted, { timeout: 10_000 }).toBe(true);
    await expect(details).toContainText("Cloud · Asleep");
    sleepResponse.resolve();
    await expect(details).toContainText("Cloud · Asleep");
    check("On return the Bot details say that it sleeps before its conversation is read again", writes.length === writesBeforeSwitch);
    await page.keyboard.press("Escape");

    // General keeps what is typed: closing saves it first, and stays while it can't.
    await select(bot.id);
    const general = page.locator("[data-bot-general]");
    const instructions = general.locator("[data-bot-instructions]");
    const type = async text => {
      await page.locator("[data-bot-gear]").click();
      await instructions.fill(text);
    };
    await type("Cite paths.");
    await page.keyboard.press("Escape");
    await expect(general).toHaveCount(0);
    check("Esc while typing instructions saves them", bot.instructions === "Cite paths.");
    failSave = true;
    await type("Ask first.");
    await general.getByRole("button", { name: "Close", exact: true }).click();
    await expect(general).toContainText("Couldn’t save your changes");
    await expect(instructions).toHaveValue("Ask first.");
    failSave = false;
    await general.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(general).toHaveCount(0);
    check("A save that fails on closing keeps General open with the text until Retry saves it", bot.instructions === "Ask first.");
    await type("Never push to main.");
    Object.assign(bot, { instructions: "Ask twice.", revision: bot.revision + 1 });
    await page.keyboard.press("Escape");
    const conflict = general.locator("[data-bot-conflict]");
    await expect(conflict.locator("[data-bot-mine]")).toContainText("Never push to main.");
    await expect(conflict.locator("[data-bot-latest]")).toContainText("Ask twice.");
    if (shots) await page.screenshot({ path: `${shots}/bots-conflict.png` });
    const untouched = bot.instructions === "Ask twice.";
    await conflict.locator("[data-bot-save-mine]").click();
    await expect(general).toHaveCount(0);
    check("Instructions another device changed are written over only when the owner says so",
      untouched && bot.instructions === "Never push to main.");

    // The answer to Create is lost: the same request is asked again, and one Bot opens.
    const createdBefore = createKeys.length;
    loseCreate = true;
    await page.locator("[data-bots-new]").first().click();
    await creator.locator("[data-bots-creator-name]").fill("Beacon");
    await creator.locator("[data-bots-create]").click();
    await expect(creator.locator("[data-bots-creator-hint]")).toHaveText("Checking whether Beacon was saved");
    await expect(creator).toHaveCount(0, { timeout: 10_000 });
    const asked = createKeys.slice(createdBefore);
    check("A lost answer to Create repeats the same request, never a second Bot", asked.length === 2 && !!asked[0] && asked[0] === asked[1]);

    // Each message goes out with the model the writing field shows.
    await select(bot.id);
    const field = page.locator("[data-bot-model-pill]");
    await expect(field).toContainText("Auto");
    await expect(field.locator("[data-bot-model-trigger]")).toHaveCount(0);
    await expect(blocked).toContainText("Delivery unconfirmed");
    check("The model stays a name where the service takes none with a message", true);

    const haiku = { agent: "claude", model: "claude-haiku-5-5", effort: "high", fast: false };
    options.modelChange = true;
    options.agents[0].models.push({ id: haiku.model, label: "Claude Haiku 5.5", effortLevels: ["low", "medium", "high"], defaultEffort: "medium", supportsFast: false });
    Object.assign(bot, { agent: "claude", model: "opus", effort: "high", activity: "working" });
    Object.assign(message, { status: "working", choice: { ...haiku, model: "opus" } });
    delete message.stopPending;
    takes = true;
    await page.reload();
    await openBots();
    await select(bot.id);
    await blocked.getByRole("button", { name: "Check again" }).click();
    await expect(blocked).toHaveCount(0);
    check("A message first sent without a model is asked for again without one",
      sendKeys.at(-1) === sendKeys[1] && !("choice" in writes.at(-1).body));

    const sent = writes.length;
    await page.locator("[data-bot-input]").fill("Then check refunds.");
    await field.locator("[data-bot-model-trigger]").click();
    await page.locator("[data-bot-model-row='model']").click();
    if (shots) await page.screenshot({ path: `${shots}/bots-model-menu.png` });
    await page.locator(`[data-bot-model='${haiku.model}']`).click();
    await expect(field).toContainText("Haiku 5.5 High");
    await expect(page.locator("[data-bot-input]")).toHaveValue("Then check refunds.");
    check("The menu opens while the Bot works; a choice sends nothing", writes.length === sent);
    await page.keyboard.press("Escape");
    await page.locator("[data-bot-input]").press("Enter");
    const waiting = queue.filter({ hasText: "Then check refunds." });
    await expect(waiting.locator("[data-bot-queue-model]")).toContainText("Haiku 5.5");
    await expect(field).toContainText("Haiku 5.5 High");
    check("The message carries the model the field showed, and names it while it waits",
      JSON.stringify(writes.slice(sent)) === JSON.stringify([{ path: base + "/messages", body: { text: "Then check refunds.", choice: haiku } }]));

    queueItems.length = 0;
    message.status = "answered";
    later.push({ id: `${message.id}:reply`, role: "bot", text: "The checkout is fine.", createdAt: time },
      { id: randomUUID(), role: "user", text: "Then check refunds.", createdAt: time, status: "working", choice: haiku });
    Object.assign(bot, haiku);
    await page.reload();
    await openBots();
    await select(bot.id);
    await expect(page.locator("[data-bot-switched]")).toHaveText("Switched to Haiku 5.5");
    check("The conversation says where the model changed", true);

    // Claude is disconnected: the Bot says so, and works again after a trip to Settings.
    const offered = options.agents;
    options.agents = [];
    connected = [];
    Object.assign(bot, { activity: "idle" });
    later.at(-1).status = "answered";
    queueItems.push({ id: randomUUID(), text: "Also check taxes.", revision: 1, editing: false, choice: haiku, blockedReason: "model_unavailable" });
    await page.reload();
    await openBots();
    await select(bot.id);
    const off = page.locator("[data-bot-retry]").filter({ hasText: "Claude is disconnected" });
    await expect(off).toBeVisible();
    await expect(page.locator("[data-bot-pending-title]")).toHaveText("1 queued message");
    await page.locator("[data-bot-input]").fill("Then check payouts.");
    await expect(page.locator("[data-bot-send]")).toBeDisabled();
    if (shots) await page.screenshot({ path: `${shots}/bots-agent-disconnected.png` });
    await off.getByRole("button", { name: "Reconnect" }).click();
    await expect(page.locator("[data-harness-page='settings']")).toBeVisible();
    options.agents = offered;
    connected = ["claude"];
    await page.evaluate(async () => {
      const { cloudOrganizationConnectionsCache: cache } = await import("/apps/desktop/src/renderer/features/settings/cloud-provider-connection.ts");
      for (const key of cache.keys()) cache.invalidate(key);
    });
    await page.locator("[data-rail-bots]").click();
    await expect(page.locator("[data-bot-send]")).toBeEnabled();
    await expect(off).toHaveCount(0);
    await expect(page.locator("[data-bot-input]")).toHaveValue("Then check payouts.");
    check("A disconnected agent is named, and its Bot works again after reconnecting", true);
  } finally {
    sleepResponse.resolve();
    endPoll();
    await page.unroute("https://api.example.test/**", route);
  }
}
