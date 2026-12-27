import { expect } from "@playwright/test";
import { selectSidebarGrouping } from "./ui-smoke/sidebar-menu.mjs";

// Archive moves a row into Archived at the click, with no busy state; the
// archived row opens its history, and Unarchive while the archive still runs
// puts the row back at once. The engine refuses a restore during an archive,
// so the restore waits for the archive to land.
export async function runSidebarArchiveFlow({ page, check, harnessBase }) {
  const harness = `${harnessBase}/harness-app-sidebar.html?archive-flow&conversation`;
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
  // Every manual archive says so, with Undo.
  const archivedToast = page.locator("[data-sonner-toast]").filter({ hasText: /^Archived "/ });
  await expect(archivedToast).toBeVisible();
  await expect(archivedToast.getByRole("button", { name: "Undo" })).toBeVisible();
  expect(await page.evaluate((workspace) => window.appSidebarArchivePending(workspace), id)).toBe(true);
  // Nothing says it is still archiving: no spinner, no busy row.
  await expect(archived.locator("[data-zeros-loader], [aria-busy=true]")).toHaveCount(0);
  await expect(archived.locator("[data-sidebar-archived-name]")).toHaveClass(/text-fg3/);

  await archived.getByRole("button", { name: /, archived$/ }).click();
  await expect(archived).toHaveAttribute("data-active", "true");
  expect((await page.evaluate(() => window.appSidebarState())).folder).toBe("/fixture-workspaces/zeros/boston");
  const history = page.getByRole("region", { name: "Workspace history", exact: true });
  await expect(history.getByText("This workspace is archived.", { exact: true })).toBeVisible();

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

  // History opened while the archive runs stays open once it finishes.
  const other = "ws-atlanta";
  const otherLive = page.locator(`[data-workspace-tab][data-workspace-id="${other}"]`);
  const otherArchived = page.locator(`[data-sidebar-archived="${other}"]`);
  await otherLive.hover();
  await otherLive.getByRole("button", { name: /^Archive workspace/ }).click();
  await otherArchived.getByRole("button", { name: /, archived$/ }).click();
  await expect(otherArchived).toHaveAttribute("data-active", "true");
  await expect(history.getByText("This workspace is archived.", { exact: true })).toBeVisible();
  await page.evaluate((workspace) => window.appSidebarFinishArchive(workspace), other);
  // Wait for the confirmed commit itself, not only the engine's reply.
  await expect.poll(() => page.evaluate(async (workspace) => {
    const { usePendingWorkspacesStore } = await import("/apps/desktop/src/renderer/state/pending-workspaces.ts");
    return workspace in usePendingWorkspacesStore.getState().archivingIds;
  }, other)).toBe(false);
  await expect(otherArchived).toHaveAttribute("data-active", "true");
  expect((await page.evaluate(() => window.appSidebarState())).folder).toBe("/fixture-workspaces/zeros/atlanta");
  await expect(history.getByText("This workspace is archived.", { exact: true })).toBeVisible();
  check("History opened while its archive runs stays open when the archive finishes", true);

  // The engine asks before it archives: the workspace is back in its own tab,
  // and the question takes the Archived toast's place.
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(harness, { waitUntil: "networkidle" });
  const tabs = page.locator("[data-shell-tab-id]");
  const strip = () => tabs.evaluateAll((nodes) => nodes.map((node) => `${node.textContent}${node.getAttribute("aria-selected") === "true" ? "*" : ""}`));
  const toasts = page.locator("[data-sonner-toast]");
  const finish = (refusal) => page.evaluate(([workspace, context]) => window.appSidebarFinishArchive(workspace, context), [id, refusal]);
  const archive = async () => {
    await live.hover();
    await live.getByRole("button", { name: /^Archive workspace/ }).click();
    await expect(live).toHaveCount(0);
    await expect.poll(() => page.evaluate((workspace) => window.appSidebarArchivePending(workspace), id)).toBe(true);
  };
  await live.click();
  await page.getByRole("button", { name: "New tab" }).click();
  await otherLive.click();
  await tabs.first().click();
  await expect(tabs).toHaveCount(2);
  const before = await strip();
  expect(before[0]).toMatch(/\*$/);

  await archive();
  await expect(tabs).toHaveCount(1);
  await finish({ unsavedSubmodules: ["lib"] });
  const question = toasts.filter({ hasText: "Archive workspace with unsaved work in lib?" });
  await expect(question).toBeVisible();
  await expect(toasts).toHaveCount(1);
  await expect.poll(strip).toEqual(before);
  // Outlives the Archived toast it replaced, until it is answered.
  await page.waitForFunction((since) => performance.now() - since > 4_500, await page.evaluate(() => performance.now()));
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Dismiss" }).click();
  await expect(toasts).toHaveCount(0);
  await expect.poll(strip).toEqual(before);

  await archive();
  await finish({ unsavedSubmodules: ["lib"] });
  await question.getByRole("button", { name: "Archive anyway" }).click();
  await expect(live).toHaveCount(0);
  await expect(toasts).toHaveCount(1);
  await expect(archivedToast).toBeVisible();
  // Undo puts back the tab itself, not the workspace over its neighbour's.
  await archivedToast.getByRole("button", { name: "Undo" }).click();
  await expect.poll(strip).toEqual(before);
  await expect(toasts).toHaveCount(0);

  // Archived again while the undone archive still runs. Somebody at work in
  // the neighbour keeps it: the workspace waits in its tab.
  await archive();
  await expect.poll(strip).toEqual(["atlanta*"]);
  await tabs.first().click();
  await finish({ unsavedSubmodules: ["lib"] });
  await expect(question).toBeVisible();
  await expect.poll(strip).toEqual(["boston", "atlanta*"]);
  check("An archive that asks first keeps the workspace in its own tab, in front; its question replaces the Archived toast", true);

  await runArchiveKey({ page, check, harnessBase });
}

// ⇧⌘A archives the open workspace from the message box too. A held key takes
// one, and an open menu keeps the key to itself.
async function runArchiveKey({ page, check, harnessBase }) {
  const harness = `${harnessBase}/harness-app-sidebar.html?archive-flow&conversation`;
  await page.goto(harness, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(harness, { waitUntil: "networkidle" });
  const row = (id) => page.locator(`[data-workspace-tab][data-workspace-id="${id}"]`);
  const folder = () => page.evaluate(() => window.appSidebarState().folder);
  const asked = () => page.evaluate(() => window.appSidebarRequests.filter(({ op }) => op === "workspace.archive").length);
  const toasts = page.locator("[data-sonner-toast]");
  const composer = page.locator(".composer-pm:visible");
  await row("ws-atlanta").click();
  await page.getByRole("button", { name: "New tab" }).click();
  await row("ws-boston").click();
  await expect.poll(folder).toBe("/fixture-workspaces/zeros/boston");

  await row("ws-atlanta").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();
  await page.keyboard.press("Meta+Shift+KeyA");
  expect(await asked()).toBe(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await composer.click();
  await page.keyboard.type("half a thought");
  await page.keyboard.down("Meta");
  await page.keyboard.down("Shift");
  // Pressed again without a release, a key repeats.
  for (let press = 0; press < 30; press++) {
    await page.keyboard.down("KeyA");
    await page.waitForTimeout(30);
  }
  for (const key of ["KeyA", "Shift", "Meta"]) await page.keyboard.up(key);
  await expect(row("ws-boston")).toHaveCount(0);
  await expect(row("ws-atlanta")).toBeVisible();
  await expect.poll(folder).toBe("/fixture-workspaces/zeros/atlanta");
  expect(await asked()).toBe(1);
  await expect(toasts).toHaveCount(1);
  await expect(toasts).toContainText(/Archived "/);
  check("Shift+Command+A archives the open workspace from the message box, held it takes only one, and an open menu keeps the key", true);

  await page.evaluate(() => window.appSidebarFinishArchive("ws-boston"));
  await toasts.getByRole("button", { name: "Undo" }).click();
  await expect(row("ws-boston")).toBeVisible();
  await expect.poll(folder).toBe("/fixture-workspaces/zeros/boston");
  await expect(composer).toHaveText("half a thought");
  await page.evaluate(() => window.appSidebarNavigate("dashboard"));
  await page.keyboard.press("Meta+Shift+KeyA");
  expect(await asked()).toBe(1);
  check("Undo brings the workspace back in front, with the text in its message box; on Home the key does nothing", true);
}
