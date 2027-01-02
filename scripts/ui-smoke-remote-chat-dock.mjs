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
  // For 200 ms after it got the focus, the editor takes a caret at the very start for a browser's mistake.
  const toRows = async () => {
    await page.waitForTimeout(250);
    await box.press("Home");
    await page.waitForTimeout(50);
    await box.press("ArrowUp");
  };
  const drive = (name, ...args) => page.evaluate(([to, values]) => globalThis.remoteDock[to](...values), [name, args]);

  await expect(box.locator("[data-placeholder]")).toHaveAttribute("data-placeholder", "Send follow up");
  await expect(card).toContainText("2 queued messages · Paused by Priya");
  const senders = card.locator("[data-queued-sender]");
  await expect(senders).toHaveText(["Priya", "You"]);
  await shot("paused");
  const edges = await senders.evaluateAll(items => items.map(item => item.getBoundingClientRect().right));
  check("Each waiting message names its sender at the row's end", edges[0] === edges[1]);

  await card.locator("[data-queued-id]").first().hover();
  await expect(card.locator("[data-queued-id]").first().getByRole("button")).toHaveCount(1);
  await expect(card.locator("[data-queued-id]").nth(1).getByRole("button")).toHaveCount(3);
  check("Another person's message can only be copied", true);

  // A browser may keep its clipboard from the page, as CI's does. This one only notes what is copied.
  await page.evaluate(() => {
    window.copiedHere = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => { window.copiedHere.push(text); } } });
  });
  // With the mouse, in the middle of each button, whatever lies there: the sender's name fades out over them, and took the click.
  const press = async (row, name) => {
    await row.hover();
    const at = await row.getByRole("button", { name, exact: true }).boundingBox();
    await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  };
  const copied = row => row.getByRole("button", { name: "Copied", exact: true }).waitFor({ timeout: 2_000 }).then(() => true, () => false);
  const [theirs, own] = [card.locator("[data-queued-id]").first(), card.locator("[data-queued-id]").nth(1)], pressed = [];
  for (const row of [theirs, own]) { await press(row, "Copy"); pressed.push(await copied(row)); }
  pressed.push(await page.evaluate(() => window.copiedHere.join()) === "Add tests for the retry,Then update the changelog");
  await press(own, "Delete");
  // The computer reports its changed list.
  await drive("away");
  pressed.push(await expect(card.locator("[data-queued-id]")).toHaveCount(1, { timeout: 2_000 }).then(() => true, () => false));
  check("Each button of a waiting message takes the mouse, also under its sender's name", pressed.every(Boolean) && (await calls()).join() === "cancel", [...pressed, ...await calls()].join());
  const unsent = page.locator("[data-turn-failure-card] [data-queued-id]"), did = [];
  for (const name of ["Copy", "Remove", "Edit", "Retry"]) {
    await drive("drop");
    await expect(unsent).toHaveCount(1);
    await press(unsent, name);
    if (name === "Copy") did.push(await copied(unsent));
    else await expect(unsent).toHaveCount(0);
  }
  check("So does each button of a message without a sender", did.every(Boolean) &&
    (await calls()).slice(1).join() === "dismiss,dismiss,save: Refused by the computer (null, opus, null, off),dismiss", (await calls()).slice(1).join());
  await page.goto(`${harnessBase}/harness-remote-chat-dock.html`);
  await expect(card).toContainText("2 queued messages · Paused by Priya");

  await button("Resume").click();
  await expect(card).not.toContainText("Paused");
  await expect(button("Resume")).toHaveCount(0);
  const reason = card.getByText("Starts when other agents on studio-linux are done.");
  await expect(reason).toHaveCount(0);
  await drive("behind", true);
  await expect(reason).toBeVisible();
  await shot("behind");
  await drive("behind", false);
  await expect(reason).toHaveCount(0);
  check("What waits for other agents on that computer says so", true);
  const program = card.getByText("Starts when Claude is ready on studio-linux.");
  await drive("program", {});
  await expect(program).toBeVisible();
  await expect(button("Open Settings")).toHaveCount(0);
  await shot("program");
  // Nobody tells the app how it goes on there: it asks for as long as it shows this.
  await drive("program", { failed: "no-space" }, false);
  await expect(program).toContainText("There isn’t enough space there now.", { timeout: 10_000 });
  await drive("program", null, false);
  await expect(program).toHaveCount(0, { timeout: 10_000 });
  check("What waits for its agent's program says so, and how that goes on", true);
  await drive("signed", "signed-out");
  await expect(card).toContainText("Starts when Claude is signed in on studio-linux.");
  await expect(button("Open Settings")).toBeVisible();
  await shot("sign-in");
  await drive("signed", "signed-in");
  await expect(button("Open Settings")).toHaveCount(0);
  check("What waits for a sign-in leads to it", true);
  await drive("away");
  await expect(card).toContainText("Paused while studio-linux was off");
  check("Resume continues the queue, and a machine that was off says so", (await calls()).at(-1) === "AGENT_RESUME_QUEUE");

  await drive("run");
  await button("Stop agent").click();
  await expect(card).toContainText("Paused by you");
  await expect(button("Stop agent")).toHaveCount(0);
  check("Stop ends the turn and pauses what waits", (await calls()).at(-1) === "AGENT_CANCEL");

  const drawn = async work => {
    await page.evaluate(() => { globalThis.streamRenderCounts = {}; });
    await work();
    await page.waitForTimeout(150);
    const counts = await page.evaluate(() => globalThis.streamRenderCounts);
    return ["ChatBox", "QueuedMessagesCard", "RemoteApprovals", "ModelPill"].map(name => counts[name] ?? 0).join();
  };
  await box.click();
  const typed = [await drawn(() => page.keyboard.press("a")), await drawn(() => page.keyboard.type("bcdefghijk")), await drawn(() => drive("connect", true))];
  await box.fill("");
  // Send turns on with the first letter. The cards and pills have nothing new to say, then or when the computer reports again.
  check("Typing and news without change draw no card and no pill again", typed.join(" | ") === "1,0,0,0 | 0,0,0,0 | 1,0,0,0", typed.join(" | "));

  await drive("connect", false);
  await expect(button("Resume")).toHaveCount(0);
  await expect(button("Model: Opus 5.6")).toBeDisabled();
  await box.fill("Written offline");
  await box.press("Enter");
  await expect(box).toHaveText("");
  await expect(card).toContainText("Sends by itself when studio-linux is back");
  await box.fill("half a thought");
  await toRows();
  await box.press("Enter");
  await expect(page.getByText("Editing queued message")).toBeVisible();
  await expect(box).toHaveText("Written offline");
  await shot("editing");
  await box.fill("Written offline, edited");
  await box.press("Enter");
  await expect(box).toHaveText("half a thought");
  await expect(card).toContainText("Written offline, edited");
  check("A message is written and changed offline, and the draft comes back", (await calls()).at(-1) === "save: Written offline, edited");

  await toRows();
  await box.press("Enter");
  await drive("sent");
  await expect(page.getByText("That message was already sent.")).toBeVisible();
  await expect(box).toHaveText("half a thought");
  check("A message sent while it is edited is not sent again", !(await calls()).slice(-1)[0].startsWith("save: half"));

  await drive("connect", true);
  const goesOn = page.locator("[data-permission-card]");
  await drive("goOn", true);
  await expect(goesOn).toContainText("Agents passed work on 50 times without you. Continue?");
  await expect(goesOn.getByRole("button")).toHaveText([/^Continue/, /^Stop here/]);
  await expect(goesOn.getByRole("button", { name: /^Stop here/ })).toBeFocused();
  await shot("go-on");
  await page.waitForTimeout(600); // A card takes no click that was under way when it came.
  await goesOn.getByRole("button", { name: /^Continue/ }).click();
  await expect(goesOn).toHaveCount(0);
  await drive("goOn", false);
  await drive("goOn", true);
  await expect(goesOn).toHaveCount(1);
  // They wrote there instead, or answered on another device.
  await drive("goOn", false);
  await expect(goesOn).toHaveCount(0);
  await expect(box).toHaveText("half a thought");
  check("Agents that went on often alone ask before they go on, and the draft stays", (await calls()).at(-1) === "goOn: true");
  await drive("drop");
  const back = page.locator("[data-turn-failure-card]");
  await expect(back).toContainText("Not sent");
  await shot("returned");
  await back.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(back).toHaveCount(0);
  check("A message that came back can be sent again as a new one", (await calls()).slice(-2).join() === "save: Refused by the computer (null, opus, null, off),dismiss");

  const mode = name => button(`Permission mode: ${name}`), model = name => button(`Model: ${name}`);
  await expect(model("Opus 5.6")).toBeVisible();
  await shot("choices");
  await mode("Default").click();
  await expect(mode("Plan")).toBeVisible();
  await box.press("Shift+Tab");
  await expect(mode("Default")).toBeVisible();
  await expect(box).toBeFocused();
  check("Shift+Tab changes the permission mode as a click does", (await calls()).slice(-2).join() === 'AGENT_SET_MODE: {"modeId":"plan"},AGENT_SET_MODE: {"modeId":"default"}');

  const menu = page.locator("[data-model-picker]"), entries = () => menu.locator("[data-model-key]").evaluateAll(items => items.map(item => item.dataset.modelKey)), entry = key => menu.locator(`[data-model-key="${key}"]`);
  // Chosen before anybody could say how hard it thinks: its computer runs it as the agent starts it.
  await model("Opus 5.6").click();
  await expect(menu.locator("[data-model-options]")).toContainText("Default");
  check("A chat's menu has the computer's models for its agent", (await entries()).join() === "claude:,claude:opus,claude:sonnet", (await entries()).join());
  await shot("models");
  await entry("claude:sonnet").click();
  await expect(model("Sonnet 5.6 High")).toBeVisible();
  await expect(box).toBeFocused();
  await page.keyboard.press("Meta+Shift+Slash");
  await expect(model("Sonnet 5.6 Low")).toBeVisible();
  await model("Sonnet 5.6 Low").click();
  await entry("claude:opus").click();
  await expect(model("Opus 5.6 High")).toBeVisible();
  // For a moment after the menu closed no key belongs to the box.
  await expect(box).toBeFocused();
  await page.keyboard.press("Meta+Shift+KeyE");
  await expect(model("Opus 5.6 High Fast")).toBeVisible();
  await expect(box).toBeFocused();
  check("A model takes its effort and Fast along, and the keys of a chat here change them", (await calls()).slice(-4).join() === [
    '{"modelId":"sonnet","effort":"high","speed":"off"}', '{"modelId":"sonnet","effort":"low","speed":"off"}', '{"modelId":"opus","effort":"high","speed":"off"}', '{"modelId":"opus","effort":"high","speed":"fast"}',
  ].map(change => `AGENT_SET_MODEL: ${change}`).join(), (await calls()).slice(-4).join());
  await model("Opus 5.6 High Fast").click();
  await shot("models-set");
  await entry("claude:sonnet").click();
  await expect(model("Sonnet 5.6 Low")).toBeVisible();
  await drive("refuse", true);
  await mode("Default").click();
  await expect(page.getByText("That computer doesn’t offer this now. Choose another.")).toBeVisible();
  await expect(mode("Default")).toBeVisible();
  check("A refused choice goes back and says why", true);
  const font = await page.locator("[data-sonner-toast]").first().evaluate(card => getComputedStyle(card).fontFamily);
  check("A toast has the app's font", font === await page.evaluate(() => getComputedStyle(document.body).fontFamily) && font.includes("Geist"), font);
  await drive("refuse", false);
  await drive("elsewhere");
  await expect(model("Claude, Default model")).toBeVisible();
  await expect(mode("Plan")).toBeVisible();
  await shot("plan");
  check("A choice made on another device shows here", true);

  const files = (type, name = "notes.txt") => box.evaluate((element, [kind, named]) => {
    const data = new DataTransfer();
    data.items.add(new File(["x"], named, { type: "text/plain" }));
    const event = kind === "paste" ? new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
      : new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true });
    return !element.dispatchEvent(event);
  }, [type, name]);
  const pasteText = (text, html) => box.evaluate((element, [plain, rich]) => {
    const data = new DataTransfer();
    data.setData("text/plain", plain);
    if (rich) data.setData("text/html", rich);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [text, html]);
  const sent = async () => { await box.press("Enter"); await expect(box).toHaveText(""); return (await calls()).at(-1); };
  const typedText = "  /fix @src #12 $skill";
  await box.fill("");
  await page.keyboard.type(typedText);
  await expect(page.getByRole("listbox")).toHaveCount(0);
  const asTyped = await sent();
  const code = "\tif (ready) {\n\t\treturn [\"/a\", \"@b\"];\n\t}\n\n  // see https://github.com/acme/web/pull/12 and /Users/priya/notes.md";
  await pasteText(code, `<pre><b>${code}</b></pre>`);
  const asPasted = await sent();
  check("What is typed or pasted goes letter by letter", [[asTyped, typedText], [asPasted, code]].every(([call, text]) => call === `save: ${text} (plan, null)`), JSON.stringify([asTyped, asPasted]));

  // Somebody writes while the approval comes, and only then looks up.
  const approval = page.locator("[data-permission-card]");
  await box.click();
  await page.keyboard.type("Keep");
  const quiet = (await calls()).length;
  await drive("ask");
  await expect(approval).toContainText("pnpm test");
  await page.keyboard.type(" on it", { delay: 90 });
  await page.keyboard.press("Enter");
  await expect(approval).toBeVisible();
  await expect(box).toHaveText("Keep");
  await expect(box).not.toBeFocused();
  check("An approval takes the keyboard from a message that is half written, and what is typed on answers nothing", (await calls()).length === quiet, (await calls()).slice(quiet).join());
  await shot("approval");
  await box.click();
  await page.keyboard.type(" going");
  await page.keyboard.press("Enter");
  await expect(box).toHaveText("");
  await expect(approval).toBeVisible();
  check("Sending a message never answers the approval above it", (await calls()).at(-1) === "save: Keep going (plan, null)");
  await box.fill("Not yet");
  const before = (await calls()).length;
  // For a moment after somebody typed on over it, a card takes no key.
  await page.waitForTimeout(1_200);
  await approval.getByRole("button", { name: /Approve once/ }).focus();
  await page.keyboard.press("Enter");
  await expect(approval).toHaveCount(0);
  await expect(box).toHaveText("Not yet");
  check("Enter on the approval answers it, and leaves the draft where it is", (await calls()).slice(before).join() === 'answer: {"decision":"allow"}', (await calls()).slice(before).join());

  await drive("ask", "ExitPlanMode: # Plan␊␊Add a line");
  await expect(page.getByText("# Plan␊␊Add a line")).toBeVisible();
  await expect(page.getByText("Plan ready for review")).toHaveCount(0);
  await drive("plan", "# Plan\n\nAdd a line");
  await expect(page.getByText("Plan ready for review")).toBeVisible();
  await expect(box).toBeVisible();
  await shot("plan-ready");
  await expect(box).toHaveText("Not yet");
  await page.waitForTimeout(600);
  await button("Approve with note").click();
  await expect(page.getByText("Plan ready for review")).toHaveCount(0);
  await expect(box).toHaveText("");
  check("A finished plan that stands in the chat has Local's card above the message box, and before that a card with its words", (await calls()).slice(-2).join() === 'answer: {"decision":"allow"},save: Not yet', (await calls()).slice(-2).join());

  // Files: over the button, by the clipboard and dropped.
  const long = Array.from({ length: 400 }, (_, line) => `line ${line}`).join("\n");
  const plus = button("Add attachment"), pills = box.locator("[data-attachment-pill]"), settled = pill => expect(pill).not.toHaveAttribute("aria-busy", "true");
  const since = async from => (await calls()).slice(from);
  for (const theme of ["", "?light"]) {
    await page.goto(`${harnessBase}/harness-remote-chat-dock.html${theme}`);
    await plus.click();
    const items = page.getByRole("menuitem");
    await expect(items).toHaveCount(1);
    await shot(`files-menu${theme && "-light"}`);
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), items.click()]);
    await chooser.setFiles([{ name: "plan.png", mimeType: "image/png", buffer: Buffer.from("not really a picture") }]);
    await expect(pills).toHaveText(["plan.png"]);
    await box.press("End");
    await page.keyboard.type("What is wrong here?");
    await files("paste");
    await files("drop", "log.txt");
    await expect(pills).toHaveCount(3);
    for (let at = 0; at < 3; at++) await settled(pills.nth(at));
    await shot(`files${theme && "-light"}`);
  }
  await expect.poll(() => page.evaluate(() => globalThis.remoteDock.draft())).toMatchObject({ text: expect.stringContaining("What is wrong here?"), files: [{ name: "plan.png" }, { name: "notes.txt" }, { name: "log.txt" }] });
  await box.press("Enter");
  await expect(box).toHaveText("");
  await expect(card.locator("[data-queued-id]").last()).toContainText("What is wrong here?");
  await shot("files-waiting");
  await expect.poll(async () => (await since(0)).at(-1)).toBe("goes: What is wrong here?");
  const [one, two, three, ...message] = await since(0);
  check("Chosen, pasted and dropped files go to the computer, then the message that names them",
    [one, two, three].sort().join() === "attach: log.txt,attach: notes.txt,attach: plan.png" && message.join() === "save: What is wrong here? (null, opus, null, off) + plan.png + notes.txt + log.txt,goes: What is wrong here?", [one, two, three, ...message].join());

  let from = (await calls()).length;
  await drive("hold");
  await pasteText(long);
  await expect(pills).toHaveCount(1);
  await expect(pills).toHaveAttribute("aria-busy", "true");
  await button("Send message").click();
  await expect(box).toHaveText("");
  const last = card.locator("[data-queued-id]").last();
  await expect(last).toContainText("Pasted text");
  await page.waitForTimeout(300);
  await shot("files-on-the-way");
  const waits = await since(from);
  await drive("go");
  await expect.poll(async () => (await since(from)).length).toBe(3);
  await shot("files-alone-waiting");
  const alone = await since(from);
  check("A long paste is a file, its message waits below until it is there, and it can go without a word", waits.length === 1 && /^save: {2}\(null, opus, null, off\) \+ Pasted text .*\.txt$/.test(alone[0]) &&
    /^attach: Pasted text .*\.txt$/.test(alone[1]) && alone[2] === "goes: ", JSON.stringify(alone));

  from = (await calls()).length;
  await files("paste", "wrong.txt");
  await settled(pills);
  await pills.getByRole("button", { name: "Remove wrong.txt" }).click();
  await expect(pills).toHaveCount(0);
  await page.waitForTimeout(500);
  const soon = await since(from);
  await expect.poll(() => since(from), { timeout: 8_000 }).toEqual(["attach: wrong.txt", "detach: wrong.txt"]);
  check("A file that is taken out goes away on the computer too, but not in the same moment", soon.join() === "attach: wrong.txt", soon.join());

  const notSent = page.locator("[data-turn-failure-card]");
  const noSpace = page.getByText("There is no space left on studio-linux. Make some room there, then try again.");
  for (const theme of ["?light", ""]) {
    await page.goto(`${harnessBase}/harness-remote-chat-dock.html${theme}`);
    await drive("full", true);
    await files("paste", "error.txt");
    await box.press("End");
    await page.keyboard.type("What went wrong here?");
    await box.press("Enter");
    await expect(noSpace.first()).toBeVisible();
    await expect(notSent).toContainText("What went wrong here?");
    await page.waitForTimeout(400);
    await shot(`files-no-space${theme && "-light"}`);
  }
  const refused = await since(0);
  await drive("full", false);
  await notSent.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(async () => (await since(0)).at(-1)).toBe("goes: What went wrong here?");
  await expect(notSent).toHaveCount(0);
  check("A computer without space says so, and the message with its file goes once it has some", refused.join() === "save: What went wrong here? (null, opus, null, off) + error.txt" &&
    (await since(refused.length)).filter(call => !call.startsWith("dismiss")).join() === "save: What went wrong here? (null, opus, null, off) + error.txt,attach: error.txt,goes: What went wrong here?", (await since(0)).join());

  for (const theme of ["?light", ""]) {
    await page.goto(`${harnessBase}/harness-remote-chat-dock.html${theme}`);
    await drive("connect", false);
    await files("paste", "error.txt");
    await settled(pills);
    await box.press("End");
    await page.keyboard.type("What went wrong here?");
    await shot(`files-away${theme && "-light"}`);
    await box.press("Enter");
    await expect(box).toHaveText("");
    await expect(card.locator("[data-queued-id]").last()).toContainText("What went wrong here?");
    await page.waitForTimeout(400);
    await shot(`files-away-waiting${theme && "-light"}`);
  }
  const whileAway = await since(0);
  await drive("connect", true);
  await expect.poll(async () => (await since(0)).at(-1)).toBe("goes: What went wrong here?");
  check("Without a connection a file and its message wait on this Mac, and go together once it is there", whileAway.join() === "save: What went wrong here? (null, opus, null, off) + error.txt" &&
    (await since(whileAway.length)).join() === "attach: error.txt,goes: What went wrong here?", (await since(0)).join());

  await page.goto(`${harnessBase}/harness-remote-chat-dock.html?before`);
  await expect(model("Opus 5.6")).toBeVisible();
  const older = [await plus.count(), await files("paste"), await files("drop")];
  await expect(page.getByText("This isn't available in a workspace on another computer yet.").first()).toBeVisible();
  await pasteText(long);
  const asLong = await sent();
  check("A computer from before files has no button for them, refuses one in words, and gets a long paste letter by letter",
    older.join() === "0,true,true" && asLong === `save: ${long} (null, opus)`, JSON.stringify([older, asLong.slice(0, 40), asLong.slice(-20)]));

  for (const theme of ["", "&light"]) {
    await page.goto(`${harnessBase}/harness-remote-chat-dock.html?new${theme}`);
    const start = model("Claude, Default model").or(model("Codex, Default model"));
    await start.click();
    const every = await entries();
    await shot(`new${theme && "-light"}`);
    await entry("codex:gpt").click();
    await expect(model("GPT 6.1 High")).toBeVisible();
    await mode("Auto").click();
    await expect(mode("Full access")).toBeVisible();
    await box.fill("Fix the build");
    check("A new chat offers only the agents that can work there, and writes nothing there",
      every.join() === "codex:,codex:gpt,claude:,claude:opus,claude:sonnet" && (await calls()).length === 0, [...every, ...await calls()].join());
    await drive("lose", true);
    await box.press("Enter");
    await expect(page.getByText("No answer came back. The message may have been sent.")).toBeVisible();
    await expect(box).toHaveText("Fix the build");
    await drive("lose", false);
    await box.press("Enter");
    await expect(box).toHaveText("");
    await expect(model("GPT 6.1 High")).toBeVisible();
    const [lost, made, ...rest] = await calls();
    check("Its first message makes the chat once, with its agent, mode, model and effort", made === lost && made.startsWith("chats.upsert: codex ") &&
      rest.join() === 'AGENT_SET_MODE: {"modeId":"full"},AGENT_SET_MODEL: {"modelId":"gpt","effort":"high"},save: Fix the build (full, gpt, high, off)', [lost, made, ...rest].join());
    await expect(box.locator("[data-placeholder]")).toHaveAttribute("data-placeholder", "Send follow up");
  }
  // The person's own default, as in every other new chat, until they pick another for this one.
  await page.evaluate(() => localStorage.setItem("zeros-default-model-selection", JSON.stringify({ agentId: "claude", model: "sonnet" })));
  const first = [];
  for (const other of [false, true]) {
    await page.goto(`${harnessBase}/harness-remote-chat-dock.html?new`);
    await expect(model("Sonnet 5.6 Low")).toBeVisible();
    if (!other) await shot("new-own-model");
    else {
      await model("Sonnet 5.6 Low").click();
      await entry("claude:").click();
      await expect(model("Claude, Default model")).toBeVisible();
    }
    await box.fill("Fix the build");
    await box.press("Enter");
    await expect(box).toHaveText("");
    first.push(...(await calls()).slice(1));
  }
  check("A new chat begins with the person's own default model, unless they pick another for it",
    first.join() === 'AGENT_SET_MODEL: {"modelId":"sonnet","effort":"low"},save: Fix the build (null, sonnet, low, off),save: Fix the build (null, null)', first.join());
  await page.evaluate(() => localStorage.clear());

  await page.goto(`${harnessBase}/harness-remote-chat-dock.html?new&signed-out`);
  await box.fill("Fix the build");
  await expect(button("Send message")).toHaveAttribute("aria-disabled", "true");
  await button("Send message").hover();
  await expect(page.getByRole("tooltip")).toContainText("Sign in an agent on studio-linux first.");
  await shot("new-no-agent");
  check("Without an agent that can work there, it says so", true);

  // Favorites are the person's own: here as in every other chat.
  await page.evaluate(() => localStorage.setItem("zeros-model-dock", JSON.stringify({ v: 2, entries: [{ agentId: "codex", model: "gpt" }, { agentId: "claude", model: "opus" }], seeded: ["claude", "codex"] })));
  await page.goto(`${harnessBase}/harness-remote-chat-dock.html`);
  await model("Opus 5.6").click();
  await expect(menu.locator("[data-model-favorite]")).toHaveCount(1);
  const mine = await entries();
  await shot("favorites");
  await page.keyboard.press("ArrowRight");
  await expect(menu.locator("[data-model-key]")).toHaveCount(3);
  check("Favorites come first where the computer offers any, and the rest is a key away", mine.join() === "claude:,claude:opus" && await menu.locator("[data-model-favorite]").count() === 0, mine.join());
  await page.evaluate(() => localStorage.clear());

  await page.goto(`${harnessBase}/harness-remote-chat-dock.html?before`);
  await model("Opus 5.6").click();
  await expect(entry("claude:sonnet")).toBeVisible();
  const nothingToSet = await menu.locator("[data-model-options]").count() === 0;
  await entry("claude:sonnet").click();
  await expect(model("Sonnet 5.6")).toBeVisible();
  await box.fill("As before");
  await box.press("Enter");
  await expect(box).toHaveText("");
  check("A computer from before is told of no effort and no speed", nothingToSet && (await calls()).join() === 'AGENT_SET_MODEL: {"modelId":"sonnet"},save: As before (null, sonnet)', (await calls()).join());

  await page.goto(`${harnessBase}/harness-remote-chat-dock.html?light`);
  await expect(card).toContainText("Paused by Priya");
  await expect(button("Model: Opus 5.6")).toBeVisible();
  await shot("light");
  await drive("empty");
  await expect(box.locator("[data-placeholder]")).toHaveAttribute("data-placeholder", "What do you want to work on?");
  check("The message box invites a first message, then a follow-up", true);
  await page.goto(`${harnessBase}/harness-remote-chat-dock.html`);
  await drive("run");
  const changing = card.locator("[data-queued-id]").nth(1);
  await press(changing, "Edit");
  await expect(box).toHaveText("Then update the changelog");
  await box.fill("Then update the changelog and the docs");
  await shot("changing");
  await box.press("Enter");
  await expect(changing).toContainText("and the docs");
  await expect(box).toHaveText("");
  await press(changing, "Send now");
  // The computer reports its changed list.
  await drive("behind", false);
  await expect(card.locator("[data-queued-id]")).toHaveCount(1);
  check("A waiting message takes other words where it waits, and joins the turn that runs", (await calls()).join() === "hold,change: Then update the changelog and the docs,steer", (await calls()).join());

  check("The dock runs without page errors", errors.length === 0, errors.join("; "));
}
