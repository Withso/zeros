import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";

/** A chat on another computer: what waits there, who paused it, and the message box below. */
export async function runRemoteChatDockSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const dir = process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR;
  if (dir) await mkdir(dir, { recursive: true });
  const shot = name => dir && page.screenshot({ path: `${dir}/remote-dock-${name}.png` });
  await page.goto(`${harnessBase}/harness-remote-chat-dock.html`);
  const card = page.locator("[data-queued-messages]"), box = page.getByRole("textbox", { name: "Message" });
  const button = name => page.getByRole("button", { name, exact: true });
  const calls = () => page.evaluate(() => globalThis.remoteDock.calls.filter(call => call !== "list"));
  const drive = (name, ...args) => page.evaluate(([to, values]) => globalThis.remoteDock[to](...values), [name, args]);

  await expect(card).toContainText("2 queued messages · Paused by Priya");
  const senders = card.locator("[data-queued-sender]");
  await expect(senders).toHaveText(["Priya", "You"]);
  await shot("paused");
  const edges = await senders.evaluateAll(items => items.map(item => item.getBoundingClientRect().right));
  check("Each waiting message names its sender at the row's end", edges[0] === edges[1]);

  await card.locator("[data-queued-id]").first().hover();
  await expect(card.locator("[data-queued-id]").first().getByRole("button")).toHaveCount(1);
  await expect(card.locator("[data-queued-id]").nth(1).getByRole("button")).toHaveCount(2);
  check("Another person's message can only be copied", true);

  await button("Resume").click();
  await expect(card).not.toContainText("Paused");
  await expect(button("Resume")).toHaveCount(0);
  await drive("away");
  await expect(card).toContainText("Paused while studio-linux was off");
  check("Resume continues the queue, and a machine that was off says so", (await calls()).at(-1) === "AGENT_RESUME_QUEUE");

  await drive("run");
  await button("Stop agent").click();
  await expect(card).toContainText("Paused by you");
  await expect(button("Stop agent")).toHaveCount(0);
  check("Stop ends the turn and pauses what waits", (await calls()).at(-1) === "AGENT_CANCEL");

  await drive("connect", false);
  await expect(button("Resume")).toHaveCount(0);
  await box.fill("Written offline");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(card).toContainText("Sends when studio-linux connects");
  await box.fill("half a thought");
  await box.press("Home");
  await box.press("ArrowUp");
  await box.press("Enter");
  await expect(page.getByText("Editing queued message")).toBeVisible();
  await expect(box).toHaveValue("Written offline");
  await shot("editing");
  await box.fill("Written offline, edited");
  await box.press("Enter");
  await expect(box).toHaveValue("half a thought");
  await expect(card).toContainText("Written offline, edited");
  check("A message is written and changed offline, and the draft comes back", (await calls()).at(-1) === "save: Written offline, edited");

  await box.press("Home");
  await box.press("ArrowUp");
  await box.press("Enter");
  await drive("sent");
  await expect(page.getByText("That message was already sent.")).toBeVisible();
  await expect(box).toHaveValue("half a thought");
  check("A message sent while it is edited is not sent again", !(await calls()).slice(-1)[0].startsWith("save: half"));

  await drive("connect", true);
  await drive("drop");
  const back = page.locator("[data-turn-failure-card]");
  await expect(back).toContainText("Not sent");
  await shot("returned");
  await back.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(back).toHaveCount(0);
  check("A message that came back can be sent again as a new one", (await calls()).slice(-2).join() === "save: Refused by the computer,dismiss");

  await box.fill("Keep going");
  await drive("ask");
  const approval = page.locator("[data-permission-card]");
  await expect(approval).toContainText("pnpm test");
  await shot("approval");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(approval).toBeVisible();
  check("Sending a message never answers the approval above it", (await calls()).at(-1) === "save: Keep going");
  await approval.getByRole("button", { name: /Approve once/ }).click();
  await expect(approval).toHaveCount(0);
  check("The approval is answered by its own button", (await calls()).at(-1) === 'answer: {"decision":"allow"}');

  await page.goto(`${harnessBase}/harness-remote-chat-dock.html?light`);
  await expect(card).toContainText("Paused by Priya");
  await shot("light");
  check("The dock runs without page errors", errors.length === 0, errors.join("; "));
}
