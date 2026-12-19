import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";

export async function runBotsSmoke({ page, harnessBase, check }) {
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const ownerUserId = "55555555-5555-4555-8555-555555555555";
  const root = `/v1/cloud-v2/organizations/${organizationId}`;
  const time = new Date().toISOString();
  const bot = {
    id: randomUUID(), name: "Scout", lifecycle: "active", revision: 2, activity: "working",
    avatar: { version: 1, type: "droid", color: "#8f7df2", shading: "plastic", glowColor: "#9fe8ff" },
    updatedAt: time, createdAt: time, organizationId, ownerUserId, projectId: randomUUID(),
    instructions: null, agent: "cursor", model: "default", effort: null, fast: false,
  };
  const base = `${root}/bots/${bot.id}`;
  const message = { id: randomUUID(), role: "user", text: "Check checkout.", createdAt: time, status: "working" };
  const pending = { id: randomUUID(), revision: 1, editing: false, text: "Check retries." };
  const queueItems = [pending];
  const writes = [];
  let endPoll;
  const closed = new Promise(resolve => { endPoll = resolve; });
  const route = async request => {
    const req = request.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET") {
      if (path === root + "/bots") return request.fulfill({ json: { bots: [bot] } });
      if (path === root + "/cloud-projects") return request.fulfill({ json: { projects: [], personalAllowed: true, canCreateOrganization: true } });
      if (path === base) return request.fulfill({ json: { bot } });
      if (path === base + "/messages") return request.fulfill({ json: {
        queue: queueItems, messages: [message], nextAfter: null, lifecycle: bot.lifecycle, activity: bot.activity, recovery: null,
      } });
      if (path === base + "/events") {
        await closed;
        return request.abort().catch(() => {});
      }
      return request.abort();
    }
    writes.push({ path, body: req.postDataJSON() });
    if (path === base + "/stop" && req.method() === "POST") {
      bot.activity = "idle";
      bot.revision++;
      message.status = "cancelled";
      return request.fulfill({ json: { ok: true } });
    }
    return request.abort();
  };
  await page.route("https://api.example.test/**", route);
  try {
    await page.goto(`${harnessBase}/harness-app-sidebar.html?bots=1`);
    await page.waitForFunction(() => typeof window.appSidebarSeedCloud === "function" && window.appSidebarState);
    await expect(page.getByRole("button", { name: "Workspaces", exact: true }).first()).toBeVisible();
    await expect(page.locator("[data-rail-bots]")).toHaveCount(0);
    await page.evaluate(() => window.appSidebarSeedCloud());
    await page.locator("[data-rail-bots]").click();
    const queue = page.locator("[data-bot-queue-row]");
    await expect(page.locator("[data-bot-user-message]")).toHaveText(message.text);
    await expect(page.locator("[data-bot-activity-label]")).toHaveText("Working");
    await expect(queue).toContainText(pending.text);
    check("The Cloud owner sees one live activity line and a queued follow-up", writes.length === 0);

    await page.locator("[data-bot-stop]").click();
    await expect(page.locator('[data-bot-pending-action="send"]')).toBeVisible();
    await expect(page.locator("[data-bot-activity-label]")).toHaveCount(0);
    await expect(queue).toContainText(pending.text);
    await expect(page.getByText("Held", { exact: true })).toHaveCount(0);
    expect(writes).toEqual([{ path: base + "/stop", body: { expectedRevision: 2 } }]);
    check("Stop preserves queued text until the owner chooses to send", true);

    await page.locator("[data-bots-all-toggle]").click();
    await expect(page.locator("[data-bot-tile-open]")).toHaveAccessibleName("Open " + bot.name);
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
    await page.waitForFunction(() => typeof window.appSidebarSeedCloud === "function" && window.appSidebarState);
    await page.evaluate(() => window.appSidebarSeedCloud());
    await page.locator("[data-rail-bots]").click();
    await expect(page.locator("[data-bot-turn-retry]")).toBeVisible();
    await expect(page.locator('[data-bot-pending="recovery"]')).toHaveCount(0);
    check("A failed request on a healthy machine offers a retry without replay on load", writes.length === 1);
  } finally {
    endPoll();
    await page.unroute("https://api.example.test/**", route);
  }
}
