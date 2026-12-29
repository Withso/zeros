import { expect } from "@playwright/test";

/** Create has returned a cloud workspace whose machine is still starting, and
 * the person moved to another chat before the new one was shown. Its first
 * prompt (with a file) is held by the real IndexedDB journal and HTTPS outbox
 * at once, exactly once, and the chat shows it as a pending message. The
 * harness's sendPrompt stands in for the provider, so the file's workspace
 * upload (shared with every later cloud send) is not exercised here. */
export async function runCloudCreateFirstTurnSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const enqueues = [], held = [], titles = [];
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,OPTIONS" };
  const pattern = "https://api.example.test/v1/cloud-v2/workspaces/*/prompts**";
  const route = async route => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (request.method() === "GET") return route.fulfill({ status: 200, headers, json: { epoch: "0", items: [], nextAfter: null } });
    // Held: the control plane has not answered, so the bubble stays pending.
    enqueues.push(request.postDataJSON());
    held.push(route);
  };
  // The service that names chats answers, and has no name.
  const titlePattern = "https://api.example.test/v1/chat-titles";
  const titleRoute = async route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    titles.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, headers, json: { title: null } });
  };
  await page.route(pattern, route);
  await page.route(titlePattern, titleRoute);
  try {
    await page.goto(`${harnessBase}/harness-composer-send-failures.html?create-first-turn`);
    const fixture = () => page.evaluate(() => window.composerSendFailureFixture.created());
    await expect.poll(() => enqueues.length).toBe(1);
    const [payload] = enqueues;
    expect(payload.chatId).toBe((await page.evaluate(() => window.composerSendFailureFixture.createdChatId)).split(":").pop());
    expect(payload.prompt[0]).toEqual({ type: "text", text: "Start with the failing test" });
    expect(payload.bubble).toMatchObject({ displayText: "Start with the failing test",
      attachments: [expect.objectContaining({ name: "setup-notes.md" })] });
    await expect.poll(async () => (await fixture()).outbox?.pendingCount).toBe(1);
    expect(await fixture()).toMatchObject({ autoSend: false, sends: 1 });
    check("A just-created cloud workspace's first prompt and file enter the outbox while its chat is hidden and the machine is starting", true);

    await page.getByRole("button", { name: "New cloud workspace", exact: true }).click();
    // A message held while the workspace starts docks above the composer,
    // as every later cloud message does.
    const prompt = page.getByText("Start with the failing test", { exact: true }).filter({ visible: true });
    await expect(prompt).toHaveCount(1);
    await expect(page.getByText("Waiting for workspace", { exact: true }).filter({ visible: true })).toBeVisible();
    const editor = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
    await expect(editor).toHaveText("");
    await page.getByRole("button", { name: "Remount chat", exact: true }).click();
    await expect(prompt).toHaveCount(1);
    await expect(editor).toHaveText("");
    expect(enqueues).toHaveLength(1);
    expect((await fixture()).sends).toBe(1);
    check("Opening that chat shows the one pending message, waiting for the workspace, with an empty composer; nothing sends twice", true);

    // Nothing proves yet that anybody has the message.
    expect([titles.length, (await fixture()).title, (await fixture()).workspace]).toEqual([0, "Untitled", "provisioning"]);
    const [workspaceId] = held[0].request().url().match(/[\da-f-]{36}/);
    await held[0].fulfill({ status: 202, headers, json: { receipt: { workspaceId, chatId: payload.chatId, userMessageId: payload.userMessageId,
      sequence: "1", epoch: "1", acceptedAt: new Date().toISOString(), workspaceState: "creating" } } });
    await expect.poll(async () => (await fixture()).title, { timeout: 10_000 }).toBe("Start with the failing test");
    expect([titles.map(title => title.prompt), (await fixture()).workspace]).toEqual([Array(2).fill("Start with the failing test"), "provisioning"]);
    check("Once the control plane has the message, the chat gets its name within seconds, also without the naming service, while the machine still starts", true);
    expect(errors).toEqual([]);
  } finally {
    await page.evaluate(() => window.composerSendFailureFixture?.stopRuntime?.()).catch(() => {});
    await page.unroute(pattern, route);
    await page.unroute(titlePattern, titleRoute);
  }
}

/** The same first message on the app's own path: the real sessions provider makes the chat's session, and its machine
 * answers nothing until it is ready. The page notes every painted frame that shows something else than the one before,
 * so a message that goes away, stands there twice or changes its heading in between is seen. */
export async function runCloudFirstMessageSmoke({ page, check, harnessBase, screenshotDir }) {
  const errors = [], saved = [];
  page.on("pageerror", error => errors.push(error.message));
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,OPTIONS" };
  const pattern = "https://api.example.test/**";
  const route = async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (path === "/v1/chat-titles") return route.fulfill({ status: 200, headers, json: { title: null } });
    if (!path.endsWith("/prompts")) return route.fulfill({ status: 404, headers, json: { error: { code: "not_found", message: "None" } } });
    if (request.method() === "GET") return route.fulfill({ status: 200, headers, json: { epoch: "0", items: saved, nextAfter: null } });
    const payload = request.postDataJSON();
    const receipt = { workspaceId: path.match(/[\da-f-]{36}/)[0], chatId: payload.chatId, userMessageId: payload.userMessageId,
      sequence: "1", epoch: "0", acceptedAt: new Date().toISOString(), workspaceState: "creating" };
    saved.push({ payload, receipt, state: "queued", cancelRequested: false });
    return route.fulfill({ status: 202, headers, json: { receipt } });
  };
  await page.route(pattern, route);
  try {
    for (const file of [false, true]) {
      saved.length = 0;
      await page.goto(`${harnessBase}/harness-cloud-first-message.html`);
      await expect.poll(() => page.evaluate(() => !!window.cloudFirstMessageFixture), { timeout: 60_000 }).toBe(true);
      await page.evaluate(file => window.cloudFirstMessageFixture.create({ file }), file);
      // Text goes to the control plane at once. A file goes up first, and that takes the machine.
      if (!file) {
        await expect.poll(() => saved.length).toBe(1);
        await expect.poll(() => page.evaluate(() => window.cloudFirstMessageFixture.title)).toBe("Start with the failing test");
      }
      const start = page.getByText("Created", { exact: true });
      await expect(start).toBeVisible();
      await expect(page.locator("[data-queued-messages]")).toContainText("Start with the failing test");
      if (file) expect(saved).toHaveLength(0);
      if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/cloud-first-message${file ? "-file" : ""}.png`, animations: "disabled" });
      await page.evaluate(() => window.cloudFirstMessageFixture.publish("ready"));
      await expect(page.locator("[data-queued-messages]")).toHaveCount(0);
      await expect(start).toHaveCount(0);
      await expect.poll(() => saved.length).toBe(1);
      const frames = await page.evaluate(() => window.cloudFirstMessageFixture.frames);
      const shown = frames.map(({ row, bubble, files }) => ({ row, bubble, files }))
        .filter((frame, index, all) => JSON.stringify(frame) !== JSON.stringify(all[index - 1]));
      // The chat's own first frame can come before its box is drawn.
      if (!shown[0].row && !shown[0].bubble) shown.shift();
      const files = file ? 1 : 0;
      expect(shown).toEqual([{ row: "Waiting for workspace", bubble: 0, files }, { row: null, bubble: 1, files }]);
      // The rows about the workspace come once and go with the message.
      const places = frames.map(frame => frame.place);
      expect(places.filter((place, index) => place !== places[index - 1])).toEqual([false, true, false]);
      check(`After Create ${file ? "a message with a file" : "the first message"} stands above the composer until the workspace is ready, then once in the chat, under one heading`, true);
    }
    // From a server with the sleep rules: the machine falls asleep before it took the message, then under an empty chat.
    const sleeps = (status, wakesOnUseUntil) => page.evaluate(([status, wakesOnUseUntil]) =>
      window.cloudFirstMessageFixture.publish(status, { wakesOnUseUntil }), [status, wakesOnUseUntil]);
    const box = page.locator('[data-composer-ask="composer"]'), wake = page.getByRole("button", { name: "Wake workspace", exact: true });
    await sleeps("stopped", null);
    await expect(page.locator("[data-queued-messages]")).toContainText("Waiting for workspace");
    await expect(page.locator("[data-queued-messages]")).not.toContainText("Starting workspace");
    await expect(page.locator("[data-cloud-wake]")).toHaveCount(0);
    check("A message that waits for its sleeping workspace says so on its own card, with nothing above it", true);
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!window.cloudFirstMessageFixture), { timeout: 60_000 }).toBe(true);
    await page.evaluate(() => window.cloudFirstMessageFixture.create({ message: false }));
    await sleeps("stopped", new Date(Date.now() + 600_000).toISOString());
    await expect(box).toBeVisible();
    await expect(wake).toHaveCount(0);
    const before = await box.boundingBox();
    await sleeps("stopped", null);
    await expect(wake).toBeVisible();
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/cloud-wake.png`, animations: "disabled" });
    await sleeps("waking", null);
    await expect(page.locator("[data-cloud-wake]")).toHaveText("Waiting for workspace");
    expect(await box.boundingBox()).toEqual(before);
    check("A sleeping workspace has one button above the composer once use no longer wakes it, then says what it waits for, and the composer never moves", true);
    expect(errors).toEqual([]);
  } finally {
    await page.unroute(pattern, route);
  }
}
