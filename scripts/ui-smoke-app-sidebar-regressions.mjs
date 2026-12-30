import { expect } from "@playwright/test";
import { selectSidebarGrouping } from "./ui-smoke/sidebar-menu.mjs";

async function resetHarness(page, harnessBase, query = "") {
  await page.goto(`${harnessBase}/harness-app-sidebar.html`, {
    waitUntil: "networkidle",
  });
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${harnessBase}/harness-app-sidebar.html${query}`, {
    waitUntil: "networkidle",
  });
  await expect(page.locator('[data-workspace-id="ws-atlanta"]')).toBeVisible();
}

export async function checkSidebarNarrowHeader({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase, "?internal");
  // Below the floor: the sidebar stops where its title band still fits.
  await page.evaluate(() => window.appSidebarSetWidth(200));
  const resources = page.getByRole("button", {
    name: "App resources",
    exact: true,
  });
  await expect(resources).toBeVisible();
  await expect(resources).toHaveText("1.20 GB");
  await expect(
    page.getByRole("button", { name: /Archived workspaces/ }),
  ).toHaveCount(0);
  const sidebarBox = await page.locator("[data-app-sidebar]").boundingBox();
  expect(sidebarBox.width).toBe(280);
  let previousEnd = sidebarBox.x;
  for (const name of [
    "Hide sidebar",
    "App resources",
    "Go back",
    "Go forward",
  ]) {
    const box = await page
      .getByRole("button", { name, exact: true })
      .boundingBox();
    // Title bar controls are the Shell frame's 24px (.sh-ib).
    expect(box.height).toBe(24);
    if (name !== "App resources") expect(box.width).toBe(24);
    expect(box.x).toBeGreaterThanOrEqual(previousEnd);
    previousEnd = box.x + box.width;
  }
  expect(previousEnd).toBeLessThanOrEqual(sidebarBox.x + sidebarBox.width);
  await resources.click();
  const details = page.getByRole("dialog", { name: "App resources" });
  await expect(details).toBeVisible();
  await expect(details).toContainText("1.20 GB");
  await expect(details).toContainText("CPU");
  await page.keyboard.press("Escape");
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    const organization = await page.getByRole("button", { name: "Switch organization", exact: true }).boundingBox();
    const home = await page.getByRole("button", { name: "Home", exact: true }).boundingBox();
    // Shell-Icon-Rail: 12px between the organization tile and Home.
    expect(home.y - (organization.y + organization.height)).toBe(12);
  }
  await page.evaluate(() => window.appSidebarSetMemory(3 * 1024 ** 3));
  await expect(resources).toHaveText("3.00 GB", { timeout: 7_000 });
  await resetHarness(page, harnessBase);
  await page.evaluate(() => {
    localStorage.setItem("zeros.internalFeatures", JSON.stringify({ resourceSummary: false }));
  });
  await page.reload({ waitUntil: "networkidle" });
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("zeros.internalFeatures")))).toEqual({ resourceSummary: false });
  await expect(resources).toHaveText("1.20 GB");
  await expect(resources).toBeEnabled();
  check("Native memory fits beside navigation for ordinary users with a legacy switch off", true);
}

export async function checkSidebarDelayedInternalEligibility({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase, "?delayed-internal-eligibility");
  // Create shows the sidebar; Home and Customize have none (Shell-Icon-Rail).
  await page.evaluate(() => window.appSidebarNavigate("create"));
  const sidebar = page.locator("[data-app-sidebar]");
  const resources = page.getByRole("button", { name: "App resources", exact: true });
  await expect(page.locator('main[data-harness-page="create"]')).toBeVisible();
  await expect(sidebar).toBeVisible();
  await expect(resources).toBeEnabled();
  await expect.poll(() =>
    page.evaluate(() => window.appSidebarInternalEligibilityPending()),
  ).toBe(true);

  const measure = () => page.evaluate(() => {
    const rect = (selector) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`Missing geometry target: ${selector}`);
      const bounds = element.getBoundingClientRect();
      return { x: Math.round(bounds.x), width: Math.round(bounds.width) };
    };
    return {
      sidebar: rect("[data-app-sidebar]"),
      body: rect('main[data-harness-page="create"]'),
      savedWidth: localStorage.getItem("zeros:home-sidebar-width:v1"),
    };
  });
  const before = await measure();
  expect(before.sidebar.width).toBe(280);
  expect(before.savedWidth).toBeNull();

  await page.evaluate(() => window.appSidebarResolveSyntheticInternalEligibility());
  await expect.poll(async () => (await sidebar.boundingBox())?.width).toBe(280);
  await expect(resources).toBeVisible();
  const after = await measure();
  const points = ({ sidebar: column, body }) => ({
    sidebarX: column.x,
    sidebarWidth: column.width,
    bodyX: body.x,
  });
  const beforePoints = points(before);
  const afterPoints = points(after);
  const stable = JSON.stringify(beforePoints) === JSON.stringify(afterPoints);
  check(
    "A delayed account read keeps native sidebar geometry stable",
    stable,
    JSON.stringify({ before, after }),
 );
  expect(afterPoints).toEqual(beforePoints);
}

// This check is about sidebar geometry, not Customize content: the legacy
// page (organization "MCP servers", Local "Customize") and the flagged
// redesign ("Customize" for every owner) each render one page-level heading.
function surfaceHeading(main, surface) {
  if (surface === "customize") return main.getByRole("heading", { level: 1 });
  return main.getByRole("heading", { name: surface === "create" ? "Create a workspace" : "Dashboard", exact: true });
}

export async function checkSidebarCachedInternalEligibility({ page, check, harnessBase }) {
  const surfaces = [
    ["Home", ""],
    ["Customize", "customize"],
    ["Create", "create"],
  ];
  const variants = [
    ["Local", ""],
    ["organization", "&organizations"],
    ["Personal cloud", "&personalCloud=pro"],
  ];
  const resources = page.getByRole("button", { name: "App resources", exact: true });
  for (const [owner, query] of variants) {
    await resetHarness(page, harnessBase, "?cached-internal-eligibility" + query);
    const before = {};
    for (const [, surface] of surfaces) {
      await page.evaluate((value) => window.appSidebarNavigate(value), surface || "dashboard");
      const main = page.locator('main[data-harness-page="' + (surface || "dashboard") + '"]');
      await expect(main).toBeVisible();
      await expect(surfaceHeading(main, surface)).toBeVisible();
      before[surface || "dashboard"] = await page.evaluate(() => {
        const sidebar = document.querySelector("[data-app-sidebar]");
        const main = document.querySelector("main[data-harness-page]");
        if (!sidebar || !main) throw new Error("Missing cached eligibility geometry target");
        const sidebarBounds = sidebar.getBoundingClientRect();
        const mainBounds = main.getBoundingClientRect();
        return {
          sidebarX: Math.round(sidebarBounds.x),
          sidebarWidth: Math.round(sidebarBounds.width),
          mainX: Math.round(mainBounds.x),
        };
      });
    }
    expect(before.dashboard.sidebarWidth).toBe(280);
    await expect(resources).toBeVisible();
    await expect(resources).toBeEnabled();
    await expect(resources).toHaveText("1.20 GB");
    await page.evaluate(() => window.appSidebarResolveSyntheticInternalEligibility());
    await expect(resources).toBeEnabled();
    for (const [, surface] of surfaces) {
      await page.evaluate((value) => window.appSidebarNavigate(value), surface || "dashboard");
      await expect(
        surfaceHeading(page.locator('main[data-harness-page="' + (surface || "dashboard") + '"]'), surface),
      ).toBeVisible();
      // Home and Customize hide the sidebar, so read its column's box directly.
      await expect.poll(() => page.evaluate(() => document.querySelector("[data-app-sidebar]").getBoundingClientRect().width)).toBe(280);
      const after = await page.evaluate(() => {
        const sidebar = document.querySelector("[data-app-sidebar]");
        const main = document.querySelector("main[data-harness-page]");
        const sidebarBounds = sidebar.getBoundingClientRect();
        const mainBounds = main.getBoundingClientRect();
        return {
          sidebarX: Math.round(sidebarBounds.x),
          sidebarWidth: Math.round(sidebarBounds.width),
          mainX: Math.round(mainBounds.x),
        };
      });
      expect(after).toEqual(before[surface || "dashboard"]);
    }
    check("Cached developer sidebar eligibility keeps " + owner + " Home, Customize and Create geometry stable", true);
  }
  await resetHarness(page, harnessBase, "?cached-internal-eligibility&cached-internal-revoked");
  await expect(page.getByRole("button", { name: "App resources", exact: true })).toBeVisible();
  expect((await page.locator("[data-app-sidebar]").boundingBox()).width).toBe(280);
  await page.evaluate(() => window.appSidebarResolveSyntheticInternalEligibility());
  await expect(page.getByRole("button", { name: "App resources", exact: true })).toBeEnabled();
  expect((await page.locator("[data-app-sidebar]").boundingBox()).width).toBe(280);

  await resetHarness(page, harnessBase, "?cached-internal-eligibility");
  await expect(page.getByRole("button", { name: "App resources", exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const { installAccountPresentationIdentity } =
      await import("/apps/desktop/src/renderer/state/account-presentation.ts");
    installAccountPresentationIdentity(null);
  });
  await expect(page.getByRole("button", { name: "App resources", exact: true })).toBeEnabled();
  expect((await page.locator("[data-app-sidebar]").boundingBox()).width).toBe(280);
  check("The native resource summary stays available on live revocation and sign-out", true);
}

export async function checkSidebarHistory({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase, "?settings");
  const back = page.getByRole("button", { name: "Go back", exact: true });
  const forward = page.getByRole("button", { name: "Go forward", exact: true });
  const shown = async () => {
    const state = await page.evaluate(() => window.appSidebarState());
    if (state.page === "workspace") return `workspace:${state.folder}`;
    if (state.page === "repo") return `repo:${state.repoId}`;
    if (state.page === "create") return `create:${state.createProjectId}`;
    return state.page;
  };
  const expectAvailable = async (button, available) => {
    if (available) await expect(button).not.toHaveAttribute("aria-disabled");
    else await expect(button).toHaveAttribute("aria-disabled", "true");
  };
  const step = async (button, destination) => {
    await button.click();
    await expect.poll(shown).toBe(destination);
  };
  const atlanta = "workspace:/fixture-workspaces/zeros/atlanta";

  // A first load with no workspace selected has nothing to return to.
  await expectAvailable(back, false);
  await expectAvailable(forward, false);
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await page.getByRole("button", { name: "Customize", exact: true }).click();
  await expectAvailable(back, true);
  await expectAvailable(forward, false);
  // Customize has no sidebar: the list peeks out of the rail's Workspaces.
  await page.locator("[data-app-rail]").getByRole("button", { name: "Workspaces", exact: true }).hover();
  await page
    .locator('[data-workspace-id="ws-atlanta"]')
    .getByRole("button", { name: /^Open workspace atlanta/ })
    .click();
  const zeros = page.locator('[data-sidebar-repository="project-zeros"]');
  await zeros.hover();
  await zeros
    .getByRole("button", { name: "Zeros settings", exact: true })
    .click();
  await page
    .locator("[data-app-rail]")
    .getByRole("button", { name: "Create workspace", exact: true })
    .click();
  await expect.poll(shown).toBe("create:project-zeros");
  // Settings is never a sidebar entry. Its own Back and Forward step through
  // the Settings pages opened this visit (Shell decision 8); Back on the first
  // page leaves Settings for the page it came from.
  await page.evaluate(() => window.appSidebarNavigate("settings"));
  const sections = page.getByRole("tablist", { name: "Settings sections" });
  const selectedSection = () =>
    sections.locator('[role="tab"][aria-selected="true"]').innerText();
  await expect(sections).toBeVisible();
  await expectAvailable(back, true);
  await expectAvailable(forward, false);
  const firstSection = (await selectedSection()).trim();
  const otherSection = firstSection === "Appearance" ? "General" : "Appearance";
  await sections.getByRole("tab", { name: otherSection, exact: true }).click();
  await expect.poll(async () => (await selectedSection()).trim()).toBe(otherSection);
  await back.click();
  await expect.poll(async () => (await selectedSection()).trim()).toBe(firstSection);
  await expectAvailable(forward, true);
  await forward.click();
  await expect.poll(async () => (await selectedSection()).trim()).toBe(otherSection);
  await expectAvailable(forward, false);
  await back.click();
  await back.click();
  await expect.poll(shown).toBe("create:project-zeros");
  await expect(sections).toHaveCount(0);
  await page.evaluate(() => window.appSidebarNavigate("dashboard"));

  for (const destination of [
    "create:project-zeros",
    "repo:project-zeros",
    atlanta,
    "customize",
    "dashboard",
  ]) {
    await step(back, destination);
  }
  await expectAvailable(back, false);
  // aria-disabled keeps the click on the button, where it does nothing.
  await back.click({ force: true });
  expect(await shown()).toBe("dashboard");
  for (const destination of [
    "customize",
    atlanta,
    "repo:project-zeros",
    "create:project-zeros",
    "dashboard",
  ]) {
    await step(forward, destination);
  }
  await expectAvailable(forward, false);

  // Somewhere new from the middle drops the entries ahead.
  await step(back, "create:project-zeros");
  await page.getByRole("button", { name: "Customize", exact: true }).click();
  await expectAvailable(forward, false);
  await step(back, "create:project-zeros");
  expect(
    await page.evaluate(() =>
      window.appSidebarRequests.filter(
        ({ op }) => op === "workspace.create" || op === "chat.create",
      ),
    ),
  ).toEqual([]);
  check(
    "Go back and Go forward retrace Home, Customize, workspaces, repository pages and Create; on Settings they step through its pages",
    true,
  );
}

export async function checkSidebarUnopenedFolder({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase, "?unopened-folder");
  const folder = page.locator('[data-sidebar-folder="project-empty-folder"]');
  const originalChats = await page.evaluate(
    () => window.appSidebarState().chats,
  );
  for (const presentation of ["Repository", "Status", "None"]) {
    await selectSidebarGrouping(page, presentation);
    await expect(folder).toBeVisible();
    await folder.click();
    await expect
      .poll(() => page.evaluate(() => window.appSidebarState().page))
      .toBe("repo");
    expect(await page.evaluate(() => window.appSidebarState())).toMatchObject({
      repoId: "project-empty-folder",
      chats: originalChats,
    });
    await expect(folder).toHaveAttribute("aria-current", "page");
    await expect(
      page.getByRole("tab", { name: "Environment", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: "Paths", exact: true }).click();
    await page
      .getByRole("button", { name: "Remove folder", exact: true })
      .click();
    const removal = page.getByRole("dialog", { name: "Remove Empty folder?" });
    await expect(removal).toBeVisible();
    await removal.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("tab", { name: "Environment", exact: true }).click();
    // Leave for a page with the sidebar (Home has none).
    await page.evaluate(() => window.appSidebarNavigate("create"));
    await page.reload({ waitUntil: "networkidle" });
    await expect(folder).toBeVisible();
  }
  expect(
    await page.evaluate(() =>
      window.appSidebarRequests.filter(
        ({ op }) => op === "workspace.create" || op === "chat.create",
      ),
    ),
  ).toEqual([]);
  check(
    "Unopened plain folders reach settings in both presentations without creating a chat",
    true,
  );
}

export async function checkSidebarRetiredLocalMain({
  page,
  check,
  harnessBase,
}) {
  for (const query of ["", "&no-workspaces", "&no-workspaces&subdirectory"]) {
    await page.goto(`${harnessBase}/harness-app-sidebar.html`);
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(
      `${harnessBase}/harness-app-sidebar.html?legacy-main${query}`,
    );
    await expect(page.locator("[data-app-sidebar]")).toBeVisible();
    const empty = query.includes("no-workspaces");
    const state = () => page.evaluate(() => window.appSidebarState());
    await expect
      .poll(async () => (await state()).page)
      .toBe(empty ? "repo" : "workspace");
    if (empty) {
      expect((await state()).repoId).toBe("project-zeros");
      await expect(
        page.getByText("No workspaces yet", { exact: true }),
      ).toBeVisible();
    } else {
      expect((await state()).folder).toBe("/fixture-workspaces/zeros/atlanta");
    }
    const savedChats = (await state()).chats;
    expect(savedChats).toContainEqual({
      id: "chat-legacy-main",
      folder: `/fixture/zeros${query.includes("subdirectory") ? "/packages/app" : ""}`,
    });
    for (const presentation of ["None", "Repository"]) {
      await selectSidebarGrouping(page, presentation);
      await expect(page.locator('[data-workspace-id^="local:"]')).toHaveCount(
        0,
      );
    }

    const header = page.locator('[data-sidebar-repository="project-zeros"]');
    await header.hover();
    await header
      .getByRole("button", { name: "Zeros settings", exact: true })
      .click();
    await page.getByRole("tab", { name: "Workspaces", exact: true }).click();
    await expect(
      page.locator('[data-harness-page="repo"] div[role="button"]'),
    ).toHaveCount(empty ? 0 : 2);
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await expect(
      page.locator('[data-harness-page="dashboard"] div[role="button"]'),
    ).toHaveCount(empty ? 3 : 5);
    expect((await state()).chats).toEqual(savedChats);

    // Simulate another launch of an older build's saved root selection while
    // leaving its chats and the retired enabled setting in storage.
    await page.evaluate((subdirectory) => {
      window.dispatchEvent(new Event("beforeunload"));
      const saved = JSON.parse(localStorage.getItem("zeros:ui-state:v1"));
      const folder = `/fixture/zeros${subdirectory ? "/packages/app" : ""}`;
      localStorage.setItem(
        "zeros:ui-state:v1",
        JSON.stringify({
          ...saved,
          activePage: "workspace",
          activeChatId: "chat-legacy-main",
          lastWorkspaceFolder: folder,
          lastWorkspaceByRepoRoot: {
            ...saved.lastWorkspaceByRepoRoot,
            "/fixture/zeros": folder,
          },
        }),
      );
    }, query.includes("subdirectory"));
    await page.reload();
    await expect(page.locator("[data-app-sidebar]")).toBeVisible();
    await expect
      .poll(async () => (await state()).page)
      .toBe(empty ? "repo" : "workspace");
    await expect(page.locator('[data-workspace-id^="local:"]')).toHaveCount(0);
    expect((await state()).chats).toEqual(savedChats);
    expect(
      await page.evaluate(() =>
        window.appSidebarRequests.filter(
          ({ op }) => op === "workspace.create" || op === "chat.create",
        ),
      ),
    ).toEqual([]);
  }
  check(
    "Saved Local main selections and the retired enabled setting never recreate a workspace, including after reload",
    true,
  );
}

export async function checkSidebarHiddenReads({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase);
  // Create shows the sidebar; Home and Customize have none.
  await page.evaluate(() => window.appSidebarNavigate("create"));
  const sidebar = page.locator("[data-app-sidebar]");
  // Step 2 moved the ± counts off the row (the hover card shows them); the
  // row's open button still names them, so its label carries the retained
  // confirmed counts.
  const counts = page.locator('[data-workspace-id="ws-atlanta"] > button').first();
  const countsShow = (additions) =>
    expect(counts).toHaveAttribute("aria-label", new RegExp(`\\b${additions} lines added\\b`));
  const requestCount = (id) =>
    page.evaluate(
      (workspaceId) =>
        window.appSidebarRequests.filter(
          ({ op, params }) =>
            op === "git.changeLineCounts" &&
            params?.workspaceId === workspaceId,
        ).length,
      id,
    );
  const update = (additions) =>
    page.evaluate(
      (value) =>
        window.appSidebarSetChangeLines("ws-atlanta", {
          additions: value,
          deletions: 3,
        }),
      additions,
    );
  const hide = () =>
    page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  const show = () =>
    page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await countsShow(12);
  for (const [mode, value] of [
    ["collapsed", 21],
    ["settings", 22],
  ]) {
    const before = await requestCount("ws-atlanta");
    if (mode === "collapsed") await hide();
    else await page.evaluate(() => window.appSidebarNavigate("settings"));
    await expect(sidebar).toBeHidden();
    await update(value);
    // Give the refresh subscription and its async request effect a chance to
    // run; hidden rows must remain subscribed only to retained local state.
    await page.waitForTimeout(150);
    expect(await requestCount("ws-atlanta")).toBe(before);
    if (mode === "collapsed") await show();
    else await page.evaluate(() => window.appSidebarNavigate("create"));
    await countsShow(value);
  }

  const otherBefore = await requestCount("ws-boston");
  const beforeRace = await requestCount("ws-atlanta");
  await page.evaluate(() => window.appSidebarDeferChangeLines());
  await update(30);
  await expect.poll(() => requestCount("ws-atlanta")).toBe(beforeRace + 1);
  expect(await requestCount("ws-boston")).toBe(otherBefore);
  await countsShow(22);
  await hide();
  await update(40);
  await page.evaluate(() => window.appSidebarReleaseChangeLines());
  await page.waitForTimeout(150);
  await countsShow(22);
  await show();
  await countsShow(40);
  check(
    "Hidden rows suspend Git reads, retain confirmed counts, and reject stale results",
    true,
  );
}

export async function checkSidebarReselection({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase, "?long-list");
  const row = page.locator('[data-workspace-id="ws-atlanta"]');
  const list = page.getByRole("region", {
    name: "Workspaces grouped by repository",
  });
  await row.getByRole("button", { name: /^Open workspace atlanta/ }).click();
  expect(await list.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await list.evaluate((node) => {
    node.scrollTop = 0;
  });
  await page.evaluate(() =>
    window.appSidebarSetChangeLines("ws-atlanta", {
      additions: 20,
      deletions: 3,
    }),
  );
  await expect(row.locator("> button").first()).toHaveAttribute(
    "aria-label",
    /\b20 lines added\b/,
  );
  expect(await list.evaluate((node) => node.scrollTop)).toBe(0);
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await page
    .locator('[data-harness-page="dashboard"] [role="button"]')
    .filter({ hasText: "atlanta" })
    .first()
    .click();
  await expect(row).toHaveAttribute("data-active", "true");
  const listBox = await list.boundingBox();
  const rowBox = await row.boundingBox();
  expect(rowBox.y).toBeGreaterThanOrEqual(listBox.y);
  expect(rowBox.y + rowBox.height).toBeLessThanOrEqual(
    listBox.y + listBox.height,
  );
  check(
    "Returning from Home reveals the same workspace without undoing manual scroll during refresh",
    true,
  );
}

export async function checkSidebarResourceDiagnostics({
  page,
  check,
  harnessBase,
}) {
  await resetHarness(page, harnessBase, "?resource-pressure&internal");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  await page.getByRole("button", { name: "App resources", exact: true }).click();
  const details = page.getByRole("dialog", { name: "App resources" });
  await expect(details).toBeVisible();
  // The whole Zeros tree — engine, supervisor, agent and the agent's tools —
  // is listed by role, with Mac pressure and other Zeros apps beside it.
  for (const name of ["Engine", "Agent supervisor", "Codex", "pnpm typecheck", "tsc"])
    await expect(details.getByText(name, { exact: true })).toBeVisible();
  const memoryMetric = details.getByRole("group", { name: "Memory usage" });
  await details.focus();
  for (let index = 0; index < 30; index += 1) {
    if (await memoryMetric.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(memoryMetric).toBeFocused();
  const memoryTooltip = page.getByRole("tooltip").filter({ hasText: "physical footprint" });
  await expect(memoryTooltip).toBeVisible();
  await expect(memoryTooltip).toContainText("total physical memory");
  const trendChart = details.getByRole("group", {
    name: "CPU and memory share trend",
  });
  await expect(details.getByText("Share of this Mac", { exact: true })).toBeVisible();
  await details.focus();
  for (let index = 0; index < 30; index += 1) {
    if (await trendChart.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(trendChart).toBeFocused();
  const trendTooltip = page
    .getByRole("tooltip")
    .filter({ hasText: "total Mac CPU capacity" });
  await expect(trendTooltip).toBeVisible();
  await expect(trendTooltip).toContainText("total physical memory");
  await expect(trendTooltip).toContainText("100% per logical core");
  await expect(trendTooltip).toContainText("fixed at 0–100%");
  await expect(trendTooltip).toContainText("spans five minutes");
  await expect(trendChart.getByText("5m ago", { exact: true })).toBeVisible();
  await expect(trendChart.getByText("now", { exact: true })).toBeVisible();
  const plot = trendChart.locator('svg[role="img"]');
  const plotBox = await plot.boundingBox();
  expect(plotBox).not.toBeNull();
  for (const [label, fraction] of [
    ["100%", 0],
    ["50%", 0.5],
    ["0%", 1],
  ]) {
    const labelBox = await trendChart.getByText(label, { exact: true }).boundingBox();
    expect(labelBox).not.toBeNull();
    const labelCenter = labelBox.y + labelBox.height / 2;
    const gridY = plotBox.y + plotBox.height * fraction;
    expect(Math.abs(labelCenter - gridY)).toBeLessThanOrEqual(1);
  }
  const macStatus = details.getByRole("group", { name: /^Mac status:/ });
  await expect(macStatus).toContainText("Memory Warning");
  await expect(macStatus).toContainText("Swap 6.0 of 7.0 GB");
  await expect(macStatus).toHaveAttribute("tabindex", "0");
  await details.focus();
  for (let index = 0; index < 30; index += 1) {
    if (await macStatus.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(macStatus).toBeFocused();
  const macTooltip = page
    .getByRole("tooltip")
    .filter({ hasText: "Memory pressure: Warning" });
  await expect(macTooltip).toBeVisible();
  await expect(macTooltip).toContainText("Load: 17.5 / 8 cores");
  await expect(macTooltip).toContainText("Swap: 6.0 of 7.0 GB");
  await expect(details).toContainText("Other Zeros apps on this Mac");
  await expect(details).toContainText("Zeros Alpha");
  // The open inspector asks main to keep the footprint read fresh.
  const snapshotRequests = await page.evaluate(() =>
    window.appSidebarRequests.filter((request) => request.op === "process_metrics_snapshot"),
  );
  expect(snapshotRequests.some((request) => request.params?.detail === true)).toBe(true);
  await details.getByRole("button", { name: "Copy diagnostics", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.appSidebarRequests.some((request) => request.op === "process_diagnostics_report"),
      ),
    )
    .toBe(true);
  await expect(page.getByText(/Diagnostics copied — \d+ KB with recent app logs/)).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("# Zeros diagnostics report");
  expect(copied).toContain("## Design renderer allocations");
  expect(copied).toContain("Logical allocation counters and estimates; physical process memory is reported above.");
  const allocations = JSON.parse(copied.split("## Design renderer allocations\n")[1].split("\n").slice(1).join("\n"));
  expect(allocations.sourceTiles).toMatchObject({ bytes: 0, outputBytes: 0, activeScenes: 0 });
  expect(allocations.captures).toMatchObject({ running: 0, queued: 0 });
  expect(allocations.source).toMatchObject({ documents: 0 });
  await page.keyboard.press("Escape");
  check(
    "Resources lists the engine, agents and their tools, Mac pressure and other Zeros apps; Copy builds the native diagnostics report",
    true,
  );
  await resetHarness(page, harnessBase, "?resource-pressure&resource-pending-cpu&internal");
  await page.getByRole("button", { name: "App resources", exact: true }).click();
  await expect(details.getByRole("row", { name: /^tsc\./ }).getByRole("gridcell").nth(1)).toHaveText("—");
  await expect(details.getByRole("row", { name: /^App\./ }).getByRole("gridcell").nth(1)).toHaveText("—");
  await expect(details.getByRole("row", { name: /^Engine\./ }).getByRole("gridcell").nth(1)).toHaveText("18.0%");
  await expect(details.getByRole("group", { name: "CPU usage" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  await expect(details.getByRole("group", { name: "Memory usage" })).toContainText(
    "6.10 GB",
  );
  await page.keyboard.press("Escape");
  check("Resources keeps new-process CPU unknown in its row and app total while retaining measured processes", true);
}

/** Retained from the retired cloud restart smoke: a Local workspace menu takes
 * Escape at its first focus and releases the native overlay without writes.
 * The menu is shared by every Local owner; owner-specific Local-link gating
 * has its own unit coverage. */
export async function checkSidebarLocalMenuFirstFocusEscape({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase);
  await page.evaluate(() => {
    window.appSidebarMenuProbe = { overlayActive: false };
    document.addEventListener("zeros-native-surface-overlay-intent", (event) => {
      window.appSidebarMenuProbe.overlayActive = event.detail.active;
    });
  });
  const writes = () =>
    page.evaluate(() =>
      window.appSidebarRequests.filter(({ op }) => ["workspace.setStatus", "workspace.archive"].includes(op)).length,
    );
  const row = page.locator('[data-workspace-id="ws-atlanta"]');
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await writes();
    await expect(page.getByRole("menu", { includeHidden: true })).toHaveCount(0);
    await page.evaluate(() => {
      const probe = window.appSidebarMenuProbe;
      probe.escapeSent = false;
      const onFocus = (event) => {
        const menu = event.target.closest?.('[role="menu"]');
        if (!menu) return;
        document.removeEventListener("focusin", onFocus, true);
        probe.focusInsideMenu = menu.contains(document.activeElement);
        probe.overlayAtFirstFocus = probe.overlayActive;
        menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        probe.escapeSent = true;
      };
      document.addEventListener("focusin", onFocus, true);
    });
    await row.click({ button: "right" });
    await expect.poll(() => page.evaluate(() => window.appSidebarMenuProbe.escapeSent)).toBe(true);
    expect(await page.evaluate(() => window.appSidebarMenuProbe.focusInsideMenu)).toBe(true);
    expect(await page.evaluate(() => window.appSidebarMenuProbe.overlayAtFirstFocus)).toBe(true);
    await expect(page.getByRole("menu", { includeHidden: true })).toHaveCount(0);
    await expect(row).toHaveAttribute("data-state", "closed");
    // Leave the row so a hover tooltip cannot hold the shared overlay intent.
    await page.mouse.move(1, 1);
    await expect.poll(() => page.evaluate(() => window.appSidebarMenuProbe.overlayActive)).toBe(false);
    expect(await writes()).toBe(before);
  }
  check(
    "A Local workspace menu handles first-focus Escape twice and releases native overlays without writes",
    true,
  );
}

export async function checkSidebarCloudRowStop({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase);
  const cloud = await page.evaluate(() => window.appSidebarSeedCloud());
  await page.evaluate((id) => window.appSidebarSelectOwner(id), cloud.organizationId);
  // Switching owner lands on Home, which has no sidebar; Create shows it.
  await page.evaluate(() => window.appSidebarNavigate("create"));
  const items = async (id) => {
    await page.locator(`[data-workspace-id="${id}"]`).click({ button: "right" });
    await expect(page.getByRole("menuitem").first()).toBeVisible();
    return (await page.getByRole("menuitem").allTextContents()).map((text) => text.trim());
  };
  const close = async () => {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu", { includeHidden: true })).toHaveCount(0);
  };
  for (const id of [cloud.keys[0], "ws-atlanta"]) {
    const listed = await items(id);
    expect(listed).not.toContain("Stop workspace");
    expect(listed).not.toContain("Restart workspace");
    await close();
  }
  await page.evaluate((key) => window.appSidebarSetCloudStatus(key, "ready"), cloud.keys[0]);
  // Restart sits directly above Stop, for the workspace's own Creator (the details card's rule).
  expect((await items(cloud.keys[0])).slice(-3)).toEqual(["Restart workspace", "Stop workspace", "Archive"]);
  await page.getByRole("menuitem", { name: "Stop workspace", exact: true }).click();
  // The fixture is signed out: the real stop fails before the network, with the header's toast.
  await expect(page.getByText("Couldn't stop cloud workspace", { exact: true })).toBeVisible();
  await expect(page.getByText("Sign in to use cloud workspaces", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.appSidebarRequests.some(({ op }) => op === "workspace.archive"))).toBe(false);
  check("A running cloud row's menu restarts and stops it as the header does; stopped and Local rows offer neither", true);
}

/** Shell-States #9: at the smallest window (840×700) the sidebar sits at its
 *  220 floor and the island keeps the chat's 360 plus the side column. */
export async function checkSidebarSmallestWindow({ page, check, harnessBase }) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 840, height: 700 });
  await resetHarness(page, harnessBase, "?shortcuts");
  await page.locator('[data-workspace-id="ws-atlanta"]').click();
  await expect.poll(async () => Math.round((await page.locator("[data-sidebar-column]").boundingBox()).width)).toBe(220);
  // Nothing hides by itself: with the side column shown, it keeps its 200
  // floor beside the chat's 360.
  const showPanel = page.getByRole("button", { name: "Show design panel", exact: true });
  if (await showPanel.isVisible()) await showPanel.click();
  const side = page.locator("[data-workbench-body]").filter({ visible: true }).first();
  await expect(side).toBeVisible();
  const island = await page.locator("[data-island-panel]").boundingBox();
  const sideBox = await side.boundingBox();
  expect(sideBox.width).toBeGreaterThanOrEqual(200);
  expect(sideBox.x - island.x).toBeGreaterThanOrEqual(360);
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/smallest-840.png` });
  const column = page.locator("[data-sidebar-column]");
  const width = async () => Math.round((await column.boundingBox()).width);
  const saved = () => page.evaluate(() => localStorage.getItem("zeros:home-sidebar-width:v1"));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(840);
  let end = 0;
  for (const name of ["Hide sidebar", "App resources", "Go back", "Go forward"]) {
    const control = page.getByRole("button", { name, exact: true });
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(end);
    end = box.x + box.width;
  }
  expect(end).toBeLessThanOrEqual(island.x);
  // The native summary prefers 280 when there is room. Neither the cap
  // nor a drag against it should replace the user's wider saved width.
  await page.evaluate(() => window.appSidebarSetWidth(320));
  await expect.poll(width).toBe(220);
  const seam = await page.getByRole("separator", { name: "Resize sidebar", exact: true }).boundingBox();
  await page.mouse.move(seam.x + 3, seam.y + 80);
  await page.mouse.down();
  await page.mouse.move(seam.x + 60, seam.y + 80, { steps: 5 });
  expect(await width()).toBe(220);
  await page.mouse.up();
  expect(await saved()).toBe("320");
  await page.setViewportSize({ width: 880, height: 700 });
  await expect.poll(width).toBe(260);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(width).toBe(320);
  expect(await saved()).toBe("320");
  if (viewport) await page.setViewportSize(viewport);
  check("At the smallest window the sidebar narrows to 220 and the island keeps the chat and side column; wider windows restore the saved width", true);
}

export async function checkCommandBWhileTyping({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase, "?shortcuts");
  await page.locator('[data-workspace-id="ws-atlanta"]').click();
  const sidebar = page.locator("[data-app-sidebar]");
  const composer = page.locator('[data-pane-focused="true"] .composer-pm:visible');
  await composer.click();
  await page.keyboard.type("Rename the helper");
  // Shell decision 7 (Arun, 16 Dec): ⌘B toggles the sidebar from a text
  // field too, and the field keeps its focus and text.
  await page.keyboard.press("Meta+b");
  await expect(sidebar).toBeHidden();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText("Rename the helper");
  await page.keyboard.press("Meta+b");
  await expect(sidebar).toBeVisible();
  await expect(composer).toBeFocused();
  check("⌘B toggles the sidebar while typing in the composer, keeping its focus and draft", true);
}

export async function checkSeamLineFade({ page, check, harnessBase }) {
  await resetHarness(page, harnessBase, "?shortcuts");
  await page.locator('[data-workspace-id="ws-atlanta"]').click();
  const seam = page.getByRole("separator", { name: "Resize sidebar", exact: true });
  const line = seam.locator("[data-seam-line]");
  const look = () => line.evaluate((node) => {
    const style = getComputedStyle(node);
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--border4)";
    document.body.append(probe);
    const border4 = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { opacity: style.opacity, mask: style.maskImage || style.webkitMaskImage, fill: style.backgroundColor, border4 };
  });
  await expect.poll(async () => (await look()).opacity).toBe("0");
  const box = await seam.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(async () => (await look()).opacity).toBe("1");
  const hovered = await look();
  // Shell-Seam-Fade (Arun, 16 Dec): --border4, fading over a quarter of the seam at each end.
  expect(hovered.fill).toBe(hovered.border4);
  expect(hovered.mask).toContain("linear-gradient");
  expect(hovered.mask).toContain("25%");
  expect(hovered.mask).toContain("75%");
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/seam-hover.png` });
  // Dragging keeps the same line after the pointer leaves the 7px strip.
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 4 });
  expect((await look()).opacity).toBe("1");
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/seam-drag.png` });
  await page.mouse.up();
  await page.mouse.move(box.x + 400, box.y + 200);
  await expect.poll(async () => (await look()).opacity).toBe("0");
  check("Seam lines show --border4 on hover and drag and fade out over a quarter of the seam at each end", true);
}

/** 17 Dec (Arun): the seam drag stays inside the column's real limits, the
 *  rail keeps a faded line beside the docked column, and a peek leaves the
 *  title bar and the island where they were, also as it slides away. */
export async function checkShellEdges({ page, check, harnessBase }) {
  // The resource summary raises the column's floor to 280.
  await resetHarness(page, harnessBase, "?cached-internal-eligibility&shortcuts");
  await page.locator('[data-workspace-id="ws-atlanta"]').click();
  const column = page.locator("[data-sidebar-column]");
  const segment = page.locator("[data-window-controls]");
  const width = async (locator) => Math.round((await locator.boundingBox()).width);
  await expect.poll(() => width(column)).toBe(280);
  const seam = page.getByRole("separator", { name: "Resize sidebar", exact: true });
  let box = await seam.boundingBox();
  const y = box.y + box.height / 2;
  // Below the floor: the column holds at 280 during the drag and after it.
  await page.mouse.move(box.x + 3, y);
  await page.mouse.down();
  await page.mouse.move(box.x + 3 - 60, y, { steps: 6 });
  expect(await width(column)).toBe(280);
  await page.mouse.up();
  expect(await width(column)).toBe(280);
  // Wider: the title bar segment over the rail and column follows the drag,
  // and the column stays where it was dropped.
  box = await seam.boundingBox();
  await page.mouse.move(box.x + 3, y);
  await page.mouse.down();
  await page.mouse.move(box.x + 3 + 50, y, { steps: 6 });
  await expect.poll(() => width(column)).toBe(330);
  expect(await width(segment)).toBe(48 + 330);
  await page.mouse.up();
  // Once the segment's easing is back and nothing runs on it, both rest
  // where the drag left them.
  await page.waitForFunction(() => {
    const node = document.querySelector("[data-window-controls]");
    return node && !node.style.transition && node.getAnimations().length === 0;
  });
  expect(await width(column)).toBe(330);
  expect(await width(segment)).toBe(48 + 330);
  check("The sidebar drag stays within the column's floor and the window cap, so it never snaps back, and the title bar follows it", true);

  // The rail's edge keeps the seam's faded line while the column is docked.
  const railLine = page.locator('[data-seam-line="resting"]');
  const lineOpacity = () => railLine.evaluate((node) => getComputedStyle(node).opacity);
  await expect.poll(lineOpacity).toBe("1");
  expect(await railLine.evaluate((node) => getComputedStyle(node).maskImage)).toContain("25%");
  // At rest the line is no brighter than --border1 (Arun, 18 Dec).
  expect(await railLine.evaluate((node) => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--border1)";
    node.parentElement.append(probe);
    const border1 = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return getComputedStyle(node).backgroundColor === border1;
  })).toBe(true);
  await page.keyboard.press("Meta+b");
  await expect.poll(lineOpacity).toBe("0");
  await page.keyboard.press("Meta+b");
  await expect.poll(lineOpacity).toBe("1");
  check("The icon rail keeps a faded line beside the docked sidebar, and drops it with the sidebar", true);

  // A peek over Customize: nothing in the title bar moves or appears, and the
  // island does not slide in again as the peek leaves.
  await page.evaluate(() => window.appSidebarNavigate("customize"));
  const island = page.locator("[data-island-panel]");
  await expect.poll(async () => Math.round((await island.boundingBox()).x)).toBe(48);
  const titleBar = () => page.locator("[data-title-bar]").evaluate((bar) =>
    [...bar.querySelectorAll("button")].filter((node) => node.getBoundingClientRect().width > 0)
      .map((node) => `${node.getAttribute("aria-label") ?? node.textContent}@${Math.round(node.getBoundingClientRect().x)}`).join(" "));
  // Changing page swaps the title bar at once, like the island: nothing in
  // it is easing, so it is already where it rests.
  const before = await titleBar();
  expect(await page.locator("[data-window-controls]").evaluate((node) => node.getAnimations().length)).toBe(0);
  await page.locator("[data-rail-workspaces]").hover();
  await expect(page.locator('[data-sidebar-peek="open"]')).toBeVisible();
  expect(await titleBar()).toBe(before);
  // Sample the island every frame from the moment the pointer leaves until
  // the peek is gone, and require frames from its closing slide.
  const sampling = page.evaluate(() => new Promise((resolve) => {
    const samples = [];
    const island = document.querySelector("[data-island-panel]");
    const frame = () => {
      const phase = document.querySelector("[data-sidebar-peek]")?.getAttribute("data-sidebar-peek") ?? "closed";
      samples.push({ phase, x: Math.round(island.getBoundingClientRect().x) });
      if (phase === "closed" && samples.some((sample) => sample.phase === "closing")) {
        // A few frames past the close, where the old slide played.
        let more = 12;
        const after = () => {
          samples.push({ phase: "closed", x: Math.round(island.getBoundingClientRect().x) });
          if ((more -= 1) > 0) requestAnimationFrame(after);
          else resolve(samples);
        };
        requestAnimationFrame(after);
        return;
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }));
  await page.mouse.move(900, 500);
  const samples = await sampling;
  expect(samples.some((sample) => sample.phase === "closing")).toBe(true);
  const xs = samples.map((sample) => sample.x);
  await expect(page.locator("[data-sidebar-peek]")).toHaveCount(0);
  expect(new Set(xs)).toEqual(new Set([48]));
  expect(await titleBar()).toBe(before);
  check("Changing page and peeking leave the title bar as it was, and the page does not slide again as the peek leaves", true);
}

export const appSidebarRegressionChecks = [
  checkShellEdges,
  checkSidebarSmallestWindow,
  checkCommandBWhileTyping,
  checkSeamLineFade,
  checkSidebarNarrowHeader,
  checkSidebarDelayedInternalEligibility,
  checkSidebarCachedInternalEligibility,
  checkSidebarHistory,
  checkSidebarUnopenedFolder,
  checkSidebarRetiredLocalMain,
  checkSidebarHiddenReads,
  checkSidebarReselection,
  checkSidebarResourceDiagnostics,
  checkSidebarLocalMenuFirstFocusEscape,
  checkSidebarCloudRowStop,
];
