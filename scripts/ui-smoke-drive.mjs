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
  check("a switched-off Drive shows nothing and asks nothing", (await requests("drive.")).length === 0);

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

  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "Memory", exact: true })).toHaveCount(0);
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

  check("search finds names and lines, and Escape clears it", true);

  await open("scene=exists");
  await page.locator("[data-drive-view] input[type=file]").setInputFiles([{ name: "launch-plan.md", mimeType: "text/plain", buffer: Buffer.from("x") }]);
  const question = page.getByRole("dialog", { name: "Replace this file?" });
  await expect(question.getByRole("button", { name: "Replace" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  check("nothing is replaced when the question is closed", (await requests("drive.upload")).length === 1);
}
