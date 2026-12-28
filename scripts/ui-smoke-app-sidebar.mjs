import { expect } from "@playwright/test";
import { closeSidebarMenu, openSidebarSubmenu, selectSidebarGrouping, sidebarMenuTrigger } from "./ui-smoke/sidebar-menu.mjs";
import { runSidebarWorkspaceFilters } from "./ui-smoke-sidebar-filters.mjs";
import { runSidebarReorderSmoke } from "./ui-smoke-sidebar-reorder.mjs";
import { runSidebarArchiveFlow } from "./ui-smoke-sidebar-archive.mjs";
import { runSidebarMarkUnread } from "./ui-smoke-sidebar-unread.mjs";
import { appSidebarRegressionChecks } from "./ui-smoke-app-sidebar-regressions.mjs";
import { runWorkspaceHoverCards } from "./ui-smoke-workspace-hover-card.mjs";
import { runWorkspaceShortcutsSmoke } from "./ui-smoke-workspace-shortcuts.mjs";
import { runChatSurfacesSmoke } from "./ui-smoke-chat-surfaces.mjs";
import { runChatWidthSmoke } from "./ui-smoke-chat-width.mjs";
import { runWorkspaceHeaderSmoke } from "./ui-smoke-workspace-header.mjs";

// App sidebar contract: Repository grouping by default with every workspace under
// its repository; Status and None are also available; repository headers keep
// their logo and arrow, and reveal settings, ⋯ (Create workspace / Create
// from… / Configuration / Remove repository) and + on hover; collapse is
// persisted per repository and never hides the selected workspace.
export async function runAppSidebarSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const harness = `${harnessBase}/harness-app-sidebar.html`;
  const state = () => page.evaluate(() => window.appSidebarState());
  const header = (id) => page.locator(`[data-sidebar-repository="${id}"]`);
  const row = (id) => page.locator(`[data-workspace-id="${id}"]`);
  const moveAway = () => page.mouse.move(900, 700);
  const selectFilter = (name) => selectSidebarGrouping(page, name);

  await page.goto(harness, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(harness, { waitUntil: "networkidle" });
  await expect(row("ws-new-york")).toBeVisible();

  const headers = page.locator("[data-sidebar-repository]");
  expect(
    await headers.evaluateAll((nodes) =>
      nodes.map((node) => node.querySelector(".truncate")?.textContent),
    ),
  ).toEqual(["Zeros", "0colors", "0kit", "To-do app"]);
  const order = await page
    .locator("[data-sidebar-repository], [data-workspace-tab]")
    .evaluateAll((nodes) =>
      nodes.map(
        (node) =>
          node.getAttribute("data-sidebar-repository") ??
          node.getAttribute("data-workspace-id"),
      ),
    );
  expect(order).toEqual([
    "project-zeros",
    "ws-boston",
    "ws-atlanta",
    "project-ocolors",
    "ws-seville",
    "project-okit",
    "ws-paris-mumbai-city-docs",
    "project-todo-app",
    "ws-new-york",
  ]);
  expect((await state()).filter).toBe("grouped");
  check(
    "Repository is the default grouping and lists each workspace under its repository",
    true,
  );

  const zeros = header("project-zeros");
  const plus = zeros.getByRole("button", {
    name: "Create workspace in Zeros",
    exact: true,
  });
  const settings = zeros.getByRole("button", {
    name: "Zeros settings",
    exact: true,
  });
  const more = zeros.getByRole("button", {
    name: "More actions for Zeros",
    exact: true,
  });
  await moveAway();
  // Settings, ⋯ and + wait before the arrow, unpainted and inert, so the name
  // never re-truncates when they appear; the logo and the arrow always show.
  const resting = (button) =>
    button.evaluate((node) => ({
      opacity: getComputedStyle(node.parentElement).opacity,
      pointerEvents: getComputedStyle(node).pointerEvents,
    }));
  for (const action of [settings, more, plus])
    await expect
      .poll(() => resting(action))
      .toEqual({ opacity: "0", pointerEvents: "none" });
  const chip = zeros.locator("span.rounded-sm").first();
  const chevron = zeros.locator("svg.lucide-chevron-down");
  await expect(chevron).toBeVisible();
  await expect(chip).toBeVisible();
  const restingFill = await zeros.evaluate((node) => getComputedStyle(node).backgroundColor);
  await zeros.hover();
  await expect(zeros).not.toHaveCSS("background-color", restingFill);
  await expect(settings).toBeVisible();
  await expect(more).toBeVisible();
  await expect(plus).toBeVisible();
  await expect(chevron).toBeVisible();
  expect(await chip.evaluate((node) => getComputedStyle(node).visibility)).toBe("visible");
  const chevronBox = await chevron.boundingBox();
  const plusBox = await plus.boundingBox();
  expect(plusBox.x + plusBox.width).toBeLessThanOrEqual(chevronBox.x + 1);
  await moveAway();
  expect(await chevron.boundingBox()).toEqual(chevronBox);
  check(
    "Hover fills the repository header and reveals settings, ⋯ and + before the arrow; the logo stays",
    true,
  );

  // The arrow is drawn over the full-row toggle; a click on the arrow itself
  // reaches the toggle (the arrow and its wrapper are pointer-transparent).
  const clickCenter = async (locator) => {
    const box = await locator.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  const zerosArrowToggle = zeros.getByRole("button", { name: /^Zeros, \d+$/ });
  await expect(zerosArrowToggle).toHaveAttribute("aria-expanded", "true");
  await clickCenter(zeros.locator("[data-sidebar-header-arrow]"));
  await expect(zerosArrowToggle).toHaveAttribute("aria-expanded", "false");
  await clickCenter(zeros.locator("[data-sidebar-header-arrow]"));
  await expect(zerosArrowToggle).toHaveAttribute("aria-expanded", "true");
  await moveAway();
  check("Clicking a repository header's arrow collapses and expands it", true);

  await zeros.hover();
  await more.click();
  const items = page.getByRole("menuitem");
  expect(await items.allTextContents()).toEqual([
    "Create workspace",
    "Create from…⇧⌘N",
    "Configuration",
    "Remove repository",
  ]);
  // The open menu hides the page from assistive tech, so assert the trigger's
  // painted visibility directly: its actions stay while the menu is open.
  await moveAway();
  await expect(
    zeros.locator('button[aria-label="More actions for Zeros"]'),
  ).toBeVisible();
  await page.getByRole("menuitem", { name: "Configuration" }).click();
  await expect.poll(async () => (await state()).page).toBe("repo");
  expect(await state()).toMatchObject({
    repoId: "project-zeros",
    repoView: "environment",
  });
  await expect(zeros).toHaveAttribute("data-active", "true");
  check(
    "The repository menu offers exactly Create workspace, Create from…, Configuration and Remove repository",
    true,
  );

  const okit = header("project-okit");
  await okit.hover();
  await okit
    .getByRole("button", { name: "Create workspace in 0kit", exact: true })
    .click();
  await expect.poll(async () => (await state()).page).toBe("create");
  expect((await state()).createProjectId).toBe("project-okit");
  await expect(
    page.getByRole("button", { name: "Choose project" }),
  ).toContainText("0kit");
  await expect(
    page.getByRole("dialog", { name: "Create from source" }),
  ).toHaveCount(0);
  await header("project-ocolors").hover();
  await page
    .getByRole("button", { name: "More actions for 0colors", exact: true })
    .click();
  // The source picker must take focus after the old anchored menu retires.
  // A late pointer-out from its former item must not reclaim that focus.
  await page.evaluate(() => {
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      (element) => element.textContent.startsWith("Create from…"),
    );
    const menu = item.closest('[data-radix-menu-content]');
    window.__sidebarSourceMenuRetired = null;
    const leaveAfterFocus = (event) => {
      if (event.target.getAttribute?.("aria-label") !== "Search sources") return;
      document.removeEventListener("focusin", leaveAfterFocus, true);
      window.__sidebarSourceMenuRetired = !menu.isConnected;
      item.dispatchEvent(
        new PointerEvent("pointerout", {
          bubbles: true,
          pointerType: "mouse",
          relatedTarget: event.target,
        }),
      );
    };
    document.addEventListener("focusin", leaveAfterFocus, true);
  });
  await page.getByRole("menuitem", { name: "Create from…" }).click();
  await expect(
    page.getByRole("button", { name: "Choose project" }),
  ).toContainText("0colors");
  const source = page.getByRole("dialog", { name: "Create from source" });
  await expect
    .poll(() => page.evaluate(() => window.__sidebarSourceMenuRetired))
    .toBe(true);
  await expect(source).toBeVisible();
  await expect(
    source.getByRole("searchbox", { name: "Search sources" }),
  ).toBeFocused();
  await source.evaluate((node) =>
    Promise.all(node.getAnimations().map((animation) => animation.finished)),
  );
  await expect(source).toBeVisible();
  await expect(
    source.getByRole("searchbox", { name: "Search sources" }),
  ).toBeFocused();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(source).toHaveCount(0);
  check(
    "+ opens Create for its repository; Create from… also opens that repository's source picker",
    true,
  );

  await zeros.hover();
  await settings.click();
  await expect.poll(async () => (await state()).page).toBe("repo");
  expect((await state()).repoId).toBe("project-zeros");
  await zeros.hover();
  await more.click();
  await page.getByRole("menuitem", { name: "Remove repository" }).click();
  const removal = page.getByRole("dialog", { name: "Remove Zeros?" });
  await expect(removal).toBeVisible();
  await removal.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(removal).toHaveCount(0);
  await expect(zeros).toHaveCount(1);
  check(
    "Settings opens the repository page and Remove repository asks before removing",
    true,
  );

  await row("ws-atlanta")
    .getByRole("button", { name: /^Open workspace atlanta/ })
    .click();
  await expect.poll(async () => (await state()).page).toBe("workspace");
  expect((await state()).folder).toBe("/fixture-workspaces/zeros/atlanta");
  await expect(row("ws-atlanta")).toHaveAttribute("data-active", "true");
  await moveAway();
  const archive = row("ws-seville").getByRole("button", {
    name: "Archive workspace seville",
  });
  const overlayOpacity = () =>
    archive.evaluate((node) => getComputedStyle(node.parentElement).opacity);
  expect(await overlayOpacity()).toBe("0");
  await row("ws-seville").hover();
  expect(await overlayOpacity()).toBe("1");
  check(
    "Rows open their workspace, mark the selection, and reveal Archive only on hover",
    true,
  );

  // Run 7: the clicked row keeps focus; a deep link to another workspace must
  // leave exactly one filled row.
  await moveAway();
  const fill = (id) => row(id).evaluate((node) => getComputedStyle(node).backgroundColor);
  const unselectedFill = await fill("ws-new-york");
  await page.evaluate(() => window.appSidebarOpenWorkspace("ws-seville"));
  await expect(row("ws-seville")).toHaveAttribute("data-active", "true");
  await expect(row("ws-atlanta")).not.toHaveAttribute("data-active", "true");
  expect(await row("ws-atlanta").evaluate((node) => node.contains(document.activeElement))).toBe(true);
  await expect.poll(() => fill("ws-atlanta")).toBe(unselectedFill);
  expect(await fill("ws-seville")).not.toBe(unselectedFill);
  await page.evaluate(() => window.appSidebarOpenWorkspace("ws-atlanta"));
  await expect(row("ws-atlanta")).toHaveAttribute("data-active", "true");
  check("A deep link leaves one filled row while another row keeps pointer focus", true);

  // The logo's menu and its dialog render in portals; their clicks bubble
  // through React to the row and must not open that row's workspace. Under a
  // repository header rows carry a dot, so use the one-list view's logos.
  await moveAway();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await selectFilter("None");
  const logo = page
    .locator('[data-workspace-tab="true"]:not([data-active="true"]) [data-sidebar-row-logo]')
    .first();
  const before = await state();
  const logoRowId = await logo.evaluate((node) => node.closest("[data-workspace-id]").dataset.workspaceId);
  // Record every hover card that opens from here on, however briefly.
  await page.evaluate(() => {
    window.__openedPreviews = [];
    window.__previewRecorder = new MutationObserver(() => {
      for (const node of document.querySelectorAll("[data-workspace-preview]")) {
        const id = node.dataset.workspacePreview;
        if (!window.__openedPreviews.includes(id)) window.__openedPreviews.push(id);
      }
    });
    window.__previewRecorder.observe(document.body, { childList: true, subtree: true });
  });
  await logo.click({ button: "right" });
  // Leave the row, then come back in through the menu: React reports that as
  // entering the row (the menu is its portalled child), as well as the focus.
  const repositorySettings = page.getByRole("menuitem", { name: "Repository Settings", exact: true });
  await moveAway();
  await repositorySettings.hover();
  await repositorySettings.click();
  // Wait for the menu's click to settle; a bubbled row click would open that
  // row's workspace and move the folder after the repository page appears.
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect.poll(async () => (await state()).page).toBe("repo");
  expect((await state()).folder).toBe(before.folder);
  // Pointer entry and focus inside the portalled menu must not schedule the
  // row's hover card. Hovering another row schedules its card later than any
  // timer the menu could have left, so once that card opens the window has
  // passed; the recorder must have seen only that card.
  await moveAway();
  const witnessId = await page
    .locator(`[data-workspace-tab="true"]:not([data-workspace-id="${logoRowId}"])`)
    .first()
    .evaluate((node) => node.dataset.workspaceId);
  await row(witnessId).hover();
  await expect(page.locator(`[data-workspace-preview="${witnessId}"]`)).toBeVisible();
  expect(await page.evaluate(() => {
    window.__previewRecorder.disconnect();
    return window.__openedPreviews;
  })).toEqual([witnessId]);
  await moveAway();
  await expect(page.locator("[data-workspace-preview]")).toHaveCount(0);
  await row("ws-atlanta")
    .getByRole("button", { name: /^Open workspace atlanta/ })
    .click();
  await expect.poll(async () => (await state()).page).toBe("workspace");
  await selectFilter("Repository");
  check("Repository Settings from a row's logo opens the repository page, not the workspace, and leaves its hover card closed", true);

  const zerosToggle = zeros.getByRole("button", { name: /^Zeros, \d+$/ });
  await zerosToggle.click();
  await expect(zerosToggle).toHaveAttribute("aria-expanded", "false");
  await expect(row("ws-boston")).toHaveCount(0);
  await expect(row("ws-atlanta")).toBeVisible();
  const okitToggle = okit.getByRole("button", { name: /^0kit, \d+$/ });
  await okitToggle.click();
  await expect(row("ws-paris-mumbai-city-docs")).toHaveCount(0);
  await moveAway();
  await expect
    .poll(() => resting(settings))
    .toEqual({ opacity: "0", pointerEvents: "none" });
  await page.reload({ waitUntil: "networkidle" });
  await expect(row("ws-atlanta")).toBeVisible();
  await expect(row("ws-boston")).toHaveCount(0);
  await expect(row("ws-paris-mumbai-city-docs")).toHaveCount(0);
  await expect(zerosToggle).toHaveAttribute("aria-expanded", "false");
  await okitToggle.click();
  await expect(row("ws-paris-mumbai-city-docs")).toBeVisible();
  check(
    "Collapse persists per repository across reload and keeps the selected workspace visible",
    true,
  );

  await openSidebarSubmenu(page, "Group");
  await openSidebarSubmenu(page, "Group by");
  expect(await page.getByRole("menuitemradio").allTextContents()).toEqual(
    expect.arrayContaining(["Repository", "Status", "None"]),
  );
  await page.getByRole("menuitemradio", { name: "None", exact: true }).click();
  // Choosing keeps the menu open so several views can be tried in a row.
  await expect(page.getByRole("menu", { name: "Group by" })).toBeVisible();
  await expect(headers).toHaveCount(0);
  await closeSidebarMenu(page);
  expect(
    await page
      .locator("[data-workspace-tab]")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-workspace-id")),
      ),
  ).toEqual([
    "ws-paris-mumbai-city-docs",
    "ws-boston",
    "ws-atlanta",
    "ws-seville",
    "ws-new-york",
  ]);
  expect((await state()).filter).toBe("ungrouped");
  await page.reload({ waitUntil: "networkidle" });
  await expect(row("ws-boston")).toBeVisible();
  await expect(headers).toHaveCount(0);
  await selectFilter("Repository");
  await expect(headers).toHaveCount(4);
  check(
    "Repository, Status and None are the groupings; None is one newest-first list",
    true,
  );

  for (const [legacy, folded] of [
    ["active", "ungrouped"],
    ["repo:project-okit", "grouped"],
  ]) {
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`${harness}?filter=${encodeURIComponent(legacy)}`, {
      waitUntil: "networkidle",
    });
    await expect.poll(async () => (await state()).filter).toBe(folded);
    await expect(headers).toHaveCount(folded === "grouped" ? 4 : 0);
  }
  check(
    "Persisted Active and repository-only filters fold into Ungrouped and Grouped",
    true,
  );

  for (const [name, pageId] of [
    ["Home", "dashboard"],
    ["Customize", "customize"],
  ]) {
    const entry = page.getByRole("button", { name, exact: true }).first();
    await entry.click();
    await expect.poll(async () => (await state()).page).toBe(pageId);
    await expect(entry).toHaveAttribute("aria-current", "page");
  }
  // Create is an action: opening Create (from the row or a repository's +)
  // never paints it — or the repository header — as selected.
  const createEntry = page.getByRole("button", {
    name: "Create workspace",
    exact: true,
  });
  const background = (locator) =>
    locator.evaluate((node) => getComputedStyle(node).backgroundColor);
  await createEntry.click();
  await expect.poll(async () => (await state()).page).toBe("create");
  await moveAway();
  await expect(createEntry).not.toHaveAttribute("aria-current", "page");
  await expect(createEntry).not.toHaveAttribute("data-state", "active");
  // The row's hover fill fades out over 150ms; poll for the settled colour.
  await expect.poll(() => background(createEntry)).toBe("rgba(0, 0, 0, 0)");
  await header("project-ocolors").hover();
  await page
    .getByRole("button", { name: "Create workspace in 0colors", exact: true })
    .click();
  await expect
    .poll(async () => (await state()).createProjectId)
    .toBe("project-ocolors");
  await moveAway();
  await expect
    .poll(() => background(header("project-ocolors")))
    .toBe("rgba(0, 0, 0, 0)");
  await expect.poll(() => background(createEntry)).toBe("rgba(0, 0, 0, 0)");
  check(
    "Home and Customize are destinations; Create and a repository's + never read as selected",
    true,
  );

  // Geometry: repository headers are 28px and workspace rows 48px; destinations stay 30px. All
  // consecutive repository/workspace rows sit exactly 2px apart.
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(harness, { waitUntil: "networkidle" });
  await expect(row("ws-new-york")).toBeVisible();
  const heights = (selector) =>
    page.evaluate(
      (query) =>
        [...document.querySelectorAll(query)].map(
          (node) => node.getBoundingClientRect().height,
        ),
      selector,
    );
  expect(new Set(await heights("[data-sidebar-repository]"))).toEqual(
    new Set([28]),
  );
  expect(new Set(await heights("[data-workspace-tab]"))).toEqual(
    new Set([48]),
  );
  const gaps = await page.evaluate(() => {
    const rows = [
      ...document.querySelectorAll(
        "[data-sidebar-repository], [data-workspace-tab]",
      ),
    ].map((node) => node.getBoundingClientRect());
    return rows.slice(1).map((rect, index) => rect.top - rows[index].bottom);
  });
  expect(new Set(gaps)).toEqual(new Set([2]));
  // The icon rail (Shell-Icon-Rail): 48px wide, 32px items 4px apart,
  // centred under the first traffic light at x 24.
  const rail = await page.evaluate(() => {
    const nav = document.querySelector("[data-app-rail]").getBoundingClientRect();
    const items = ["Home", "Customize", "Create workspace", "Workspaces", "Search"].map((name) =>
      document.querySelector(`[data-app-rail] [aria-label="${name}"]`).getBoundingClientRect(),
    );
    return {
      width: nav.width,
      sizes: items.map((rect) => `${rect.width}x${rect.height}`),
      centres: items.map((rect) => rect.left + rect.width / 2 - nav.left),
      gaps: items.slice(1).map((rect, index) => rect.top - items[index].bottom),
    };
  });
  expect(rail.width).toBe(48);
  expect(new Set(rail.sizes)).toEqual(new Set(["32x32"]));
  expect(new Set(rail.centres)).toEqual(new Set([24]));
  expect(rail.gaps).toEqual([4, 4, 4, 4]);
  check(
    "Repository headers are 28px, workspace rows 48px, 2px apart; rail items are 32px, 4px apart, centred in the 48px rail",
    true,
  );

  const section = page.locator('[data-app-sidebar] [data-sidebar-section="mine"]');
  const filterButton = page.getByRole("button", {
    name: "Filter workspaces",
    exact: true,
  });
  await moveAway();
  const restingSection = await section.evaluate((node) => getComputedStyle(node).backgroundColor);
  // The filter icon stays inside the header row, before the arrow, with no
  // indicator; hovering fills the whole row like every other header.
  expect(await filterButton.evaluate((node) => getComputedStyle(node).opacity)).toBe("1");
  await expect(filterButton.locator("[data-filter-indicator]")).toHaveCount(0);
  const [filterBox, arrowBox] = await Promise.all([
    filterButton.boundingBox(),
    section.locator("[data-sidebar-header-arrow]").boundingBox(),
  ]);
  expect(filterBox.x + filterBox.width).toBeLessThanOrEqual(arrowBox.x + 1);
  await section.hover();
  await expect(section).not.toHaveCSS("background-color", restingSection);
  check("My workspaces fills on hover and keeps its filter icon, without a dot, before the arrow", true);
  const sectionToggle = section.locator(":scope > button").first();
  await expect(sectionToggle).toHaveAttribute("aria-expanded", "true");
  await clickCenter(section.locator("[data-sidebar-header-arrow]"));
  await expect(sectionToggle).toHaveAttribute("aria-expanded", "false");
  await clickCenter(section.locator("[data-sidebar-header-arrow]"));
  await expect(sectionToggle).toHaveAttribute("aria-expanded", "true");
  await moveAway();
  check("Clicking a section header's arrow collapses and expands it", true);

  // Compact puts PR controls at the row's end. Hover's Archive must sit past
  // them: a running row under its repository header carries its loader in the
  // lead, so nothing else stands between its PR control and the edge.
  await page.evaluate(() => window.appSidebarUpdateWorkspace("ws-boston", {
    prNumber: 42, prState: "ready", prUrl: "https://github.com/example/zeros/pull/42",
  }));
  await moveAway();
  await sidebarMenuTrigger(page).click();
  const compactSwitch = page.getByRole("menuitemcheckbox", { name: /^Compact view/ });
  await compactSwitch.click();
  await expect(compactSwitch).toHaveAttribute("aria-checked", "true");
  await closeSidebarMenu(page);
  const bostonRow = row("ws-boston");
  const prControl = bostonRow.locator("[data-pr-mark]").first();
  await expect(prControl).toBeVisible();
  await bostonRow.hover();
  const archiveControl = bostonRow.getByRole("button", { name: /^Archive workspace/ });
  await expect(archiveControl).toBeVisible();
  const [prBox, archiveBox] = await Promise.all([prControl.boundingBox(), archiveControl.boundingBox()]);
  expect(prBox.x + prBox.width).toBeLessThanOrEqual(archiveBox.x);
  expect(await prControl.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return node === top || node.contains(top);
  })).toBe(true);
  await moveAway();
  await sidebarMenuTrigger(page).click();
  await compactSwitch.click();
  await expect(compactSwitch).toHaveAttribute("aria-checked", "false");
  await closeSidebarMenu(page);
  check("In Compact, hover's Archive sits past the PR control, which keeps its own clicks", true);

  // Home has no sidebar (Shell-Icon-Rail, 16 Dec): the island starts at the
  // rail's edge, and the dimmed toggle and ⌘B do nothing there.
  const sidebar = page.locator("[data-app-sidebar]");
  const hide = page.getByRole("button", { name: "Hide sidebar", exact: true });
  const show = page.getByRole("button", { name: "Show sidebar", exact: true });
  const titleBar = page.locator("[data-title-bar]");
  const island = page.locator("[data-island-panel]");
  const railWorkspaces = page.locator("[data-app-rail]").getByRole("button", { name: "Workspaces", exact: true });
  await page.getByRole("button", { name: "Home", exact: true }).click();
  expect((await titleBar.boundingBox()).height).toBe(38);
  await expect(sidebar).toBeHidden();
  await expect.poll(async () => (await island.boundingBox()).x).toBe(48);
  await expect(show).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Meta+b");
  await expect(sidebar).toBeHidden();
  const homeIsland = await island.boundingBox();
  const dashboardTitle = await page
    .locator('[data-harness-page="dashboard"]')
    .getByRole("heading", { name: "Dashboard", exact: true })
    .boundingBox();
  expect(dashboardTitle.y).toBeGreaterThanOrEqual(homeIsland.y);
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/home.png` });
  check("Home has no sidebar: the island starts at the rail and the toggle is dimmed", true);

  // Collapse: on a page with the sidebar, the panel-left toggle, ⌘B and the
  // rail's Workspaces slide it away and back; the toggle stays put in the
  // 38px title bar and the island then starts at the rail's edge.
  await createEntry.click();
  await expect.poll(async () => (await state()).page).toBe("create");
  await expect(sidebar).toBeVisible();
  const openBox = await hide.boundingBox();
  const openIsland = await island.boundingBox();
  expect(openIsland.y).toBe(38);
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/open.png` });
  await hide.click();
  await expect(sidebar).toBeHidden();
  await expect(show).toBeVisible();
  expect(await show.boundingBox()).toEqual(openBox);
  await expect.poll(async () => (await island.boundingBox()).x).toBe(48);
  const islandBox = await island.boundingBox();
  const viewport = page.viewportSize();
  expect(islandBox.x + islandBox.width).toBe(viewport.width - 6);
  expect(islandBox.y + islandBox.height).toBe(viewport.height - 6);
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/collapsed.png` });
  await page.reload({ waitUntil: "networkidle" });
  await expect(show).toBeVisible();
  await expect(sidebar).toBeHidden();
  await show.click();
  await expect(sidebar).toBeVisible();
  await expect(hide).toBeVisible();
  await page.keyboard.press("Meta+b");
  await expect(sidebar).toBeHidden();
  await page.keyboard.press("Meta+b");
  await expect(sidebar).toBeVisible();
  await railWorkspaces.click();
  await expect(sidebar).toBeHidden();
  await railWorkspaces.click();
  await expect(sidebar).toBeVisible();
  check(
    "The panel-left toggle, ⌘B and the rail's Workspaces slide the sidebar away and back in place, persisted across reload",
    true,
  );

  // On Settings the column holds the Settings nav, so Workspaces returns to
  // the last workspace page instead of toggling (Shell-Icon-Rail decision 2).
  await page.goto(`${harness}?settings`, { waitUntil: "networkidle" });
  await createEntry.click();
  await expect.poll(async () => (await state()).page).toBe("create");
  await page.locator("[data-app-rail]").getByRole("button", { name: "Settings", exact: true }).click();
  await expect.poll(async () => (await state()).page).toBe("settings");
  await expect(sidebar).toBeHidden();
  // Its nav collapses and returns like the workspaces sidebar.
  const settingsNav = page.locator("[data-settings-nav]");
  await expect(settingsNav).toBeVisible();
  await page.keyboard.press("Meta+b");
  await expect(settingsNav).toBeHidden();
  await expect.poll(async () => (await island.boundingBox()).x).toBe(48);
  await page.keyboard.press("Meta+b");
  await expect(settingsNav).toBeVisible();
  await railWorkspaces.click();
  await expect.poll(async () => (await state()).page).toBe("create");
  await expect(sidebar).toBeVisible();
  check("Settings' nav collapses with ⌘B like the workspaces sidebar, and the rail's Workspaces returns to the last workspace page", true);

  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${harness}?conversation`, { waitUntil: "networkidle" });
  await row("ws-atlanta")
    .getByRole("button", { name: /^Open workspace atlanta/ })
    .click();
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/workspace.png` });
  await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await expect.poll(async () => (await island.boundingBox()).x).toBe(48);
  const firstTab = await page.locator("[data-pane-root]").first().boundingBox();
  const workspaceHeader = page.getByLabel("Workspace header", { exact: true });
  await expect(workspaceHeader).toHaveCount(1);
  await expect(page.locator("[data-window-controls-reserve]")).toHaveCount(0);
  const [headerBox, identityBox] = await Promise.all([
    workspaceHeader.boundingBox(),
    workspaceHeader.locator("[data-workspace-identity]").boundingBox(),
  ]);
  expect(headerBox.y).toBeGreaterThanOrEqual(38);
  expect(identityBox.x).toBeLessThan(48 + 40);
  expect(firstTab.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
  const composer = page.locator(".zeros-agent-surface .composer-pm").first();
  const measure = await page.evaluate(() => {
    const band = document.querySelector(".zeros-agent-messages");
    const style = band ? getComputedStyle(band) : null;
    return style
      ? {
          width: band.getBoundingClientRect().width,
          content:
            band.getBoundingClientRect().width -
            parseFloat(style.paddingLeft) -
            parseFloat(style.paddingRight),
        }
      : null;
  });
  expect(measure?.content).toBeLessThanOrEqual(800);
  expect(measure?.content).toBeGreaterThan(700);
  await expect(composer).toBeVisible();
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/workspace-collapsed.png` });
  await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  check(
    "The workspace header starts at the island's edge below the title bar; the chat column caps at 800px",
    true,
  );

  for (const regression of appSidebarRegressionChecks) {
    await regression({ page, check, harnessBase });
  }

  await runSidebarWorkspaceFilters({ page, check, harnessBase });
  await runSidebarReorderSmoke({ page, check, harnessBase });
  await runSidebarArchiveFlow({ page, check, harnessBase });
  await runSidebarMarkUnread({ page, check, harnessBase });
  await runWorkspaceHoverCards({ page, check, harnessBase });
  await runWorkspaceShortcutsSmoke({ page, check, harnessBase });
  await runChatSurfacesSmoke({ page, check, harnessBase });
  await runChatWidthSmoke({ page, check, harnessBase });
  await runWorkspaceHeaderSmoke({ page, check, harnessBase });

  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(harness + "?removal=empty", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Remove repository" }).click();
  const empty = page.getByRole("dialog", { name: "Remove zeros-old?" });
  await expect(empty.getByRole("button", { name: "Remove", exact: true })).toBeEnabled();
  await expect(empty).toContainText("The folder /Users/sam/Code/zeros-old will not be modified.");
  await expect(empty).not.toContainText("permanently deleted");
  await empty.getByRole("button", { name: "Cancel" }).click();
  await page.goto(harness + "?removal=long", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Remove repository" }).click();
  const warning = page.locator('[data-slot="message-row"]');
  await expect(warning).toContainText("has 2 uncommitted files");
  expect(await warning.locator("strong").evaluate(name => name.scrollWidth > name.clientWidth && name.parentElement.scrollWidth <= name.parentElement.clientWidth)).toBe(true);
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.goto(harness + "?removal=dirty", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Remove repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Remove zeros-old?" });
  await expect(dialog).toContainText("2 workspaces will be permanently deleted.");
  await expect(dialog.locator('[data-slot="message-row"]')).toHaveText(["boston has 2 uncommitted files"]);
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.appSidebarRequests.filter(r => r.op === "workspace.deleteFromRepository")
    .map(r => r.params.workspaceId).sort())).toEqual(["ws-atlanta", "ws-boston"]);
  const chats = (await state()).chats.map(chat => chat.id);
  expect(chats).toContain("chat-ws-seville");
  expect(chats).not.toContain("chat-ws-boston");
  check("Removing one checkout keeps the other checkout's workspaces and chats", true);

  expect(errors).toEqual([]);
  check("app sidebar interactions have no browser exceptions", true);
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
}
