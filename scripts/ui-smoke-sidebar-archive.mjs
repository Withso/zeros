import { expect } from "@playwright/test";
import { selectSidebarGrouping } from "./ui-smoke/sidebar-menu.mjs";

// Archive moves a row into Archived at the click, with no busy state; the
// archived row opens its history, and Unarchive while the archive still runs
// puts the row back at once. The engine refuses a restore during an archive,
// so the restore waits for the archive to land.
export async function runSidebarArchiveFlow({ page, check, harnessBase }) {
  const harness = `${harnessBase}/harness-app-sidebar.html?archive-flow`;
  await page.goto(harness, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(harness, { waitUntil: "networkidle" });
  await selectSidebarGrouping(page, "Status");

  const id = "ws-boston";
  const live = page.locator(`[data-workspace-tab][data-workspace-id="${id}"]`);
  const archived = page.locator(`[data-sidebar-archived="${id}"]`);
  const requests = (op) =>
    page.evaluate((name) => window.appSidebarRequests.filter((request) => request.op === name).length, op);

  await live.hover();
  await live.getByRole("button", { name: /^Archive workspace/ }).click();
  await expect(live).toHaveCount(0);
  await expect(archived).toBeVisible();
  expect(await page.evaluate((workspace) => window.appSidebarArchivePending(workspace), id)).toBe(true);
  // Nothing says it is still archiving: no spinner, no busy row.
  await expect(archived.locator("[data-zeros-loader], [aria-busy=true]")).toHaveCount(0);
  await expect(archived.locator("[data-sidebar-archived-name]")).toHaveClass(/text-fg3/);

  await archived.getByRole("button", { name: /, archived$/ }).click();
  await expect(archived).toHaveAttribute("data-active", "true");
  expect((await page.evaluate(() => window.appSidebarState())).folder).toBe("/fixture-workspaces/zeros/boston");

  await archived.hover();
  await archived.getByRole("button", { name: /^Unarchive/ }).click();
  await expect(archived).toHaveCount(0);
  await expect(live).toBeVisible();
  await expect(live).not.toHaveAttribute("aria-busy", "true");
  expect(await requests("workspace.restore")).toBe(0);

  await page.evaluate((workspace) => window.appSidebarFinishArchive(workspace), id);
  await expect.poll(() => requests("workspace.restore")).toBe(1);
  await expect(live).toBeVisible();
  await expect(archived).toHaveCount(0);
  await expect(page.getByText(/Couldn't (archive|unarchive)/)).toHaveCount(0);
  check(
    "Archive lists the row under Archived at once and opens it; Unarchive mid-archive restores it live, then the restore follows the archive",
    true,
  );
}
