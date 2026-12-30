import { expect } from "@playwright/test";

/** Run in a chat's replies, over an engine that runs nothing: what a mouse and a keyboard can do with it. */
export async function runCommandRunsSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const card = (at) => page.locator(".zeros-md-codeblock").nth(at);
  const bar = (at) => card(at).getByRole("toolbar", { name: "Code block actions" });
  const box = page.locator("[data-command-run]");
  const status = box.getByRole("status");
  const active = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  const runsSent = () => page.evaluate(() => window.commandRunsFixture.sent.filter(({ command }) => command?.run).map(({ cwd, command }) => [cwd, command.run]));
  const open = async (query) => {
    await page.goto(`${harnessBase}/harness-command-runs.html${query}`, { waitUntil: "networkidle" });
    await expect(card(0)).toBeVisible();
  };

  await open("");
  const buttons = await bar(0).getByRole("button").evaluateAll((all) => all.map((button) => button.getAttribute("aria-label")));
  check("Run stands before Copy", buttons.length === 2 && buttons[0] === "Run" && /copy/i.test(buttons[1]), JSON.stringify(buttons));
  await bar(0).getByRole("button", { name: "Run" }).focus();
  await page.keyboard.press("Enter");
  await expect(status).toHaveText("Running…");
  check("Run becomes Stop under the same focus", (await active()) === "Stop", await active());
  const [above, below] = [await card(0).boundingBox(), await box.boundingBox()];
  check("the box stands right under the command, as wide as it", below.x === above.x && below.width === above.width && below.y >= above.y + above.height && below.y - above.y - above.height <= 8, JSON.stringify({ above, below }));
  await expect(box).toContainText("http://localhost:5173/");
  await page.evaluate(() => window.commandRunsFixture.print("\x1b]8;;https://example.org/real\x07the docs\x1b]8;;\x07\r\n"));
  await expect(box).toContainText("the docs");
  const line = await box.locator(".xterm-rows > div", { hasText: "the docs" }).boundingBox();
  await page.mouse.move(line.x + 20, line.y + line.height / 2);
  await expect(box.locator('[role="status"][dir="ltr"]')).toHaveText("https://example.org/real");
  await page.mouse.move(0, 0);
  await expect(box.locator('[role="status"][dir="ltr"]')).toHaveCount(0);
  await expect.poll(() => bar(0).evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
  await page.keyboard.press("Enter");
  await expect(status).toHaveText("Stopped");
  check("Stop becomes Run again and keeps the focus", (await active()) === "Run", await active());

  await card(1).hover();
  await bar(1).getByRole("button", { name: "Run" }).dblclick();
  const second = page.locator("[data-command-run]").nth(1);
  await expect(second.getByRole("status")).toHaveText("Exited with code 1");
  await expect(second).toContainText("1 failed");
  check("a double click runs once, without the block's prompt", JSON.stringify((await runsSent()).map(([, run]) => run)) === JSON.stringify(["pnpm dev --filter web", "pnpm vitest run auth"]), JSON.stringify(await runsSent()));
  const again = async (press) => {
    const before = (await runsSent()).length;
    await bar(1).getByRole("button", { name: "Run" }).click();
    await press(bar(1).getByRole("button", { name: "Stop" }));
    await page.waitForTimeout(600);
    return (await runsSent()).length - before;
  };
  await page.waitForTimeout(600);
  const held = await again(async (stop) => { await stop.hover(); await page.mouse.down(); await expect(second.getByRole("status")).toHaveText("Exited with code 1"); await page.waitForTimeout(600); await page.mouse.up(); });
  // In the page, as the next question from here can come too late for "just after its end".
  const late = await again(() => second.evaluate((element) => new Promise((resolve) => {
    const look = () => {
      if (element.dataset.commandRun !== "ended") return requestAnimationFrame(look);
      const button = element.previousElementSibling.querySelector('button[aria-label="Run"]');
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      resolve();
    };
    look();
  })));
  check("a press on Stop starts nothing when the command ends under it", held === 1 && late === 1, JSON.stringify({ held, late }));
  await second.getByRole("button", { name: "Open terminal" }).click();
  const terminal = page.locator('[data-terminal-session][aria-hidden="false"]');
  await expect(terminal).toContainText("1 failed");
  await expect.poll(() => terminal.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await expect(second.getByRole("status")).toHaveText("Exited with code 1");
  await second.getByRole("button", { name: "Close" }).click();
  await expect(page.locator("[data-command-run]")).toHaveCount(1);
  await expect(terminal).toContainText("1 failed");

  await open("?stuck");
  await bar(0).getByRole("button", { name: "Run" }).click();
  await expect(status).toHaveText("The command didn't start");
  await expect(bar(0).getByRole("button", { name: "Run" })).toHaveCount(1);
  await box.getByRole("button", { name: "Open terminal" }).click();
  await expect(page.getByRole("region", { name: "Terminal" }).or(page.locator("[data-terminal-session]")).first()).toContainText("Would you like to update?");
  await page.keyboard.type("n");
  await expect(status).toHaveText("Exited with code 0");
  check("a command whose shell waits says so, and runs once its terminal got the answer", true);

  await open("?in=cloud&more&light");
  const last = bar(2).getByRole("button", { name: "Run in cloud" });
  await last.focus();
  await page.keyboard.press("ArrowDown");
  const here = page.getByRole("menuitem", { name: "Run locally" });
  await expect(here).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(here).toHaveCount(0);
  await expect(last).toBeFocused();
  check("nothing runs without a click", (await runsSent()).length === 0, JSON.stringify(await runsSent()));
  await card(2).hover();
  await last.click({ button: "right" });
  await here.click();
  await expect(status).toHaveText("Exited with code 0 on this Mac");
  check("Run locally runs in this Mac's folder of the repository", (await runsSent())[0]?.[0] === "/Users/arun/code/web", JSON.stringify(await runsSent()));
  const unsafe = page.locator(".zeros-md-codeblock", { hasText: "v24.1.0" });
  check("a block with output between its commands has no Run", (await unsafe.getByRole("button", { name: /^Run/ }).count()) === 0);

  await open("?file");
  const files = page.getByRole("region", { name: "Workbench" });
  const dev = files.locator(".zeros-md-codeblock", { hasText: "pnpm dev" });
  await dev.hover();
  await page.waitForTimeout(600);
  await dev.getByRole("button", { name: "Run" }).click();
  const inFile = files.locator("[data-command-run]");
  await expect(inFile).toContainText("http://localhost:5173/");
  check("Run in a file's preview shows its box there and not at the same command in the chat", (await box.count()) === 1);
  await files.getByRole("button", { name: "Show code" }).click();
  await expect(inFile).toHaveCount(0);
  await files.getByRole("button", { name: "Show preview" }).click();
  await expect(inFile).toContainText("http://localhost:5173/");
  const going = () => page.evaluate(() => window.commandRunsFixture.shells().length);
  check("the command goes on while the preview is left", (await going()) === 1 && (await runsSent()).length === 1, JSON.stringify(await runsSent()));
  const file = (command) => page.evaluate((text) => window.commandRunsFixture.file(`# Web\n\n\`\`\`bash\n${text}\n\`\`\`\n`), command);
  await file("echo chosen");
  await expect(inFile).toHaveCount(0);
  await page.waitForTimeout(600);
  await files.locator(".zeros-md-codeblock").hover();
  await files.getByRole("button", { name: "Run" }).hover();
  await page.mouse.down();
  await file("echo other");
  await expect(files.locator(".zeros-md-codeblock")).toContainText("echo other");
  await page.waitForTimeout(600);
  await page.mouse.up();
  await page.waitForTimeout(100);
  check("a press runs nothing when the file changes its command meanwhile", (await runsSent()).length === 1, JSON.stringify(await runsSent()));
  await files.getByRole("button", { name: "Run" }).click();
  await expect(inFile).toContainText("Exited with code 0");
  check("no page error", errors.length === 0, errors.join("\n"));
}
