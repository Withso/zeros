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
  check("It has the size of the box for This Mac and the caret in it, and no button for files", await button("Add attachment").count() === 0);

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
  check("The text comes back after a restart, and Enter makes the workspace, its chat and the first message", made[0] === "workspace.create" && made[1].startsWith("chats.upsert: ") &&
    made.at(-1).startsWith("save: Fix the build today ("), made.join());
  check("The page runs without page errors", errors.length === 0, errors.join("; "));
}
