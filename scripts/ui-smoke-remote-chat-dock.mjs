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

  await expect(box).toHaveAttribute("placeholder", "Send follow up");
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
  await expect(button("Model: Opus 5.6")).toBeDisabled();
  await box.fill("Written offline");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(card).toContainText("Sends by itself when studio-linux is back");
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
  check("A message that came back can be sent again as a new one", (await calls()).slice(-2).join() === "save: Refused by the computer (null, opus),dismiss");

  const mode = name => button(`Permission mode: ${name}`), model = name => button(`Model: ${name}`);
  await expect(model("Opus 5.6")).toBeVisible();
  await shot("choices");
  await mode("Default").click();
  await expect(mode("Plan")).toBeVisible();
  await box.press("Shift+Tab");
  await expect(mode("Default")).toBeVisible();
  await expect(box).toBeFocused();
  check("Shift+Tab changes the permission mode as a click does", (await calls()).slice(-2).join() === 'AGENT_SET_MODE: {"modeId":"plan"},AGENT_SET_MODE: {"modeId":"default"}');

  await model("Opus 5.6").click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["Default model", "Opus 5.6", "Sonnet 5.6"]);
  await shot("models");
  await page.getByRole("menuitemradio", { name: "Sonnet 5.6" }).click();
  await expect(model("Sonnet 5.6")).toBeVisible();
  await expect(box).toBeFocused();
  await drive("refuse", true);
  await mode("Default").click();
  await expect(page.getByText("That computer doesn’t offer this now. Choose another.")).toBeVisible();
  await expect(mode("Default")).toBeVisible();
  check("A refused choice goes back and says why", true);
  const font = await page.locator("[data-sonner-toast]").first().evaluate(card => getComputedStyle(card).fontFamily);
  check("A toast has the app's font", font === await page.evaluate(() => getComputedStyle(document.body).fontFamily) && font.includes("Geist"), font);
  await drive("refuse", false);
  await drive("elsewhere");
  await expect(model("Default model")).toBeVisible();
  await expect(mode("Plan")).toBeVisible();
  await shot("plan");
  check("A choice made on another device shows here", true);

  const files = type => box.evaluate((element, kind) => {
    const data = new DataTransfer();
    data.items.add(new File(["x"], "notes.txt", { type: "text/plain" }));
    const event = kind === "paste" ? new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
      : new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true });
    return !element.dispatchEvent(event);
  }, type);
  const refusal = page.getByText("This isn't available in a workspace on another computer yet.");
  const taken = [await files("paste"), await files("drop")];
  await expect(refusal.first()).toBeVisible();
  check("A pasted or dropped file is refused in words", taken.every(Boolean));

  await box.fill("Keep going");
  await drive("ask");
  const approval = page.locator("[data-permission-card]");
  await expect(approval).toContainText("pnpm test");
  await shot("approval");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(approval).toBeVisible();
  check("Sending a message never answers the approval above it", (await calls()).at(-1) === "save: Keep going (plan, null)");
  await approval.getByRole("button", { name: /Approve once/ }).click();
  await expect(approval).toHaveCount(0);
  check("The approval is answered by its own button", (await calls()).at(-1) === 'answer: {"decision":"allow"}');

  for (const theme of ["", "&light"]) {
    await page.goto(`${harnessBase}/harness-remote-chat-dock.html?new${theme}`);
    const agent = name => button(`Agent: ${name}`);
    await expect(agent("Claude").or(agent("Codex"))).toBeVisible();
    await agent("Claude").or(agent("Codex")).click();
    await expect(page.getByRole("menuitemradio")).toHaveText(["Codex", "Claude"]);
    await shot(`new${theme && "-light"}`);
    await page.getByRole("menuitemradio", { name: "Codex" }).click();
    await expect(agent("Codex")).toBeVisible();
    await mode("Auto").click();
    await expect(mode("Full access")).toBeVisible();
    await box.fill("Fix the build");
    check("A new chat offers only the agents that can work there, and writes nothing there", (await calls()).length === 0, (await calls()).join());
    await drive("lose", true);
    await box.press("Enter");
    await expect(page.getByText("No answer came back. The message may have been sent.")).toBeVisible();
    await expect(box).toHaveValue("Fix the build");
    await drive("lose", false);
    await box.press("Enter");
    await expect(box).toHaveValue("");
    await expect(agent("Codex")).toHaveCount(0);
    const [lost, made, ...rest] = await calls();
    check("Its first message makes the chat once, with its agent and mode", made === lost && made.startsWith("chats.upsert: codex ") &&
      rest.join() === 'AGENT_SET_MODE: {"modeId":"full"},save: Fix the build (full, null)', [lost, made, ...rest].join());
    await expect(box).toHaveAttribute("placeholder", "Send follow up");
  }
  await page.goto(`${harnessBase}/harness-remote-chat-dock.html?new&signed-out`);
  await box.fill("Fix the build");
  await expect(button("Send message")).toHaveAttribute("aria-disabled", "true");
  await button("Send message").hover();
  await expect(page.getByRole("tooltip")).toContainText("Sign in an agent on studio-linux first.");
  await shot("new-no-agent");
  check("Without an agent that can work there, it says so", true);

  await page.goto(`${harnessBase}/harness-remote-chat-dock.html?light`);
  await expect(card).toContainText("Paused by Priya");
  await expect(button("Model: Opus 5.6")).toBeVisible();
  await shot("light");
  await drive("empty");
  await expect(box).toHaveAttribute("placeholder", "What do you want to work on?");
  check("The message box invites a first message, then a follow-up", true);
  check("The dock runs without page errors", errors.length === 0, errors.join("; "));
}
