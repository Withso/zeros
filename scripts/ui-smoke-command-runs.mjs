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
  await page.mouse.move(0, 0);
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
  await second.getByRole("button", { name: "Open terminal" }).click();
  const terminal = page.locator('[data-terminal-session][aria-hidden="false"]');
  await expect(terminal).toContainText("1 failed");
  await expect.poll(() => terminal.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await expect(second.getByRole("status")).toHaveText("Exited with code 1");
  await second.getByRole("button", { name: "Close" }).click();
  await expect(page.locator("[data-command-run]")).toHaveCount(1);
  await expect(terminal).toContainText("1 failed");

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
  check("no page error", errors.length === 0, errors.join("\n"));
}
