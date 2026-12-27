import { expect } from "@playwright/test";
import { selectSidebarGrouping } from "./ui-smoke/sidebar-menu.mjs";

// "Mark as unread" in a workspace's menu leaves the mark a finished agent
// leaves: the row says Done until the workspace is opened, also after a reload.
export async function runSidebarMarkUnread({ page, check, harnessBase }) {
  const row = (id) => page.locator(`[data-workspace-tab][data-workspace-id="${id}"]`);
  const status = (id) => row(id).locator("[data-sidebar-status-word]");
  const item = page.getByRole("menuitem", { name: "Mark as unread", exact: true });
  const folder = async () => (await page.evaluate(() => window.appSidebarState())).folder;
  const mark = async (target) => {
    await target.click({ button: "right" });
    await item.click();
    await expect(page.getByRole("menu")).toHaveCount(0);
  };
  const start = async (query) => {
    const harness = `${harnessBase}/harness-app-sidebar.html?${query}`;
    await page.goto(harness, { waitUntil: "networkidle" });
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.goto(harness, { waitUntil: "networkidle" });
  };

  await start("conversation");
  await row("ws-atlanta").click();
  await row("ws-seville").click({ button: "right" });
  expect(await page.getByRole("menuitem").allTextContents()).toEqual(
    ["Open in new tab", "Rename…", "Set status", "Mark as unread", "Continue on new branch", "Copy link", "Repository settings", "Pin", "Move to section", "Archive"]);
  await item.click();
  await expect(status("ws-seville")).toHaveText("Done");
  expect(await folder()).toBe("/fixture-workspaces/zeros/atlanta");
  await page.reload({ waitUntil: "networkidle" });
  await expect(status("ws-seville")).toHaveText("Done");
  await row("ws-seville").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Set status" })).toBeVisible();
  await expect(item).toHaveCount(0);
  await page.keyboard.press("Escape");
  await row("ws-seville").click();
  await expect(status("ws-seville")).toHaveCount(0);

  await mark(row("ws-seville"));
  await expect(status("ws-seville")).toHaveText("Done");
  await row("ws-atlanta").click();
  await expect(status("ws-seville")).toHaveText("Done");
  await selectSidebarGrouping(page, "Status");
  await expect(page.getByRole("group", { name: "Needs you workspaces" }).locator('[data-workspace-id="ws-seville"]')).toBeVisible();
  await row("ws-seville").click();
  await expect(status("ws-seville")).toHaveCount(0);
  check("Mark as unread makes a workspace's row say Done until it is opened again, also after a reload and from the open workspace", true);

  await page.evaluate(() => window.appSidebarUpdateWorkspace("ws-new-york", { setupState: "failed" }));
  await expect(status("ws-new-york")).toHaveText("Setup failed");
  await mark(row("ws-new-york"));
  await row("ws-new-york").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Set status" })).toBeVisible();
  await expect(item).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(status("ws-new-york")).toHaveText("Setup failed");
  check("A workspace marked unread by hand still says that its setup failed", true);
}
