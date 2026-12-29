import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";

/** Create for a workspace on another computer: the box of This Mac and Cloud, with that computer's agents. */
export async function runRemoteCreateSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const dir = process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR;
  if (dir) await mkdir(dir, { recursive: true });
  const shot = name => dir && page.screenshot({ path: `${dir}/remote-create-${name}.png` });
  const card = page.locator("[data-dispatcher-composer]"), box = card.getByRole("textbox", { name: "Message" });
  const button = name => card.getByRole("button", { name, exact: true }), create = card.locator("[data-create-submit]");
  const calls = () => page.evaluate(() => globalThis.remoteDock.calls.filter(call => call !== "list"));
  const open = async (more = "") => {
    await page.goto(`${harnessBase}/harness-remote-chat-dock.html?create${more}`);
    await expect(create).toHaveText("Create");
    await expect(box).toBeFocused();
  };

  for (const theme of ["", "&light"]) {
    await open(theme);
    await expect(box.locator("[data-placeholder]")).toHaveAttribute("data-placeholder", "What do you want to work on?");
    await expect(card).toHaveCSS("height", "106px");
    await expect(card).toHaveCSS("border-radius", "18px");
    await shot(`empty${theme && "-light"}`);
  }
  await open();
  check("It has the size of the box for This Mac and the caret in it, and its button for files", await button("Add attachment").count() === 1);

  await page.keyboard.type("/plan @src #12");
  await page.waitForTimeout(300);
  const lists = await page.locator("[role=listbox]").count();
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("Second line");
  const lines = await box.innerText();
  await page.keyboard.press("Shift+Tab");
  await expect(button("Permission mode: Plan")).toBeVisible();
  await shot("plan");
  check("What is typed stays letters, Shift+Enter makes a line and Shift+Tab goes to the next mode", lists === 0 && lines.replace(/\n+/g, "|") === "/plan @src #12|Second line", JSON.stringify([lists, lines]));

  await box.fill(Array.from({ length: 30 }, (_, at) => `Line ${at}`).join("\n"));
  await expect(box).toHaveCSS("max-height", "200px");
  const scrolls = await box.evaluate(element => element.scrollHeight > element.clientHeight);
  const top = await card.boundingBox();
  await page.mouse.move(top.x + top.width / 2, top.y);
  await page.mouse.down();
  await page.mouse.move(top.x + top.width / 2, top.y - 60, { steps: 4 });
  await page.mouse.up();
  const taller = (await card.boundingBox()).height - top.height;
  await page.mouse.dblclick(top.x + top.width / 2, (await card.boundingBox()).y);
  await expect(box).toHaveCSS("max-height", "200px");
  check("A long text scrolls, and the upper edge makes the box taller", scrolls && taller > 20, JSON.stringify([scrolls, taller]));

  await box.fill("Fix the build");
  await page.reload();
  await expect(box).toHaveText("Fix the build");
  await expect(box).toBeFocused();
  await page.keyboard.type(" today");
  await box.press("Enter");
  await expect.poll(async () => (await calls()).at(-1)).toMatch(/^save: /);
  const made = await calls();
  await expect(box).toHaveText("");
  check("The text comes back after a restart, and Enter makes the workspace, its chat and the first message", made[0] === "workspace.create" && made[1] === "begins: {}" && made[2].startsWith("chats.upsert: ") &&
    made.at(-1).startsWith("save: Fix the build today ("), made.join());

  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const pill = card.locator("[data-attachment-pill]"), preview = page.getByRole("complementary", { name: "Attachment preview" });
  await card.locator("input[type=file]").setInputFiles({ name: "plan.png", mimeType: "image/png", buffer: picture });
  await page.keyboard.type("Build this");
  await expect(pill).toHaveCount(1);
  // Saved a moment after the last letter.
  await page.waitForTimeout(400);
  await page.reload();
  await expect(pill).toContainText("plan.png");
  await card.getByRole("button", { name: "Open plan.png" }).click();
  await expect.poll(() => preview.locator("img").evaluate(image => image.naturalWidth).catch(() => 0)).toBe(1);
  await shot("file");
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await page.evaluate(() => globalThis.remoteDock.hold());
  await box.press("Enter");
  await expect.poll(async () => (await calls()).some(call => call.startsWith("chats.upsert: "))).toBe(true);
  const { text, files } = await page.waitForFunction(() => globalThis.remoteDock.draft().files && globalThis.remoteDock.draft()).then(handle => handle.jsonValue());
  const early = (await calls()).filter(call => /^(save|attach): /.test(call));
  await page.evaluate(() => globalThis.remoteDock.go());
  await expect.poll(async () => (await calls()).at(-1)).toMatch(/^save: /);
  const last = (await calls()).slice(-2);
  await expect(pill).toHaveCount(0);
  check("A picked file is there after a restart, opens beside the box, and stands in the new chat until the computer has it", text.trim() === "Build this" && files[0].name === "plan.png" && !early.length &&
    last[0] === "attach: plan.png" && last[1].startsWith("save: Build this (") && last[1].endsWith(" + plan.png"), JSON.stringify([text, files, early, last]));

  for (const theme of ["", "&light"]) {
    await open(theme);
    const row = page.locator("[data-dispatcher-context]"), from = row.locator("[data-create-source-trigger]"), into = row.locator("[data-create-target-trigger]"), menu = page.getByRole("dialog");
    await expect(from).toHaveText("main");
    await expect(into).toHaveText("Merge intomain");
    await from.click();
    await expect(menu.getByRole("tab")).toHaveText(["Branches", "Pull requests", "Issues"]);
    // It opens where the person was last.
    await menu.getByRole("tab", { name: "Branches" }).click();
    await expect(menu.getByRole("button", { name: "fix/login" })).toBeVisible();
    await shot(`branches${theme && "-light"}`);
    await menu.getByRole("tab", { name: "Pull requests" }).click();
    await menu.getByText("Faster start of the app").click();
    await expect(menu).toHaveCount(0);
    await into.click();
    await menu.getByRole("option", { name: "release/2.4" }).click();
    await expect(from).toHaveText("#12 · Faster start of the app");
    await expect(into).toHaveText("Merge intorelease/2.4");
    await shot(`row${theme && "-light"}`);
    await box.fill("Review it");
    await box.press("Enter");
    await expect.poll(async () => (await calls()).at(-1)).toMatch(/^save: /);
    const begins = (await calls()).find(call => call.startsWith("begins: "));
    check(`It goes on with a pull request of GitHub's and merges where the person picked${theme && ", also in light"}`, begins === 'begins: {"continues":{"branch":"faster-start","target":"release/2.4","pullRequest":12}}', begins);
  }

  for (const theme of ["", "&light"]) {
    await open(theme);
    await box.fill("Fix the login redirect");
    await page.evaluate(() => { globalThis.remoteDock.updates(); globalThis.remoteDock.connect(false); });
    const line = page.getByRole("status").filter({ hasText: "studio-linux" });
    await expect(line).toHaveText("studio-linux is updating. You can create here again in a moment.");
    await expect(create).toHaveAttribute("aria-disabled", "true");
    await shot(`updating${theme && "-light"}`);
    await page.evaluate(() => globalThis.remoteDock.connect(true));
    await expect(line).toHaveCount(0);
    await expect(create).not.toHaveAttribute("aria-disabled", "true");
    check(`A computer that updates says so, and Create goes on with what was typed once it is back${theme && ", also in light"}`, await box.innerText() === "Fix the login redirect");
  }

  await open();
  await expect(box).toHaveText("Fix the login redirect");
  // Let the editor select its own text. fill("") can send Delete before it sees the browser's selection.
  await box.press("ControlOrMeta+a");
  await box.press("Backspace");
  await expect(box).toHaveText("");
  const menu = page.getByRole("dialog", { name: "Create from source" });
  for (const number of [128, 121]) {
    await page.locator("[data-create-source-trigger]").click();
    await menu.getByRole("tab", { name: "Issues" }).click();
    await menu.getByRole("button", { name: new RegExp(`^#${number} · `) }).click();
    await expect(menu).toHaveCount(0);
    await expect(card.locator("[data-attachment-pill]")).toHaveText(`issue-${number}.md`);
    await expect(box).toContainText(`Work on issue #${number}`);
  }
  await shot("issue");
  await box.press("Enter");
  await expect.poll(async () => (await calls()).at(-1)).toMatch(/^save: /);
  const issue = (await calls()).slice(-2);
  check("An issue takes the place of the one picked before and goes along as a file", issue[0] === "attach: issue-121.md" && issue[1].startsWith("save: Work on issue #121 (") && issue[1].endsWith(" + issue-121.md"), JSON.stringify(issue));

  await page.goto(`${harnessBase}/harness-remote-chat-dock.html?create&before`);
  await expect(create).toHaveText("Create");
  check("An older computer has no button for files", await button("Add attachment").count() === 0);
  check("Nor has it GitHub's branches or a target", await page.locator("[data-create-source-trigger]").innerText() === "Default branch" && await page.locator("[data-create-target-trigger]").count() === 0);
  check("The page runs without page errors", errors.length === 0, errors.join("; "));
}
