import { expect } from "@playwright/test";

/** Edit, reset and undo in a chat on another computer, through the real chat page and bridge. */
export async function runRemoteGoingBackSmoke({ page, check, harnessBase }) {
  const dir = process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR, shot = async name => {
    if (!dir) return;
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${dir}/remote-going-back-${name}.png` });
  };
  const open = query => page.goto(`${harnessBase}/harness-remote-going-back.html${query}`);
  const calls = () => page.evaluate(() => globalThis.goingBack.calls);
  const button = name => page.getByRole("button", { name, exact: true });
  const said = words => page.getByText(words, { exact: true });
  const [FIRST, SECOND, THIRD] = ["Add a retry to the upload.", "Cover it with a test.", "Rename the helper to withRetry."];

  await open("?slow");
  const draft = page.getByRole("textbox", { name: "Message" });
  await draft.click();
  await page.keyboard.type("Round @tot");
  await expect(page.getByText("Loading files")).toBeVisible();
  await page.evaluate(() => globalThis.goingBack.release());
  await expect(page.getByRole("option")).toHaveCount(3);
  await draft.press("Enter");
  await expect(draft.locator("[data-mention-pill]")).toHaveText("total.ts");
  const pages = await page.evaluate(() => globalThis.goingBack.pages);
  check("One checkout read fills the menu and Enter inserts a path without sending", pages.length === 1 && !(await calls()).length, JSON.stringify(pages));
  await draft.press("ControlOrMeta+z");
  await expect(draft).toHaveText("Round @tot");

  await open("");
  await expect(said(THIRD)).toBeVisible();
  await said(SECOND).hover();
  await expect(button("Edit message")).toHaveCount(3);
  await button("Edit message").nth(1).click();
  const editor = page.locator(".is-editing").getByRole("textbox");
  await expect(editor).toHaveText(SECOND);
  await expect(page.locator(".is-editing").getByRole("button")).toHaveCount(1);
  await shot("edit");
  await editor.press("End");
  await page.keyboard.type(" /");
  await expect(page.getByRole("option").filter({ hasText: "/deploy" })).toBeVisible();
  await expect(page.getByRole("option").filter({ hasText: "/compact" })).toHaveCount(0);
  await editor.press("Escape");
  await expect(editor).toBeVisible();
  await editor.press("Backspace");
  await editor.press("Backspace");
  check("An earlier message offers this agent's commands and Escape closes only the list", true);
  await page.keyboard.type(" Use fake timers");
  await editor.press("Enter");
  await expect(said(`${SECOND} Use fake timers`)).toBeVisible();
  await expect(said(THIRD)).toHaveCount(0);
  await expect(page.getByText("The first two tries fail in the test, and the third one passes.")).toBeVisible();
  check("Another text takes the place of a sent message, and what came after it is gone", (await calls()).join() === `AGENT_PROMPT ${JSON.stringify({ prompt: `${SECOND} Use fake timers`, rewinds: { from: 4, lastPrompt: 7 } })}`, (await calls()).join());

  // One that came with a picture, on a computer that takes files.
  const pills = page.locator(".is-editing [data-attachment-pill]"), picture = page.getByRole("button", { name: "Preview upload.png", exact: true });
  const begin = async () => {
    await open("?files");
    await expect(picture).toBeVisible();
    await page.getByText(SECOND).hover();
    await button("Edit message").nth(1).click();
    await expect(pills).toHaveText(["upload.png"]);
  };
  const again = async () => {
    await editor.press("Enter");
    await expect(said(THIRD)).toHaveCount(0);
    await expect(page.getByText("The first two tries fail in the test, and the third one passes.")).toBeVisible();
    return (await calls()).map(call => call.startsWith("AGENT_PROMPT") ? JSON.parse(call.slice(13)) : call);
  };
  await begin();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator(".is-editing").getByRole("button", { name: "Attach file" }).click()]);
  await chooser.setFiles([{ name: "log.txt", mimeType: "text/plain", buffer: Buffer.from("try 1 failed") }]);
  await expect(pills).toHaveCount(2);
  await expect(pills.last()).not.toHaveAttribute("aria-busy", "true");
  await shot("files");
  const [arrived, both] = await again();
  await expect(picture).toBeVisible();
  await expect(page.getByText("log.txt")).toBeVisible();
  await shot("files-sent");
  check("A changed message keeps its picture and takes one more file, which goes first",
    arrived === "attached log.txt" && both.attachments.length === 2 && both.attachments[0].endsWith("0800") && both.prompt === SECOND, JSON.stringify([arrived, both]));

  await begin();
  await pills.getByRole("button", { name: "Remove upload.png" }).click();
  await expect(pills).toHaveCount(0);
  const [none, ...rest] = await again();
  await expect(picture).toHaveCount(0);
  check("A picture that was taken out stays behind", JSON.stringify(none.attachments) === "[]" && !rest.length, JSON.stringify([none, rest]));

  // In a computer's chat "Reset chat" stands alone in the menu: a fork needs files, and it has no side chats.
  const item = page.getByRole("menuitem"), actions = async () => {
    // An earlier turn shows its actions once it is pointed at.
    await page.getByText("The test fails the first two tries and expects the third to pass.").hover();
    await button("Turn actions").nth(1).click();
  };
  await open("");
  await actions();
  await expect(item).toHaveText(["Reset chat"]);
  await item.click();
  const dialog = page.getByRole("dialog", { name: "Reset chat?" });
  await expect(dialog).toContainText("Removes this turn onward. You can undo. Files stay as they are.");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await shot("reset");
  await dialog.getByRole("button", { name: "Reset chat", exact: true }).click();
  await expect(said(SECOND)).toHaveCount(0);
  await expect(said(FIRST)).toBeVisible();
  await shot("undo");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(said(THIRD)).toBeVisible();
  check("A turn and what followed it are taken back, and undone", (await calls()).length === 2 && (await calls())[0] === `chats.rewind ${JSON.stringify({ at: { from: 4, lastPrompt: 7 } })}`, (await calls()).join());

  await actions();
  await item.click();
  await dialog.getByRole("button", { name: "Reset chat", exact: true }).click();
  await expect(said(SECOND)).toHaveCount(0);
  await page.evaluate(() => globalThis.goingBack.tooLate());
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("This chat was continued since.")).toBeVisible();
  await expect(said(SECOND)).toHaveCount(0);
  check("An undo that comes too late says so and changes nothing", true);

  // Priya wrote in between, so only what came after her is one's own to take back.
  await open("?hers");
  await expect(said(THIRD)).toBeVisible();
  await expect(button("Edit message")).toHaveCount(2);
  await expect(button("Turn actions")).toHaveCount(2);
  await page.evaluate(() => globalThis.goingBack.hers());
  const line = said("Priya went back to an earlier message.");
  await expect(line).toBeVisible();
  await expect(said(FIRST)).toBeVisible();
  await expect(said(SECOND)).toHaveCount(0);
  await shot("line");
  check("Nobody is offered another person's message, and who took back theirs is said", true);

  await open("?hers&owner&light");
  await expect(button("Edit message")).toHaveCount(4);
  await shot("owner-light");
  check("The workspace's owner may take back everybody's", true);

  // What the agent there can do, in the same places as in a chat here.
  await open("");
  const box = page.getByRole("textbox", { name: "Message" }), names = page.getByRole("option");
  await box.click();
  await page.keyboard.type("/");
  await expect(names.filter({ hasText: "/deploy" })).toBeVisible();
  await expect(names.filter({ hasText: "/house-style" })).toHaveCount(1);
  await expect(names.filter({ hasText: "/mcp" })).toHaveCount(0);
  await shot("commands");
  await page.keyboard.type("dep");
  await page.keyboard.press("Enter");
  await expect(box).toHaveText("/deploy ");
  await box.fill("");
  await button("Context · 66% used").click();
  await expect(page.getByText("131.0k / 200.0k").or(page.getByText("131k / 200k"))).toBeVisible();
  await shot("context");
  check("The box offers the commands of the agent there, and says how full its context is", true);
  await button("Compact now").click();
  await expect(page.getByText(/^Compacting/).first()).toBeVisible();
  await expect(button("Compact now")).toBeDisabled();
  await shot("compacting");
  await page.evaluate(() => globalThis.goingBack.compacted());
  await expect(page.getByText("Context compacted").first()).toBeVisible();
  await expect(page.getByText(/^Compacting/)).toHaveCount(0);
  await expect(button("Context · 11% used")).toBeVisible();
  check("Compact now shows that it goes on until the agent there is done", true);

  // The plan that waits stands above its bar, though the steps before it are folded.
  await open("?plan");
  await expect(page.getByText(/^Working for/)).toBeVisible();
  const plan = page.getByText("Give up once 60 seconds have passed.");
  await expect(plan).toBeVisible();
  await expect(button("Approve")).toBeVisible();
  await expect(button("Implement in new chat")).toHaveCount(0);
  const [read, bar] = await Promise.all([plan.boundingBox(), button("Approve").boundingBox()]);
  check("A plan can be read while it waits for the person", read.y + read.height <= bar.y, JSON.stringify({ read, bar }));
  await shot("plan");

  // The turn waits for the person: there is a message to send, and nothing to stop.
  await expect(button("Stop agent")).toHaveCount(0);
  await page.getByRole("textbox", { name: "Message" }).fill("Stop after two minutes, please.");
  await expect(button("Approve with note")).toBeVisible();
  await shot("plan-note");
  await button("Send message").click();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveText("");
  const refused = await page.evaluate(() => globalThis.goingBack.calls);
  check("A message refuses the waiting plan and is sent to be planned again", refused.join() === 'answer {"decision":"deny"},save {"text":"Stop after two minutes, please.","modeId":"plan"}', refused.join());
  await expect(button("Approve with note")).toHaveCount(0);

  await open("?plan");
  await page.getByRole("textbox", { name: "Message" }).fill("Then run the tests.");
  await button("Approve with note").click();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveText("");
  const approved = await page.evaluate(() => globalThis.goingBack.calls);
  check("Approve takes what is written along, and not to be planned", approved.join() === 'answer {"decision":"allow"},save {"text":"Then run the tests."}', approved.join());
}
