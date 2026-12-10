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
  const enqueues = [];
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,OPTIONS" };
  const pattern = "https://api.example.test/v1/cloud-v2/workspaces/*/prompts**";
  const route = async route => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (request.method() === "GET") return route.fulfill({ status: 200, headers, json: { epoch: "0", items: [], nextAfter: null } });
    // Held: the control plane has not answered, so the bubble stays pending.
    enqueues.push(request.postDataJSON());
  };
  await page.route(pattern, route);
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
    await expect(page.getByText("Waiting for agent", { exact: true }).filter({ visible: true })).toBeVisible();
    const editor = page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
    await expect(editor).toHaveText("");
    await page.getByRole("button", { name: "Remount chat", exact: true }).click();
    await expect(prompt).toHaveCount(1);
    await expect(editor).toHaveText("");
    expect(enqueues).toHaveLength(1);
    expect((await fixture()).sends).toBe(1);
    check("Opening that chat shows the one pending message, waiting for the workspace, with an empty composer; nothing sends twice", true);
    expect(errors).toEqual([]);
  } finally {
    await page.evaluate(() => window.composerSendFailureFixture?.stopRuntime?.()).catch(() => {});
    await page.unroute(pattern, route);
  }
}
