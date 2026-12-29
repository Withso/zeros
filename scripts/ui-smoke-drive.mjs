import { expect } from "@playwright/test";

/** The project page's Drive in the real window: only the engine's answers are
 *  a fixture. Keyboard and focus, which jsdom can't prove. */
export async function runDriveSmoke({ page, harnessBase, check }) {
  const open = async (query) => {
    await page.goto(`${harnessBase}/harness-drive.html?${query}`);
    // The first page waits for Vite to compile the whole window.
    await expect(page.locator("[data-zeros-root]").first()).toBeVisible({ timeout: 45_000 });
  };
  const requests = (op) => page.evaluate((name) => window.__drive.requests().filter((entry) => entry.op.startsWith(name)), op);
  const row = (path) => page.locator(`[data-drive-file="file:${path}"] [role=button]`).first();

  await open("today");
  await expect(page.getByRole("tab", { name: "Workspaces" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Drive" })).toHaveCount(0);
  await open("today&scene=chat");
  await expect(page.getByRole("button", { name: "Copy output" })).toBeVisible();
  check("a switched-off Drive shows nothing and asks nothing", (await requests("drive.")).length === 0);
  const footer = () => page.getByRole("button", { name: "Copy output" }).evaluate((copy) => {
    const box = copy.parentElement.getBoundingClientRect();
    return [box.top, box.height];
  });
  const without = await footer();

  await open("scene=list");
  await expect(row("MEMORY.md")).toBeVisible();
  await row("notes/launch-plan.md").focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Actions for launch-plan.md" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem")).toHaveText(["Show in Finder", "Download", "Delete"]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Actions for launch-plan.md" })).toBeFocused();
  await row("MEMORY.md").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Memory", exact: true })).toBeVisible();

  const history = page.getByRole("complementary", { name: "History" });
  await history.getByRole("button", { name: /Offline maps/ }).click();
  await page.getByRole("radio", { name: "Changes" }).click();
  await expect(page.getByText("The map tiles are cached for seven days")).toBeVisible();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect.poll(() => requests("drive.restore")).toEqual([{ op: "drive.restore", params: { versionId: "memory-4" } }]);

  await expect(history.getByRole("button", { name: /Now/ })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(history).toHaveCount(0);
  await expect(row("MEMORY.md")).toBeFocused();
  check("a file opens and closes from the keyboard, back on its row", true);

  const search = page.getByRole("searchbox", { name: "Search the Drive" });
  await search.fill("price");
  await expect(row("research/trip-prices.csv")).toBeVisible();
  await expect(page.getByText("Decide the price of the family trip")).toBeVisible();
  await expect(row("AGENTS.md")).toHaveCount(0);
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(row("AGENTS.md")).toBeVisible();

  await page.getByRole("switch", { name: "Show deleted files" }).click();
  await page.locator('[data-drive-deletion="one"]').hover();
  await page.getByRole("button", { name: "Restore old-plan.md" }).click();
  await expect.poll(() => requests("drive.undoDelete")).toEqual([{ op: "drive.undoDelete", params: { groupId: "one" } }]);
  check("search and the deleted files work in the list", true);

  await open("scene=exists");
  await page.locator("[data-drive-view] input[type=file]").setInputFiles([{ name: "launch-plan.md", mimeType: "text/plain", buffer: Buffer.from("x") }]);
  const question = page.getByRole("dialog", { name: "Replace this file?" });
  await expect(question.getByRole("button", { name: "Replace" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  check("nothing is replaced when the question is closed", (await requests("drive.upload")).length === 1);

  await open("scene=chat");
  const line = page.locator("[data-drive-chat-line]");
  await expect(line).toHaveText("Changed MEMORY.md in the DriveUndo");
  const shown = await footer();
  check("the chat line moves nothing", shown.every((value, index) => Math.abs(value - without[index]) < 0.5), JSON.stringify({ without, shown }));
  await line.getByRole("button", { name: "Undo" }).click();
  await expect(line).toHaveText("Undid the change to MEMORY.mdRedo");
  await line.getByRole("button", { name: "Undid the change to MEMORY.md" }).click();
  await expect(page.getByRole("heading", { name: "Memory", exact: true })).toBeVisible();
  check("the chat line undoes and opens its file", true);
}
