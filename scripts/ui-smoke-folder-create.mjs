/* global window, getComputedStyle, localStorage, sessionStorage */
import { GitBranch } from "@wonder-design/icons-react";
import { designEmptyStateIcon } from "./ui-smoke-design-helpers.mjs";
import { expect } from "@playwright/test";

const gitSetupMessage = "Create sets up Git in this folder and commits its files.";
const folder = "/fixture/To-do app";
const snapshot = async (page) =>
  JSON.parse(await page.locator("[data-folder-state]").textContent());
const openCleanPage = async (page, nextUrl = page.url()) => {
  // Let the preceding document flush its durable drafts before clearing the
  // fixture. Clearing first lets pagehide restore them, and eager store imports
  // can read that stale state before the next harness's own reset executes.
  const resetUrl = new URL("/ui-smoke-folder-storage-reset.html", nextUrl).href;
  await page.route(resetUrl, route => route.fulfill({
    contentType: "text/html",
    body: "<!doctype html><title>Folder fixture reset</title>",
  }), { times: 1 });
  await page.goto(resetUrl);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.goto(nextUrl);
};
const confirmFolderSetup = async (page) => {
  const dialog = page.getByRole("dialog", {
    name: "Create a workspace?",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("button", { name: "Initialize git and create", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
};
const openFixture = async (page, query, confirm = true) => {
  await openCleanPage(page,
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-folder-workspace.html?${query}`,
  );
  await page
    .getByRole("button", {
      name:
        query.includes("create") || query.includes("automatic")
          ? "Open folder fixture"
          : "Restore saved folder",
      exact: true,
    })
    .click();
  if (confirm && (query.includes("create") || query.includes("automatic"))) {
    await confirmFolderSetup(page);
  }
};

async function checkPublishAfterRetry(page, check) {
  await openCleanPage(page);
  await page.evaluate(() => window.setFolderCreationFails(true));
  const showCreate = page.getByRole("button", { name: "Show Create", exact: true });
  const create = page.locator("section").getByRole("button", { name: "Create", exact: true });
  const notice = page.getByText("To-do app has no remote", { exact: true });
  await showCreate.click();
  await page.getByRole("button", { name: "Choose project", exact: true }).click();
  await page.getByRole("menuitem", { name: "Open project", exact: true }).click();
  await expect(page.getByText(gitSetupMessage)).toBeVisible();
  await create.click();
  await expect(page.getByText(/Couldn't create workspace: Workspace creation failed/)).toBeVisible();
  await expect(notice).toHaveCount(0);

  await page.evaluate(() => window.setFolderCreationFails(false));
  await showCreate.click();
  await expect(page.getByText(gitSetupMessage)).toHaveCount(0);
  await create.click();
  await expect(notice).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish to GitHub", exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.folderWorkspaceRequests.filter(({ op }) =>
    op === "git.initInPlace",
  ).length)).toBe(1);
  check("Retrying a failed workspace offers Publish after success without initializing Git twice", true);
}

export async function runCreateProjectSelectionSmoke({ page, check }) {
  await openCleanPage(page,
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-folder-workspace.html?create`,
  );
  await page.evaluate(() => window.setFolderInspection(true));
  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  const projectPicker = page.getByRole("button", { name: "Choose project", exact: true });
  const editor = page.locator('[contenteditable="true"]');
  const prompt = "Keep this draft while I add my first project";
  await expect(projectPicker).toHaveText("Choose project");
  await editor.fill(prompt);
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "Open project", exact: true }).click();
  await expect(projectPicker).toHaveText("To-do app");
  await expect(page.getByText(gitSetupMessage)).toHaveCount(0);
  await expect(editor).toHaveText(prompt);
  expect((await snapshot(page)).page).toBe("create");
  expect((await snapshot(page)).chats).toEqual([]);
  expect(await page.evaluate(() => window.folderWorkspaceRequests.filter(({ op }) =>
    /^(workspace\.(prepareCreate|create|adoptExisting)|git\.initInPlace)$/.test(op),
  ))).toEqual([]);
  check("Adding the first project from Create selects it and keeps the draft without creating a workspace", true);

  await page.locator("section").getByRole("button", { name: "Create", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).chats.length).toBe(1);
  const created = await snapshot(page);
  expect(created.page).toBe("workspace");
  // The prompt waits as the new chat's parked turn, leaving its composer free.
  expect(created.parked[created.activeChatId].map(row => row.text)).toEqual([prompt]);
  expect(created.drafts[created.activeChatId]).toBeUndefined();
  await expect.poll(() => page.evaluate(() => window.folderWorkspaceRequests.filter(({ op }) =>
    op === "workspace.create",
  ).length)).toBe(1);
  check("Submitting Create makes the first workspace with the preserved prompt", true);

  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  await page.evaluate(async () => {
    const { upsertProject } = await import("/apps/desktop/src/renderer/state/projects-store.ts");
    const { notifyProjectsChanged } = await import("/apps/desktop/src/renderer/state/use-projects.ts");
    upsertProject({ repoRoot: "/fixture/Another project", isGitRepository: true });
    notifyProjectsChanged();
  });
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "Another project", exact: true }).click();
  await expect(projectPicker).toHaveText("Another project");
  await editor.fill(prompt);
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "Open project", exact: true }).click();
  await expect(projectPicker).toHaveText("To-do app");
  await expect(editor).toBeEmpty();
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "Another project", exact: true }).click();
  await expect(editor).toHaveText(prompt);
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "To-do app", exact: true }).click();
  await editor.fill(prompt);
  expect((await snapshot(page)).page).toBe("create");
  expect((await snapshot(page)).chats).toEqual(created.chats);
  check("Reopening a project selects it even when Create originally targeted it, without opening its existing workspace", true);

  await page.evaluate(() => {
    const invoke = window.__ZEROS_NATIVE__.invoke;
    window.__ZEROS_NATIVE__.invoke = (op, params) => {
      if (op === "pick_project_folder") {
        window.__ZEROS_NATIVE__.invoke = invoke;
        return Promise.resolve(null);
      }
      return invoke(op, params);
    };
  });
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "Open project", exact: true }).click();
  await expect(projectPicker).toHaveAttribute("aria-expanded", "false");
  await expect(projectPicker).toHaveText("To-do app");
  await expect(editor).toHaveText(prompt);
  await page.evaluate(() => window.setFolderInspection(true, null, true));
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "Open project", exact: true }).click();
  await expect(page.getByText("Folder temporarily unavailable", { exact: true })).toBeVisible();
  await expect(projectPicker).toHaveText("To-do app");
  await expect(editor).toHaveText(prompt);
  expect((await snapshot(page)).chats).toEqual(created.chats);
  check("Canceling or failing a project open preserves the Create selection and draft", true);

  await page.evaluate(() => window.setFolderInspection(true));
  await page.getByRole("button", { name: "Open folder fixture", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).page).toBe("workspace");
  expect((await snapshot(page)).chats).toEqual(created.chats);
  check("Opening a project outside the composer still opens its workspace while Create is visible", true);

  await checkPublishAfterRetry(page, check);

  const resetCreate = async () => {
    await openCleanPage(page);
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await editor.fill(prompt);
  };
  const expectSelectionOnly = async () => {
    await expect(projectPicker).toHaveText("To-do app");
    await expect(editor).toHaveText(prompt);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect((await snapshot(page)).page).toBe("create");
    expect((await snapshot(page)).chats).toEqual([]);
    expect(await page.evaluate(() => window.folderWorkspaceRequests.filter(({ op }) =>
      /^(workspace\.(prepareCreate|create|adoptExisting)|git\.initInPlace)$/.test(op),
    ))).toEqual([]);
  };
  await resetCreate();
  await page.evaluate(() => window.setFolderInspection(true, "https://github.com/example/empty", false, false));
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "Open project", exact: true }).click();
  await expectSelectionOnly();
  await expect(page.getByText(gitSetupMessage)).toHaveCount(0);
  await expect(page.getByText("To-do app has no remote")).toHaveCount(0);

  for (const isRepo of [false, true]) {
    await resetCreate();
    await page.evaluate((isRepo) => window.setFolderInspection(isRepo, null, false, false), isRepo);
    await projectPicker.click();
    await page.getByRole("menuitem", { name: "Open project", exact: true }).click();
    await expectSelectionOnly();
    await expect(page.getByText(gitSetupMessage, { exact: true })).toBeVisible();
    const publishNotice = page.getByText("To-do app has no remote");
    await expect(publishNotice).toHaveCount(0);
    const create = page.locator("section").getByRole("button", { name: "Create", exact: true });
    if (!isRepo) {
      await page.evaluate(() => window.failFolderInitialization(true));
      await create.click();
      await expect(page.getByText(/Couldn't create workspace: Git initialization failed/)).toBeVisible();
      await expect(publishNotice).toHaveCount(0);
      expect((await snapshot(page)).chats).toEqual([]);
      await page.evaluate(() => window.failFolderInitialization(false));
    }
    await create.click();
    await expect.poll(async () => (await snapshot(page)).chats.length).toBe(1);
    expect(await page.evaluate(() => window.folderWorkspaceRequests.filter(({ op }) =>
      op === "git.initInPlace",
    ).length)).toBe(isRepo ? 1 : 2);
    await expect(publishNotice).toBeVisible();
    await expect(page.getByRole("button", { name: "Publish to GitHub", exact: true })).toBeVisible();
    const card = page.locator("[data-above-composer]").filter({ has: publishNotice });
    await expect.poll(() => card.evaluate(node => node.getBoundingClientRect().bottom))
      .toBeLessThan(page.viewportSize().height - 120);
  }
  check("Plain folders and empty Git repositories defer initialization and workspace creation until submission", true);

  await resetCreate();
  await page.evaluate(() => {
    window.setFolderInspection(true);
    const invoke = window.__ZEROS_NATIVE__.invoke;
    window.__ZEROS_NATIVE__.invoke = async (op, params) => {
      const result = await invoke(op, params);
      if (op === "pick_project_folder") return "/fixture/linked-worktree";
      if (op === "workspace_inspect_folder" && params.path === "/fixture/linked-worktree") {
        return { ...result, isWorktree: true, mainRoot: "/fixture/To-do app", branch: "feature/linked" };
      }
      return result;
    };
  });
  await projectPicker.click();
  await page.getByRole("menuitem", { name: "Open project", exact: true }).click();
  await expectSelectionOnly();
  const roots = await page.evaluate(async () => {
    const { loadProjects } = await import("/apps/desktop/src/renderer/state/projects-store.ts");
    return loadProjects().map(({ repoRoot }) => repoRoot);
  });
  expect(roots).toEqual([folder]);
  check("Adding a linked worktree from Create selects its primary repository without adopting the worktree", true);

  for (const action of ["Open GitHub project", "Start from scratch"]) {
    await resetCreate();
    await projectPicker.click();
    await page.getByRole("menuitem", { name: action, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Parent folder", exact: true }).fill("/fixture");
    if (action === "Open GitHub project") {
      await dialog.getByRole("textbox", { name: "Repository URL", exact: true }).fill("https://github.com/example/to-do-app");
      await dialog.getByRole("button", { name: "Clone", exact: false }).click();
    } else {
      await expect(dialog).not.toContainText("your first workspace");
      await dialog.getByRole("textbox", { name: "Project name", exact: true }).fill("To-do app");
      await dialog.getByRole("switch").click();
      await dialog.getByRole("button", { name: "Create", exact: true }).click();
    }
    await expectSelectionOnly();
  }
  check("Cloning or starting a project from the Create picker selects it without creating a workspace", true);

  await resetCreate();
  await page.evaluate(async () => {
    const { upsertProject } = await import("/apps/desktop/src/renderer/state/projects-store.ts");
    const { notifyProjectsChanged } = await import("/apps/desktop/src/renderer/state/use-projects.ts");
    for (let index = 1; index <= 40; index += 1) {
      upsertProject({ repoRoot: `/fixture/Project ${String(index).padStart(2, "0")}`, isGitRepository: true });
    }
    notifyProjectsChanged();
  });
  await projectPicker.click();
  const menu = page.getByRole("menu");
  const rows = menu.locator('[data-slot="dropdown-menu-rows"]');
  const openProject = menu.getByRole("menuitem", { name: "Open project", exact: true });
  await expect(rows.getByRole("menuitem")).toHaveCount(40);
  expect(await rows.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  for (const action of ["Open project", "Open GitHub project", "Start from scratch"]) {
    await expect(menu.getByRole("menuitem", { name: action, exact: true })).toBeInViewport({ ratio: 1 });
  }
  // The rows reach the surface's inner edges, so their scrollbar sits on the
  // border. Headless Chromium hides scrollbars, so its slot is not measured here.
  const inset = await menu.evaluate((node) => {
    const surface = node.getBoundingClientRect();
    const rows = node.querySelector('[data-slot="dropdown-menu-rows"]').getBoundingClientRect();
    return Math.max(Math.abs(rows.left - surface.left - node.clientLeft), Math.abs(surface.right - node.clientLeft - rows.right));
  });
  expect(inset).toBeLessThan(1);
  await openProject.focus();
  await page.keyboard.press("ArrowUp");
  const lastRow = rows.getByRole("menuitem").last();
  await expect(lastRow).toBeFocused();
  await expect(lastRow).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowDown");
  await expect(openProject).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: "Start from scratch", exact: true })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(rows.getByRole("menuitem").first()).toBeFocused();
  await expect(rows.getByRole("menuitem").first()).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(projectPicker).toHaveAttribute("aria-expanded", "false");

  const viewport = page.viewportSize();
  const triggerBottom = (await projectPicker.boundingBox()).y + (await projectPicker.boundingBox()).height;
  await page.setViewportSize({ width: viewport.width, height: Math.ceil(triggerBottom) + 80 });
  await projectPicker.click();
  const scratch = menu.getByRole("menuitem", { name: "Start from scratch", exact: true });
  await scratch.scrollIntoViewIfNeeded();
  await expect(scratch).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await page.setViewportSize(viewport);
  check("A long project list keeps Create's add actions visible and reachable by keyboard", true);
}

export async function runFolderCreateSmoke({ page, check }) {
  await openFixture(page, "create");
  const before = await snapshot(page);
  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  const create = page
    .locator("section")
    .getByRole("button", { name: "Create", exact: true });
  await expect(create).toBeEnabled();
  const model = await page.locator("[data-model-pill-label]").textContent();
  await create.click();
  await expect
    .poll(async () => (await snapshot(page)).chats.length)
    .toBe(before.chats.length + 1);
  const empty = await snapshot(page);
  const emptyChat = empty.fullChats.find(
    (chat) => chat.id === empty.activeChatId,
  );
  expect(emptyChat.folder).toMatch(
    /^\/fixture\/zeros\/workspaces\/to-do-app\/ws_fixture_/,
  );
  expect(emptyChat.folder).not.toBe(before.activeFolder);
  expect(emptyChat.agentId).toBe("claude");
  expect(emptyChat.model).toBeTruthy();
  expect(emptyChat.effort).toBeTruthy();
  expect(empty.page).toBe("workspace");
  expect(empty.pendingAutoSend).toEqual({});
  expect(empty.drafts[emptyChat.id]).toBeUndefined();
  check(
    "Create with no prompt opens a new worktree with the selected chat model",
    true,
  );

  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  await expect(page.getByRole("button", { name: /Create from/ })).toBeVisible();
  await expect(page.locator("[data-dispatcher-mode-switcher]")).toHaveCount(0);
  await expect(page.locator("[data-model-pill-label]")).toHaveText(model);
  await page
    .locator('[contenteditable="true"]')
    .fill("Create a todo list in this folder");
  await create.click();
  await expect
    .poll(async () => (await snapshot(page)).chats.length)
    .toBe(empty.chats.length + 1);
  const sent = await snapshot(page);
  const sentChat = sent.fullChats.find((chat) => chat.id === sent.activeChatId);
  expect(sentChat.id).not.toBe(emptyChat.id);
  expect(sentChat).toMatchObject({
    agentId: emptyChat.agentId,
    model: emptyChat.model,
    effort: emptyChat.effort,
  });
  // The first message waits as the chat's parked turn, not as its draft.
  expect(sent.parked[sentChat.id][0].text).toBe(
    "Create a todo list in this folder",
  );
  expect(sent.drafts[sentChat.id]).toBeUndefined();
  expect(Object.keys(sent.pendingAutoSend)).toEqual([sentChat.id]);
  expect(sentChat.folder).not.toBe(emptyChat.folder);
  expect(sentChat.folder).toMatch(
    /^\/fixture\/zeros\/workspaces\/to-do-app\/ws_fixture_/,
  );
  const ops = await page.evaluate(() =>
    window.folderWorkspaceRequests.map((request) => request.op),
  );
  expect(ops.filter((op) => op === "workspace.create")).toHaveLength(3);
  expect(ops.filter((op) => op === "git.initInPlace")).toHaveLength(1);
  check(
    "Create preserves model, effort and prompt in a new worktree and initializes Git only once",
    true,
  );
  await runCreateSourceSettingsSmoke({ page, check });
}

export async function runCreateSourceSettingsSmoke({ page, check }) {
  await openFixture(page, "create");
  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  const source = page.locator("[data-create-source-trigger]");
  await expect(source).toHaveText("main");
  await page
    .getByRole("button", { name: "Show dashboard", exact: true })
    .click();
  await expect(source).toHaveCount(0);
  const before = await page.evaluate(async () => {
    const { getActiveBridge } =
      await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
    const bridge = getActiveBridge();
    const request = bridge.request.bind(bridge);
    bridge.request = async (...args) => {
      const response = await request(...args);
      if (args[0].op === "git.repoBranchCatalog") {
        response.result.effectiveBase = "feature/local";
        response.result.baseExplicit = true;
      }
      return response;
    };
    const before = window.folderWorkspaceRequests.filter(
      ({ op }) => op === "git.repoBranchCatalog",
    ).length;
    // This transport-only fixture has no BridgeProvider. Publish through the
    // same handler the app shell's persistent DB_CHANGED subscription owns.
    const { triggerGitSettingsChangeForTests } =
      await import("/apps/desktop/src/renderer/shell/use-git-refresh-key.ts");
    triggerGitSettingsChangeForTests();
    return before;
  });
  // Settings changes invalidate closed surfaces without eagerly fetching.
  expect(
    await page.evaluate(
      () =>
        window.folderWorkspaceRequests.filter(
          ({ op }) => op === "git.repoBranchCatalog",
        ).length,
    ),
  ).toBe(before);
  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  await expect(source).toHaveText("feature/local");
  expect(
    await page.evaluate(
      () =>
        window.folderWorkspaceRequests.filter(
          ({ op }) => op === "git.repoBranchCatalog",
        ).length,
    ),
  ).toBeGreaterThan(before);
  check(
    "Create refreshes its default branch after settings change while the picker is unmounted",
    true,
  );
}

export async function runFolderDesignSetupSmoke({ page, check }) {
  await openFixture(page, "workbench");
  const folderRow = page.locator('[data-workspace-id="local:to-do-app"]');
  await expect(folderRow).toHaveCount(1);
  const chats = await page.locator("[data-folder-state]").textContent();
  await page.locator('[data-workbench-tab][aria-label="Design"]').click();
  const empty = page.locator("[data-design-tab-empty]");
  await expect(designEmptyStateIcon(empty, GitBranch)).toBeVisible();
  await expect(empty.getByText("Design needs Git", { exact: true })).toBeVisible();
  await expect(
    empty.getByText("Initialize Git in this folder to start designing.", {
      exact: true,
    }),
  ).toBeVisible();
  const initialize = empty.getByRole("button", {
    name: "Initialize Git",
    exact: true,
  });
  await expect(initialize).toBeVisible();
  await expect(
    empty.getByRole("button", { name: "Publish to GitHub" }),
  ).toHaveCount(0);
  const beforeOps = await page.evaluate(() =>
    window.folderWorkspaceRequests.map((r) => r.op),
  );
  expect(beforeOps).not.toContain("git.initInPlace");
  expect(beforeOps).not.toContain("design.initialize");
  await page.evaluate(() => window.failFolderInitialization(true));
  await initialize.click();
  // One red line under the text, not a filled box, and the button can retry.
  const failure = empty.getByRole("alert");
  await expect(failure).toContainText("Couldn’t initialize Git: Git initialization failed");
  await expect(failure).toHaveAttribute("data-slot", "empty-state-error");
  expect(await failure.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  await expect(initialize).toBeEnabled();
  await page.evaluate(() => window.failFolderInitialization(false));
  await initialize.click();
  await expect(initialize).toHaveCount(0);
  await expect(page.locator("[data-folder-state]")).toHaveText(chats);
  const initRequests = await page.evaluate(() =>
    window.folderWorkspaceRequests.filter((r) => r.op === "git.initInPlace"),
  );
  expect(initRequests).toHaveLength(2);
  expect(initRequests[1].params.repoRoot).toBe(folder);
  await expect(folderRow).toHaveCount(0);
  await page.getByRole("button", { name: "Show folder settings", exact: true }).click();
  await expect(page.getByText("No workspaces yet", { exact: true })).toBeVisible();
  await expect(page.locator("[data-workspace-id]")).toHaveCount(0);
  expect(await page.evaluate(() => window.folderWorkspaceRequests.filter(({ op }) =>
    op === "workspace.create",
  ))).toEqual([]);
  check(
    "Design Git setup retries failure and preserves chats without restoring a Local main workspace",
    true,
  );
}

export async function runFolderAutoSetupSmoke({ page, check }) {
  await openFixture(page, "automatic", false);
  const ops = () =>
    page.evaluate(() => window.folderWorkspaceRequests.map((r) => r.op));
  const dialog = page.getByRole("dialog", {
    name: "Create a workspace?",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText(gitSetupMessage, {
      exact: true,
    }),
  ).toBeVisible();
  await expect(dialog.getByText(folder, { exact: true })).toBeVisible();
  // The only control besides confirm is the opt-in Publish to GitHub switch.
  await expect(dialog.getByRole("switch")).toHaveCount(1);
  await expect(dialog.getByRole("switch", { name: /Publish to GitHub/ })).not.toBeChecked();
  await expect(
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  ).toHaveCount(0);
  expect(await ops()).not.toContain("git.initInPlace");
  expect(await ops()).not.toContain("project.upsert");
  expect(await ops()).not.toContain("workspace.prepareCreate");
  expect((await snapshot(page)).chats).toHaveLength(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await ops()).not.toContain("git.initInPlace");
  expect((await snapshot(page)).chats).toHaveLength(0);
  const open = page.getByRole("button", {
    name: "Open folder fixture",
    exact: true,
  });
  await open.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await ops()).not.toContain("git.initInPlace");
  check(
    "Opening a plain folder asks before setup; closing or Escape leaves the folder untouched",
    true,
  );
  await open.click();
  await confirmFolderSetup(page);
  await expect
    .poll(async () => (await snapshot(page)).activeFolder)
    .toBe("/fixture/zeros/workspaces/to-do-app/ws_fixture_1");
  await expect(
    page.getByRole("dialog", { name: "Choose how to start" }),
  ).toHaveCount(0);
  await expect(
    page.locator('[data-workspace-id="local:to-do-app"]'),
  ).toHaveCount(0);
  expect((await ops()).filter((op) => op === "git.initInPlace")).toHaveLength(
    1,
  );
  expect((await snapshot(page)).chats).toHaveLength(1);
  await page
    .getByRole("button", { name: "Open folder fixture", exact: true })
    .click();
  await expect
    .poll(
      async () => (await ops()).filter((op) => op === "workspace.list").length,
    )
    .toBeGreaterThan(0);
  expect((await ops()).filter((op) => op === "workspace.create")).toHaveLength(
    1,
  );
  expect((await snapshot(page)).chats).toHaveLength(1);
  check(
    "Confirming setup initializes local Git and opens one worktree; reopening reuses it without another prompt",
    true,
  );

  await openCleanPage(page);
  await page.evaluate(() => {
    window.pauseFolderInitialization();
  });
  await open.click();
  await confirmFolderSetup(page);
  await expect
    .poll(
      async () => (await ops()).filter((op) => op === "git.initInPlace").length,
    )
    .toBe(1);
  await open.click();
  expect((await ops()).filter((op) => op === "workspace.create")).toHaveLength(
    0,
  );
  await page.evaluate(() => window.resumeFolderInitialization());
  await expect
    .poll(
      async () =>
        (await ops()).filter((op) => op === "workspace.create").length,
    )
    .toBe(1);
  expect((await ops()).filter((op) => op === "git.initInPlace")).toHaveLength(
    1,
  );
  check(
    "Repeated opens share pending setup and create only one worktree",
    true,
  );

  await openCleanPage(page);
  await page.evaluate(() => window.failFolderInitialization(true));
  await open.click();
  await confirmFolderSetup(page);
  await expect(
    page.getByText("Git initialization failed", { exact: true }),
  ).toBeVisible();
  expect((await snapshot(page)).chats).toHaveLength(0);
  expect(
    (await ops()).filter((op) => op === "workspace.prepareCreate"),
  ).toHaveLength(0);
  await page.evaluate(() => window.failFolderInitialization(false));
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect
    .poll(async () => (await snapshot(page)).activeFolder)
    .toBe("/fixture/zeros/workspaces/to-do-app/ws_fixture_1");
  check(
    "Failed Git setup has a retry and never starts a chat in the original folder",
    true,
  );

  await openCleanPage(page);
  await page.evaluate(() =>
    window.setFolderInspection(true, null, false, false),
  );
  await open.click();
  await confirmFolderSetup(page);
  await expect
    .poll(async () => (await snapshot(page)).activeFolder)
    .toBe("/fixture/zeros/workspaces/to-do-app/ws_fixture_1");
  expect((await ops()).filter((op) => op === "git.initInPlace")).toHaveLength(
    1,
  );
  check(
    "A Git repository with no commits gets an initial commit before its first worktree",
    true,
  );

  await openCleanPage(page);
  await page.evaluate(() => window.setFolderPreparationFails(true));
  await open.click();
  await confirmFolderSetup(page);
  await expect(
    page.getByText(/Couldn't create workspace: Workspace preparation failed/),
  ).toBeVisible();
  expect((await snapshot(page)).chats).toHaveLength(0);
  expect((await snapshot(page)).page).toBe("repo");
  expect((await ops()).filter((op) => op === "workspace.create")).toHaveLength(
    0,
  );
  await page.evaluate(() => window.setFolderPreparationFails(false));
  await open.click();
  await expect
    .poll(async () => (await snapshot(page)).activeFolder)
    .toBe("/fixture/zeros/workspaces/to-do-app/ws_fixture_1");
  expect((await ops()).filter((op) => op === "git.initInPlace")).toHaveLength(
    1,
  );
  check(
    "Worktree preparation failure keeps the repository available and retries without reinitializing Git",
    true,
  );
  await openCleanPage(page);
  await page.evaluate(() => window.setFolderCreationFails(true));
  await open.click();
  await confirmFolderSetup(page);
  await expect(
    page.getByText(/Couldn't create workspace: Workspace creation failed/),
  ).toBeVisible();
  await expect.poll(async () => (await snapshot(page)).chats.length).toBe(0);
  await expect(
    page.locator('[data-workspace-id="local:to-do-app"]'),
  ).toHaveCount(0);
  await expect.poll(async () => (await snapshot(page)).page).toBe("repo");
  check(
    "Failed worktree creation removes its provisional chat without falling back to the original folder",
    true,
  );

  await openCleanPage(page);
  await page.evaluate(() => window.setFolderInspection(false, null, true));
  await open.click();
  await expect(
    page.getByText("Folder temporarily unavailable", { exact: true }),
  ).toBeVisible();
  expect((await ops()).filter((op) => op === "git.initInPlace")).toHaveLength(
    0,
  );
  expect((await snapshot(page)).chats).toHaveLength(0);
  check(
    "Inspection errors never initialize Git or create a workspace on a guess",
    true,
  );
}

export async function runStartFromScratchSmoke({ page, check }) {
  await openCleanPage(page, `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-folder-workspace.html?scratch`);
  const start = page.getByRole("button", { name: "Start from scratch Start a fresh repo", exact: true });
  await expect(start.locator("svg.lucide-plus")).toBeVisible();
  await start.click();
  const dialog = page.getByRole("dialog", { name: "Create project", exact: true });
  await expect(dialog.getByText("Template", { exact: true })).toHaveCount(0);
  await expect(dialog.locator("kbd")).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Project name", exact: true }).fill("To-do app");
  await dialog.getByRole("textbox", { name: "Parent folder", exact: true }).fill("/fixture");
  await dialog.getByRole("switch").click();
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  // The new repository becomes Create's choice; the start banners give way to
  // the plain Create page, where the task is written before any workspace.
  await expect(page.getByRole("button", { name: "Choose project", exact: true })).toContainText("To-do app");
  await expect(page.locator("[data-create-start-banners]")).toHaveCount(0);
  const requests = await page.evaluate(() => window.folderWorkspaceRequests);
  expect(requests.filter(r => r.op === "workspace_init_repo")).toHaveLength(1);
  expect(requests.find(r => r.op === "workspace_init_repo").params).toMatchObject({ name: "To-do app", parentFolder: "/fixture", template: "empty" });
  expect(requests.filter(r => r.op === "git.initInPlace")).toHaveLength(0);
  expect(requests.filter(r => r.op === "workspace.create")).toHaveLength(0);
  check("Start from scratch uses a plus icon and simplified dialog, initializes Git and chooses the new repository on the Create page", true);
}
