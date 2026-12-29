import { expect } from "@playwright/test";
import { runCreateDraftsSmoke, runCreateDraftIndicatorSmoke, runCreateLinkedDirectoriesSmoke } from "./ui-smoke-create-drafts.mjs";
import { runCreateReferenceSafetySmoke } from "./ui-smoke-composer-suggestions.mjs";

const unbuiltComputer = () => ({ repositories: null });
const workspaceFixture = (overrides = {}) => ({
  id: "88888888-8888-4888-8888-888888888888",
  organizationId: "11111111-1111-4111-8111-111111111111",
  creatorUserId: "11111111-1111-4111-8111-111111111111",
  name: "Existing cloud workspace",
  repository: "example/project", branch: "workspace/topic", baseBranch: "main",
  state: "stopped", errorCode: null, version: 2,
  createdAt: "2026-10-21T10:00:00Z", updatedAt: "2026-10-21T10:00:00Z",
  capabilities: { design: false, browser: false, simulators: false,
    terminal: true, files: true, git: true, agents: ["codex", "claude", "cursor"] },
  ...overrides,
});

async function expectContextControlsInOneRow(page) {
  const [context, project, source] = await Promise.all([
    page.locator("[data-dispatcher-context]").boundingBox(),
    page
      .getByRole("button", { name: "Choose project", exact: true })
      .boundingBox(),
    page.locator("[data-create-source-trigger]").boundingBox(),
  ]);
  for (const control of [project, source]) {
    expect(control).not.toBeNull();
    expect(
      Math.abs(
        control.y + control.height / 2 - (project.y + project.height / 2),
      ),
    ).toBeLessThanOrEqual(1);
    expect(control.x).toBeGreaterThanOrEqual(context.x);
    expect(control.x + control.width).toBeLessThanOrEqual(
      context.x + context.width,
    );
  }
  expect(project.x + project.width).toBeLessThanOrEqual(source.x);
  await expect(page.locator("[data-dispatcher-mode-switcher]")).toHaveCount(0);
}

/** Real Create page, menus, editor and create requests; only transport is fake. */
export async function runCreateComposerSmoke({ page, check, harnessBase }) {
  // Organization Create depends on its Cloud Computer, not a Local checkout.
  // Mock the read at the transport boundary; production validates its schema.
  await page.route(/^https:\/\/api\.example\.test\/v1\/cloud-v2\/organizations\/[^/]+\/computer\/repositories(?:\?|$)/, route => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ json: unbuiltComputer() });
  });
  await page.goto(`${harnessBase}/harness-folder-workspace.html?create&cloud-enabled&feature-off=unified-workspaces`);
  await page
    .getByRole("button", { name: "Open folder fixture", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Initialize git and create", exact: true })
    .click();
  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  // A cloud-only repository in another organization must never become a
  // Local branch-picker input, even though the global runtime catalog knows it.
  await page.evaluate(async workspace => {
    const { acceptCloudWorkspaceDocument } = await import("/apps/desktop/src/renderer/state/cloud-workspace-catalog.ts");
    const { cloudV2Document } = await import("/apps/desktop/src/renderer/platform/cloud-v2.ts");
    const { notifyProjectsChanged } = await import("/apps/desktop/src/renderer/state/use-projects.ts");
    acceptCloudWorkspaceDocument(cloudV2Document(workspace));
    notifyProjectsChanged();
  }, workspaceFixture({ id: "77777777-7777-4777-8777-777777777777",
    organizationId: "33333333-3333-4333-8333-333333333333", name: "Cloud only",
    repository: "example/organization-only" }));
  const card = page.locator("[data-dispatcher-composer]");
  const source = page.locator("[data-create-source-trigger]");
  const editor = card.locator(".composer-pm");
  await expect(
    card.getByRole("button", { name: "Create", exact: true }),
  ).toBeEnabled();
  await expect(source).toHaveText("main");
  await expect(card).toHaveCSS("height", "106px");
  await expect(card).toHaveCSS("border-radius", "18px");
  const contextBox = await page
    .locator("[data-dispatcher-context]")
    .boundingBox();
  const cardBox = await card.boundingBox();
  expect(contextBox.y + contextBox.height).toBeLessThan(cardBox.y);
  await expectContextControlsInOneRow(page);
  const location = page.getByRole("button", { name: "Workspace location", exact: true });
  await expect(location).toHaveCount(0);
  await editor.fill("Keep my draft when switching organizations");
  await page.evaluate(() => window.setCreateOrganization("organization"));
  await expect(location).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeDisabled();
  const buildRequired = page.getByRole("status").filter({ hasText: "Build your Cloud Computer first." });
  await expect(buildRequired).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Cloud Computer settings", exact: true })).toBeVisible();
  await page.screenshot({ path: ".context/cloud-create-ui.png" });
  await page.evaluate(() => window.setCreateOrganization("other"));
  await expect(location).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeDisabled();
  await expect(buildRequired).toBeVisible();
  await page.evaluate(() => window.setCreateOrganization("personal"));
  await expect(page.getByRole("status").filter({ hasText: "Cloud" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
  await expect(editor).toHaveText("Keep my draft when switching organizations");
  await page.evaluate(() => window.setCreateOrganization("organization"));
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeDisabled();
  await page.evaluate(() => window.setCreateOrganization("sign-out"));
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
  await expect(editor).toHaveText("Keep my draft when switching organizations");
  await page.evaluate(() => window.setCreateOrganization("organization"));
  await expect(card.getByRole("button", { name: "Create", exact: true })).toBeDisabled();
  await page.evaluate(() => window.setCreateOrganization("personal"));
  await editor.fill("");
  await page.locator("[data-folder-workspace-surface]").screenshot({ path: ".context/personal-create-ui.png" });
  check("Personal stays local, organizations require Cloud without a Local fallback, and composer drafts survive", true);
  await expect(
    card.getByRole("button", { name: "Choose project" }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Choose project", exact: true })
    .click();
  for (const name of [
    "To-do app",
    "Open project",
    "Open GitHub project",
    "Start from scratch",
  ]) {
    await expect(
      page.getByRole("menuitem", { name, exact: true }),
    ).toBeVisible();
  }
  await expect(page.getByRole("menuitem",{name:"organization-only",exact:true})).toHaveCount(0);
  await expect(page.getByText("Open a local checkout of this repository to create a Local workspace.",{exact:true})).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  check(
    "Create puts project/source context above a 106px composer with 18px corners and one project menu",
    true,
  );

  await page.evaluate(() =>
    window.setFolderGitState(true, "https://github.com/example/project.git"),
  );
  await expect(source).toHaveAttribute(
    "aria-label",
    "Create from GitHub branch: main",
  );
  await source.click();
  const dialog = page.getByRole("dialog", {
    name: "Create from source",
    exact: true,
  });
  await expect(
    dialog.getByRole("tab", { name: "GitHub branches", exact: true }),
  ).toHaveAttribute("data-state", "active");
  await dialog.getByRole("tab", { name: "Issues", exact: true }).click();
  await dialog.getByRole("searchbox", { name: "Search sources" }).fill("safari");
  await dialog.getByRole("button", { name: /^#128 · / }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card.locator("[data-attachment-pill]")).toHaveText("issue-128.md");
  await expect(editor).toContainText("Work on issue #128");
  await expect(editor).toBeFocused();
  await expect(source).toHaveAttribute("aria-label", "Create from GitHub branch: main");
  await editor.fill("");
  check("An issue goes into the message and leaves the branch as it was", true);
  await source.click();
  await dialog.getByRole("tab", { name: "GitHub branches", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "main Default", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await dialog
    .getByRole("tab", { name: "Local branches", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "feature/local", exact: true })
    .click();
  await expect(source).toHaveAttribute(
    "aria-label",
    "Create from local branch: feature/local",
  );
  await expect(
    page.getByRole("button", { name: "Clear base", exact: true }),
  ).toHaveCount(0);
  await card.getByRole("button", { name: "Create", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.folderWorkspaceRequests
            .filter((r) => r.op === "workspace.create")
            .at(-1)?.params.baseBranch,
      ),
    )
    .toBe("refs/heads/feature/local");

  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  await source.click();
  await dialog
    .getByRole("tab", { name: "GitHub branches", exact: true })
    .click();
  await dialog
    .getByRole("searchbox", { name: "Search sources" })
    .fill("REMOTE");
  await expect(
    dialog.getByRole("button", { name: "main Default", exact: true }),
  ).toHaveCount(0);
  await dialog
    .getByRole("button", { name: "feature/remote origin", exact: true })
    .click();
  await expect(source).toHaveAttribute(
    "aria-label",
    "Create from GitHub branch: feature/remote",
  );
  await card.getByRole("button", { name: "Create", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.folderWorkspaceRequests
            .filter((r) => r.op === "workspace.create")
            .at(-1)?.params.baseBranch,
      ),
    )
    .toBe("refs/remotes/origin/feature/remote");
  check(
    "local and GitHub picks submit distinct full refs, and the selected branch has no clear icon",
    true,
  );

  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  await source.click();
  await page.evaluate(() => window.pauseFolderPrRead());
  await dialog.getByRole("tab", { name: "Pull requests", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Loading sources…");
  await dialog
    .getByRole("tab", { name: "Local branches", exact: true })
    .click();
  await expect(
    dialog.getByRole("button", { name: "feature/local", exact: true }),
  ).toBeVisible();
  await dialog.getByRole("tab", { name: "Pull requests", exact: true }).click();
  await dialog.evaluate(node => {
    window.sourceReadAlerts = [];
    window.sourceReadObserver = new MutationObserver(records => {
      for (const record of records) for (const added of record.addedNodes) {
        if (added instanceof Element && (added.matches('[role="alert"]') || added.querySelector('[role="alert"]')))
          window.sourceReadAlerts.push(added.textContent);
      }
    });
    window.sourceReadObserver.observe(node, { childList: true, subtree: true });
  });
  await page.evaluate(() =>
    window.releaseFolderPrRead("GitHub is temporarily unavailable"),
  );
  await expect(dialog.getByRole("button", { name: /#42 · Improve the project picker/ })).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  expect(await page.evaluate(() => {
    window.sourceReadObserver.disconnect();
    return window.sourceReadAlerts;
  })).toEqual([]);
  check("a transient GitHub source read retries without an error flash or manual retry", true);
  await dialog
    .getByRole("button", { name: /#42 · Improve the project picker/ })
    .click();
  await expect(source).toHaveText("#42 · Improve the project picker");
  await page.setViewportSize({ width: 780, height: 600 });
  await expectContextControlsInOneRow(page);
  await page.setViewportSize({ width: 1100, height: 780 });
  await card.getByRole("button", { name: "Create", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.folderWorkspaceRequests
            .filter((r) => r.op === "workspace.create")
            .at(-1)?.params,
      ),
    )
    .toMatchObject({
      baseBranch: "refs/pull/42/head",
      basePullRequest: {
        number: 42,
        remote: "origin",
        headSha: "a".repeat(40),
        targetBranch: "main",
      },
    });
  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  await source.click();
  await dialog
    .getByRole("tab", { name: "GitHub branches", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "main Default", exact: true })
    .click();
  await card.getByRole("button", { name: "Create", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.folderWorkspaceRequests
            .filter((r) => r.op === "workspace.create")
            .at(-1)?.params.baseBranch ?? null,
      ),
    )
    .toBeNull();
  check(
    "pull requests show their number/title, and reselecting the default restores fresh-default creation",
    true,
  );

  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  await editor.fill(
    Array.from({ length: 30 }, (_, i) => `Line ${i}`).join("\n"),
  );
  expect(await editor.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(
    true,
  );
  await expect(editor).toHaveCSS("max-height", "200px");
  await expect(
    card.getByRole("button", { name: "Create", exact: true }),
  ).toBeVisible();
  await editor.fill("");
  await expect(card).toHaveCSS("height", "106px");
  await page.setViewportSize({ width: 780, height: 600 });
  await expectContextControlsInOneRow(page);
  await source.click();
  const popup = await dialog.boundingBox();
  expect(popup.x).toBeGreaterThanOrEqual(0);
  expect(popup.x + popup.width).toBeLessThanOrEqual(780);
  // Dismiss only once the popover owns focus; an earlier key can reach the
  // page before its dismissable layer is listening.
  await expect(dialog.getByRole("searchbox", { name: "Search sources" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(source).toBeFocused();
  check(
    "long drafts scroll, compact geometry restores after clearing, and keyboard dismissal returns focus",
    true,
  );
  check(
    "project and branch/PR share one row at normal and narrow window widths without a Code/Design toggle",
    true,
  );
  await runCloudCreateOwnerSmoke({ page, check, harnessBase });
  await runCreateDraftsSmoke({ page, check, harnessBase });
  await runCreateReferenceSafetySmoke({ page, check, harnessBase });
  await runCreateDraftIndicatorSmoke({ page, check, harnessBase });
  await runCreateLinkedDirectoriesSmoke({ page, check, harnessBase });
  await runCreatePlacementSmoke({ page, check, harnessBase });
}

/** unified-workspaces (on in dev): the This Mac / Cloud control, not the
 * selected owner, decides placement; a blocked cloud side speaks in the tray. */
export async function runCreatePlacementSmoke({ page, check, harnessBase }) {
  const computer = /^https:\/\/api\.example\.test\/v1\/cloud-v2\/organizations\/[^/]+\/computer\/repositories(?:\?|$)/;
  await page.route(computer, route => route.fulfill({ json: unbuiltComputer() }));
  await page.goto(`${harnessBase}/harness-folder-workspace.html?create&cloud-enabled`);
  await page.getByRole("button", { name: "Open folder fixture", exact: true }).click();
  await page.getByRole("button", { name: "Initialize git and create", exact: true }).click();
  await page.getByRole("button", { name: "Show Create", exact: true }).click();
  await page.evaluate(() => window.setCreateOrganization("personal"));
  const card = page.locator("[data-dispatcher-composer]");
  const editor = card.locator(".composer-pm");
  const create = card.getByRole("button", { name: "Create", exact: true });
  const placement = page.getByRole("tablist", { name: "Where the workspace runs", exact: true });
  const mac = placement.getByRole("tab", { name: "This Mac", exact: true });
  const cloudTab = placement.getByRole("tab", { name: "Cloud", exact: true });
  const draft = "Keep my draft when switching organizations";
  await mac.click();
  await expect(mac).toHaveAttribute("aria-selected", "true");
  await editor.fill(draft);
  await page.evaluate(() => window.setCreateOrganization("organization"));
  await expect(mac).toHaveAttribute("aria-selected", "true");
  await expect(mac).toHaveAttribute("data-state", "active");
  await expect(create).toBeEnabled();
  await expect(editor).toHaveText(draft);
  // The tray grows downward only: neither the control nor the card moves.
  const placementBefore = await placement.boundingBox();
  const cardBefore = await card.boundingBox();
  await cloudTab.click();
  await expect(page.locator("[data-composer-tray]")).toBeVisible();
  expect(await placement.boundingBox()).toEqual(placementBefore);
  expect(await card.boundingBox()).toEqual(cardBefore);
  await expect(cloudTab).toHaveAttribute("data-state", "active");
  await expect(cloudTab).toHaveAttribute("aria-selected", "true");
  await expect(create).toBeDisabled();
  const tray = page.locator("[data-composer-tray]");
  await expect(tray.getByRole("status").filter({ hasText: "Build your Cloud Computer first." })).toBeVisible();
  await expect(tray.getByRole("button", { name: "Open Cloud Computer settings", exact: true })).toBeVisible();
  await expect(editor).toHaveText(draft);
  const context = await page.locator("[data-dispatcher-context]").boundingBox();
  const trayBox = await tray.boundingBox();
  expect(context.y + context.height).toBeLessThan(trayBox.y);
  await page.screenshot({ path: ".context/cloud-create-ui.png" });
  await mac.click();
  await expect(create).toBeEnabled();
  await expect(editor).toHaveText(draft);
  await expect(tray).toHaveCount(0);
  // A This Mac draft belongs to the device, so the rail's Create shows it under an organization.
  const rail = page.locator("[data-app-rail]");
  const sidebarCreate = rail.getByRole("button", { name: "Create workspace", exact: true });
  await rail.getByRole("button", { name: "Home", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(sidebarCreate.locator("[data-composer-draft]")).toBeVisible();
  await sidebarCreate.click();
  // Earlier sections registered more projects; return to the draft's own.
  await page.getByRole("button", { name: "Choose project", exact: true }).click();
  await page.getByRole("menuitem", { name: "To-do app", exact: true }).click();
  await expect(editor).toHaveText(draft);
  for (const owner of ["other", "sign-out", "personal"]) {
    await page.evaluate(next => window.setCreateOrganization(next), owner);
    await expect(mac).toHaveAttribute("aria-selected", "true");
    await expect(create).toBeEnabled();
    await expect(editor).toHaveText(draft);
  }
  await editor.fill("");
  await page.unroute(computer);
  check("Create keeps its This Mac / Cloud choice across owners, explains a blocked cloud side in the tray, and drafts follow the flip", true);
}

/** A delayed real create response must not retarget the newly selected owner. */
export async function runCloudCreateOwnerSmoke({ page, check, harnessBase }) {
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const existing = workspaceFixture();
  const created = workspaceFixture({ id: "44444444-4444-4444-8444-444444444444",
    name: "Created in Organization 1", state: "running" });
  let releaseCreate;
  const createGate = new Promise(resolve => { releaseCreate = resolve; });
  const creates = [];
  await page.route("https://api.example.test/**", async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname.endsWith("/agent-connections")) return route.fulfill({
      json: { credentials: [], connections: [{ provider: "claude", revision: 1, credentialId: null,
        models: [], allModels: true, connected: true }] },
    });
    if (pathname === `/v1/cloud-v2/organizations/${organizationId}/computer/repositories` && request.method() === "GET") {
      await route.fulfill({ json: { repositories: [{ repository: "example/project", defaultBranch: "master" }] } });
    } else if (pathname === "/v1/cloud-v2/workspaces" && request.method() === "GET") {
      const owner = new URL(request.url()).searchParams.get("organizationId");
      await route.fulfill({ json: { workspaces: owner === organizationId ? [existing] : [] } });
    } else if (pathname === `/v1/cloud-v2/workspaces/${existing.id}` && request.method() === "GET") {
      await route.fulfill({ json: { workspace: existing } });
    } else if (pathname === `/v1/cloud-v2/workspaces/${created.id}` && request.method() === "GET") {
      await route.fulfill({ json: { workspace: created } });
    } else if (pathname === "/v1/cloud-v2/workspaces" && request.method() === "POST") {
      creates.push({ pathname, body: request.postDataJSON(), idempotencyKey: request.headers()["idempotency-key"] });
      await createGate;
      await route.fulfill({ status: 201, json: { workspace: created } });
    } else {
      await route.fulfill({ status: 503, json: { error: { code: "fixture_unavailable", message: "Fixture unavailable" } } });
    }
  });
  try {
    await page.setViewportSize({ width: 1100, height: 780 });
    await page.goto(`${harnessBase}/harness-folder-workspace.html?create&cloud-enabled&feature-off=unified-workspaces`);
    await page.getByRole("button", { name: "Open folder fixture", exact: true }).click();
    await page.getByRole("button", { name: "Initialize git and create", exact: true }).click();
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await page.evaluate(async workspace => {
      const { acceptCloudWorkspaceDocument } = await import("/apps/desktop/src/renderer/state/cloud-workspace-catalog.ts");
      const { cloudV2Document } = await import("/apps/desktop/src/renderer/platform/cloud-v2.ts");
      const { notifyProjectsChanged } = await import("/apps/desktop/src/renderer/state/use-projects.ts");
      acceptCloudWorkspaceDocument(cloudV2Document(workspace));
      notifyProjectsChanged();
      window.setFolderGitState(true, "https://github.com/example/project.git");
      window.setCreateOrganization("organization");
    }, existing);
    const card = page.locator("[data-dispatcher-composer]");
    const editor = card.locator(".composer-pm");
    const location = page.getByRole("button", { name: "Workspace location", exact: true });
    await expect(location).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
    await expect(page.locator("[data-create-source-trigger]")).toHaveText("master");
    await editor.fill("Preserve this prompt while creation finishes");
    await card.getByRole("button", { name: "Create", exact: true }).click();
    await expect.poll(() => creates.length).toBe(1);
    const submit = card.locator("[data-create-submit]");
    const original = await editor.elementHandle();
    const rail = page.locator("[data-app-rail]");
    await rail.getByRole("button", { name: "Create workspace", exact: true }).click();
    await expect(submit).toBeDisabled();
    await page.keyboard.press("Meta+n");
    await expect(submit).toBeDisabled();
    expect(await original.evaluate(node => node.isConnected)).toBe(true);
    await editor.press("Enter");
    expect(creates).toHaveLength(1);
    check("The sidebar + and ⌘N keep the pending Cloud creation and its disabled submit button", true);
    expect(creates[0].pathname).toBe("/v1/cloud-v2/workspaces");
    expect(creates[0].body).toMatchObject({ organizationId, repository: "example/project" });
    expect(creates[0].body).not.toHaveProperty("baseBranch");
    expect(creates[0].idempotencyKey).toMatch(/^[a-f0-9-]{36}$/);
    await page.evaluate(() => window.setCreateOrganization("personal"));
    releaseCreate();
    await expect(card.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
    await expect(location).toHaveCount(0);
    await expect(editor).toBeEmpty();
    await expect(page.getByText("Cloud workspace created in Organization 1", { exact: true })).toBeVisible();
    await page.evaluate(() => window.setCreateOrganization("organization"));
    await expect(editor).toHaveText("Preserve this prompt while creation finishes");
    check("A late Cloud creation stays in its original organization and preserves that organization's Create draft", true);
  } finally {
    releaseCreate();
    await page.unrouteAll({ behavior: "wait" });
  }
}

/** Create closes for Home while its Cloud request is unanswered. The draft's next page waits for that request. */
export async function runCloudCreateReturnSmoke({ page, check, harnessBase }) {
  const organizationId = "11111111-1111-4111-8111-111111111111", listed = ["example/project", "example/second"];
  const answers = [], creates = [], made = [];
  await page.route("https://api.example.test/**", async route => {
    const request = route.request(), { pathname } = new URL(request.url());
    if (pathname.endsWith("/computer/repositories"))
      return route.fulfill({ json: { repositories: listed.map(repository => ({ repository, defaultBranch: "main" })) } });
    if (pathname.endsWith("/agent-connections"))
      return route.fulfill({ json: { credentials: [], connections: [{ provider: "claude", revision: 1, credentialId: null, models: [], allModels: true, connected: true }] } });
    if (pathname === "/v1/cloud-v2/workspaces" && request.method() === "GET") return route.fulfill({ json: { workspaces: made } });
    if (pathname === "/v1/cloud-v2/workspaces" && request.method() === "POST") {
      creates.push({ body: request.postDataJSON(), key: request.headers()["idempotency-key"] });
      const answer = await new Promise(resolve => answers.push(resolve));
      if (answer.json.workspace) made.push(answer.json.workspace);
      return route.fulfill(answer);
    }
    const workspace = made.find(row => pathname === `/v1/cloud-v2/workspaces/${row.id}`);
    if (workspace) return route.fulfill({ json: { workspace } });
    return route.fulfill({ status: 503, json: { error: { code: "fixture_unavailable", message: "Fixture unavailable" } } });
  });
  const created = (id, repository) => ({ status: 201, json: { workspace: workspaceFixture({ id, repository, name: repository, state: "creating" }) } });
  const app = () => page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
    const { usePendingWorkspacesStore } = await import("/apps/desktop/src/renderer/state/pending-workspaces.ts");
    const state = useWorkspaceStore.getState(), chats = state.chats.filter(chat => chat.folder.startsWith("cloud://"));
    return { page: state.activePage, chats: chats.map(chat => chat.folder.split("/").at(-1)), prompts: chats.flatMap(chat => (state.parkedTurns[chat.id] ?? []).map(turn => JSON.stringify(turn))),
      pending: usePendingWorkspacesStore.getState().creates.filter(row => row.placement === "cloud").length };
  });
  try {
    await page.setViewportSize({ width: 1100, height: 780 });
    await page.goto(`${harnessBase}/harness-folder-workspace.html?create&cloud-enabled`);
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await page.evaluate(() => window.setCreateOrganization("organization"));
    const card = page.locator("[data-dispatcher-composer]"), editor = card.locator(".composer-pm");
    const cloud = page.getByRole("tab", { name: "Cloud", exact: true }), mac = page.getByRole("tab", { name: "This Mac", exact: true });
    const create = card.getByRole("button", { name: "Create", exact: true }), submit = card.locator("[data-create-submit]"), waiting = submit.filter({ hasNotText: "Create" });
    const project = page.getByRole("button", { name: "Choose project", exact: true }), rail = page.locator("[data-app-rail]");
    const choose = async name => { await project.click(); await page.getByRole("menuitem", { name, exact: true }).click(); await expect(project).toHaveText(name); };
    const homeAndBack = async () => {
      await rail.getByRole("button", { name: "Home", exact: true }).click();
      await expect(card).toHaveCount(0);
      await rail.getByRole("button", { name: "Create workspace", exact: true }).click();
      if (await cloud.getAttribute("aria-selected") !== "true") await cloud.click();
      await expect(project).toHaveText(/example\//);
    };
    const prompt = "Repair the checkout page";
    await cloud.click();
    await choose("example/project");
    await expect(create).toBeEnabled();
    await editor.fill(prompt);
    await create.click();
    await expect.poll(() => creates.length).toBe(1);

    await homeAndBack();
    await expect(editor).toHaveText(prompt);
    await page.screenshot({ path: ".context/cloud-create-return-pending.png" });
    await submit.click({ force: true });
    await editor.press("Enter");
    await page.waitForTimeout(150);
    expect(creates).toHaveLength(1);
    await expect(waiting).toBeDisabled();
    expect(await app()).toMatchObject({ chats: [], pending: 1 });
    check("Home and back keeps a Cloud Create waiting: the same draft can't be sent a second time by button or Enter", true);

    // Another project, and this Mac, are nobody else's request.
    await choose("example/second");
    await expect(editor).toBeEmpty();
    await expect(create).toBeEnabled();
    await mac.click();
    await expect(waiting).toHaveCount(0);
    await expect(editor).toBeEmpty();
    await cloud.click();
    await choose("example/project");
    await expect(waiting).toBeDisabled();
    await expect(editor).toHaveText(prompt);

    // No answer says whether it was created: the retry names the same request.
    answers[0]({ status: 503, json: { error: { code: "unavailable", message: "Zeros is unavailable" } } });
    await expect(create).toBeEnabled();
    await expect(page.getByText("Couldn't confirm cloud workspace creation", { exact: true })).toHaveCount(1);
    await expect(editor).toHaveText(prompt);
    await homeAndBack();
    await create.click();
    await expect.poll(() => creates.length).toBe(2);
    expect(creates[1]).toEqual(creates[0]);
    await homeAndBack();
    answers[1](created("44444444-4444-4444-8444-444444444441", "example/project"));
    await expect(card).toHaveCount(0);
    const first = await app();
    expect(first).toMatchObject({ page: "workspace", chats: ["44444444-4444-4444-8444-444444444441"], pending: 0 });
    expect(first.prompts.filter(text => text.includes(prompt))).toHaveLength(1);
    check("An unconfirmed Cloud Create is retried as the same request and hands its prompt over once", true);

    // A new Create is a new request. Its answer stays out of another project and leaves newer words.
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    if (await cloud.getAttribute("aria-selected") !== "true") await cloud.click();
    await choose("example/project");
    await expect(editor).toBeEmpty();
    await editor.fill("Write the release notes");
    await create.click();
    await expect.poll(() => creates.length).toBe(3);
    expect(creates[2].key).not.toBe(creates[0].key);
    await homeAndBack();
    await choose("example/project");
    await editor.fill("Write the release notes, shorter");
    await choose("example/second");
    await editor.fill("Something else");
    answers[2](created("44444444-4444-4444-8444-444444444442", "example/project"));
    await expect.poll(async () => (await app()).chats.length).toBe(2);
    await expect(editor).toHaveText("Something else");
    await choose("example/project");
    await expect(editor).toHaveText("Write the release notes, shorter");
    await expect(create).toBeEnabled();
    expect(creates).toHaveLength(3);
    check("A late Cloud Create stays out of another project's draft and keeps newer words", true);
    await editor.fill("");

    // The older layout has no place to choose: an organization's Create is always Cloud.
    await page.goto(`${harnessBase}/harness-folder-workspace.html?create&cloud-enabled&feature-off=unified-workspaces`);
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await page.evaluate(() => window.setCreateOrganization("organization"));
    await expect(cloud).toHaveCount(0);
    await choose("example/project");
    await expect(create).toBeEnabled();
    await editor.fill("Update the sign-in page");
    await create.click();
    await expect.poll(() => creates.length).toBe(4);
    await rail.getByRole("button", { name: "Home", exact: true }).click();
    await expect(card).toHaveCount(0);
    await rail.getByRole("button", { name: "Create workspace", exact: true }).click();
    await expect(project).toHaveText("example/project");
    await expect(editor).toHaveText("Update the sign-in page");
    await submit.click({ force: true });
    await editor.press("Enter");
    await page.waitForTimeout(150);
    expect(creates).toHaveLength(4);
    await expect(waiting).toBeDisabled();
    expect(await app()).toMatchObject({ chats: [], pending: 1 });
    answers[3](created("44444444-4444-4444-8444-444444444443", "example/project"));
    await expect(card).toHaveCount(0);
    const older = await app();
    expect(older).toMatchObject({ page: "workspace", chats: ["44444444-4444-4444-8444-444444444443"], pending: 0 });
    expect(older.prompts.filter(text => text.includes("Update the sign-in page"))).toHaveLength(1);
    check("The older layout keeps the same Cloud Create waiting and hands its prompt over once", true);
  } finally {
    for (const answer of answers) answer({ status: 503, json: { error: { code: "unavailable", message: "Fixture ended" } } });
    await page.unrouteAll({ behavior: "wait" });
  }
}

/** A Cloud Create that nobody answered keeps its branches for the retry, and Create shows what was sent. */
export async function runCloudCreateBranchesSmoke({ page, check, harnessBase }) {
  const several = "33333333-3333-4333-8333-333333333331";
  const repositories = ["example/project", "example/second"];
  const creates = [], answers = [];
  let projects = false;
  await page.route("https://api.example.test/**", async route => {
    const request = route.request(), { pathname } = new URL(request.url());
    if (pathname.endsWith("/computer/repositories"))
      return route.fulfill({ json: { repositories: repositories.map(repository => ({ repository, defaultBranch: "main" })) } });
    if (pathname.endsWith("/github/connections"))
      return route.fulfill(projects ? { json: { organization: [], personal: [], solo: false } } : { status: 404, json: { error: { code: "not_found", message: "Not found" } } });
    if (projects && pathname.endsWith("/cloud-projects")) return route.fulfill({ json: { personalAllowed: false, canCreateOrganization: false, limits: { personal: 1, repositories: 10 },
      projects: [{ id: several, name: "Shop", level: "organization", ownerUserId: null, canEdit: false, readyCopy: "ready", repositories: repositories.map((repository, position) =>
        ({ repository, repositoryId: String(position + 1), connectionId: null, defaultBranch: "main", setup: null, setupScript: null, position })) }] } });
    if (pathname.endsWith("/agent-connections"))
      return route.fulfill({ json: { credentials: [], connections: [{ provider: "claude", revision: 1, credentialId: null, models: [], allModels: true, connected: true }] } });
    if (pathname === "/v1/cloud-v2/workspaces" && request.method() === "GET") return route.fulfill({ json: { workspaces: [] } });
    if (pathname === "/v1/cloud-v2/workspaces" && request.method() === "POST") {
      creates.push({ body: request.postDataJSON(), key: request.headers()["idempotency-key"] });
      return route.fulfill(await new Promise(resolve => answers.push(resolve)));
    }
    return route.fulfill({ status: 503, json: { error: { code: "fixture_unavailable", message: "Fixture unavailable" } } });
  });
  const refuse = (status, code) => answers.at(-1)({ status, json: { error: { code, message: "Fixture answer" } } });
  const card = page.locator("[data-dispatcher-composer]"), editor = card.locator(".composer-pm"), rail = page.locator("[data-app-rail]");
  const cloud = page.getByRole("tab", { name: "Cloud", exact: true }), project = page.getByRole("button", { name: "Choose project", exact: true });
  const create = card.getByRole("button", { name: "Create", exact: true }), submit = card.locator("[data-create-submit]");
  const source = page.locator("[data-create-source-trigger]"), target = page.locator("[data-create-target-trigger]"), repos = page.getByRole("button", { name: "2 repositories", exact: true });
  const pickSource = async name => {
    await source.click();
    const picker = page.getByRole("dialog", { name: "Create from source", exact: true });
    await picker.getByRole("tab", { name: "Branches", exact: true }).click();
    await picker.getByRole("button", { name: new RegExp(`^${name}`) }).click();
  };
  const pickTarget = async name => { await target.click(); await page.getByRole("option", { name }).click(); };
  const showsBranches = async (from, into) => {
    await expect(source).toContainText(from);
    await expect(target).toHaveAccessibleName(`Merge into ${into}`);
  };
  const section = page.locator("[data-create-section-trigger]");
  const pickSection = async name => { await section.click(); await page.getByRole("menuitemradio", { name, exact: true }).click(); };
  const showsSection = name => expect(section).toHaveAccessibleName(`Section: ${name}`);
  const showCloud = async () => { if (await cloud.count() && await cloud.getAttribute("aria-selected") !== "true") await cloud.click(); };
  const open = async feature => {
    await page.goto(`${harnessBase}/harness-folder-workspace.html?create&cloud-enabled${feature}`);
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await page.evaluate(async () => {
      window.setCreateOrganization("organization");
      const renderer = "/apps/desktop/src/renderer/state", { createOwnSection, ownSections } = await import(`${renderer}/sidebar-sections.ts`);
      const { setShownSections } = await import(`${renderer}/sidebar-section-actions.ts`);
      if (!ownSections("fixture").length) for (const name of ["This week", "Waiting"]) createOwnSection("fixture", name);
      setShownSections({ owner: "fixture", onPage: true, onScreen: true });
    });
    await showCloud();
  };
  const choose = async name => { await project.click(); await page.getByRole("menuitem", { name, exact: true }).click(); await expect(project).toHaveText(name); };
  const homeAndBack = async name => {
    await rail.getByRole("button", { name: "Home", exact: true }).click();
    await expect(card).toHaveCount(0);
    await rail.getByRole("button", { name: "Create workspace", exact: true }).click();
    await showCloud();
    await expect(project).toHaveText(name);
  };
  const send = async () => {
    const sent = creates.length;
    await create.click();
    await expect.poll(() => creates.length).toBe(sent + 1);
    return creates[sent];
  };
  try {
    await page.setViewportSize({ width: 1100, height: 780 });
    for (const [layout, feature] of [["current", ""], ["older", "&feature-off=unified-workspaces"]]) {
      for (const [from, into] of [["feature/remote", null], [null, "feature/remote"], ["feature/remote", "release"]]) {
        await open(feature);
        await choose("example/project");
        await expect(create).toBeEnabled();
        await editor.fill("Repair the checkout page");
        if (from) await pickSource(from);
        if (into) await pickTarget(into);
        await showsBranches(from ?? "main", into ?? "main");
        await pickSection("This week");
        const first = await send();
        expect(first.body).toMatchObject({ ...(from ? { sourceBranch: from } : {}), ...(into ? { baseBranch: into } : {}) });
        await homeAndBack("example/project");
        await showsBranches(from ?? "main", into ?? "main");
        await showsSection("This week");
        // They belong to the request on its way, as on the page that sent it.
        await expect(source).toBeDisabled();
        await expect(target).toBeDisabled();
        await expect(section).toBeDisabled();
        await expect(submit).toBeDisabled();
        refuse(503, "unavailable");
        await expect(create).toBeEnabled();
        if (layout === "current") {
          // The words go along to This Mac and come back; they are still the same draft.
          await page.getByRole("tab", { name: "This Mac", exact: true }).click();
          await expect(editor).toHaveText("Repair the checkout page");
          await showsSection("This week");
          await cloud.click();
          await expect(editor).toHaveText("Repair the checkout page");
        }
        await showsBranches(from ?? "main", into ?? "main");
        await showsSection("This week");
        expect(await send()).toEqual(first);
        refuse(503, "unavailable");
        await expect(create).toBeEnabled();
        // Unanswered again, and left once more before the next try.
        await homeAndBack("example/project");
        await choose("example/second");
        await showsBranches("main", "main");
        await choose("example/project");
        await showsBranches(from ?? "main", into ?? "main");
        await showsSection("This week");
        expect(await send()).toEqual(first);
        refuse(503, "unavailable");
        await expect(create).toBeEnabled();
        if (layout === "current" && from && into) {
          // A Create link brings its own source, or none, to a draft whose request is unconfirmed.
          for (const branch of ["release", null]) {
            await homeAndBack("example/project");
            await choose("example/second");
            await page.evaluate(async branch => {
              const { requestCreateLink } = await import("/apps/desktop/src/renderer/shell/dispatcher/create-link-request.ts");
              requestCreateLink({ repository: "example/project", branch });
            }, branch);
            await expect(project).toHaveText("example/project");
            await showsBranches(branch ?? "main", into);
            await expect(create).toBeEnabled();
          }
          // Another branch is another request, also after one more visit.
          await pickSource("release");
          await homeAndBack("example/project");
          await showsBranches("release", into);
          const other = await send();
          expect(other.body).toMatchObject({ sourceBranch: "release", baseBranch: into });
          expect(other.key).not.toBe(first.key);
          // GitHub no longer has the branch: a clear answer, so the next Create is a new one.
          refuse(422, "repository_branch_not_found");
          await expect(create).toBeEnabled();
          await showsBranches("release", into);
          expect((await send()).key).not.toBe(other.key);
          refuse(503, "unavailable");
          await expect(create).toBeEnabled();
          // A cleared draft is a new one on the next visit.
          await editor.fill("");
          await homeAndBack("example/project");
          await showsBranches("main", "main");
        }
        await editor.fill("");
      }
    }
    check("Home and back keeps the branches and section of an unanswered Cloud Create, and an unchanged retry is the same request, in both layouts", true);

    projects = true;
    await open("");
    await expect(project).toHaveText("Shop");
    await expect(create).toBeEnabled();
    await editor.fill("Repair the checkout page");
    const pickBase = async (repository, name) => {
      await repos.click();
      await page.getByRole("menuitem", { name: new RegExp(`^${repository}`) }).press("ArrowRight");
      await page.getByRole("menuitem", { name, exact: true }).press("Enter");
      await expect(page.getByRole("menu")).toHaveCount(0);
    };
    const showsBases = async (first, second) => {
      await repos.click();
      await expect(page.getByRole("menuitem", { name: `example/project ${first}` })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: `example/second ${second}` })).toBeVisible();
      await page.keyboard.press("Escape");
    };
    await pickBase("example/project", "feature/remote");
    await pickBase("example/second", "release");
    await showsBases("feature/remote", "release");
    const first = await send();
    expect(first.body).toMatchObject({ projectId: several, baseBranch: "feature/remote", repositories: [{ repository: "example/second", baseBranch: "release" }] });
    await homeAndBack("Shop");
    await expect(repos).toBeDisabled();
    refuse(503, "unavailable");
    await expect(create).toBeEnabled();
    await showsBases("feature/remote", "release");
    expect(await send()).toEqual(first);
    refuse(503, "unavailable");
    await expect(create).toBeEnabled();
    await pickBase("example/second", "main");
    const other = await send();
    expect(other.body).toMatchObject({ baseBranch: "feature/remote", repositories: [{ repository: "example/second", baseBranch: "main" }] });
    expect(other.key).not.toBe(first.key);
    refuse(503, "unavailable");
    await expect(create).toBeEnabled();
    check("A project of several repositories keeps each repository's branch for an unanswered Cloud Create", true);
  } finally {
    for (const answer of answers) answer({ status: 503, json: { error: { code: "unavailable", message: "Fixture ended" } } });
    await page.unrouteAll({ behavior: "wait" });
  }
}

export async function runCloudCreateFailureSmoke({ page, check, harnessBase }) {
  const initial = workspaceFixture({ name: "Missing branch fixture", repository: "example/empty-repo",
    branch: "workspace/missing-branch", state: "creating" });
  const failed = { ...initial, state: "failed", errorCode: "repository_branch_not_found", updatedAt: "2026-10-21T10:00:01Z" };
  const successful = { ...initial, id: "44444444-4444-4444-8444-444444444444", name: "Empty repository workspace",
    branch: "workspace/empty-repository" };
  const createKeys = [];
  let deletes = 0;
  let workspace;
  await page.route("https://api.example.test/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path.endsWith("/computer/repositories")) return route.fulfill({
      json: { repositories: [{ repository: initial.repository, defaultBranch: "main" }] },
    });
    if (path.endsWith("/agent-connections")) return route.fulfill({
      json: { credentials: [], connections: [{ provider: "claude", revision: 1, credentialId: null,
        models: [], allModels: true, connected: true }] },
    });
    if (path === "/v1/cloud-v2/workspaces" && method === "GET")
      return route.fulfill({ json: { workspaces: workspace ? [workspace] : [] } });
    if (path === "/v1/cloud-v2/workspaces" && method === "POST") {
      createKeys.push(request.headers()["idempotency-key"]);
      if (createKeys.length === 1) return route.fulfill({ status: 404, json: { error: { code: "repository_branch_not_found",
        message: "Branch main does not exist in example/empty-repo." } } });
      workspace = createKeys.length === 2 ? initial : successful;
      return route.fulfill({ status: 201, json: { workspace } });
    }
    if (path === `/v1/cloud-v2/workspaces/${workspace?.id}` && method === "GET")
      return route.fulfill({ json: { workspace } });
    if (path.includes(initial.id) && method !== "GET") {
      deletes++;
      workspace = undefined;
      return route.fulfill({ json: { workspace: { ...failed, state: "deleted", updatedAt: "2026-10-21T10:00:02Z" } } });
    }
    return route.fulfill({ status: 503, json: { error: { code: "fixture_unavailable", message: "Fixture unavailable" } } });
  });
  const publish = async update => {
    workspace = update;
    await page.evaluate(async value => {
      const { acceptCloudWorkspaceDocument } = await import("/apps/desktop/src/renderer/state/cloud-workspace-catalog.ts");
      const { cloudV2Document } = await import("/apps/desktop/src/renderer/platform/cloud-v2.ts");
      acceptCloudWorkspaceDocument(cloudV2Document(value));
    }, update);
  };
  try {
    await page.goto(`${harnessBase}/harness-folder-workspace.html?create&cloud-enabled`);
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await page.evaluate(() => window.setCreateOrganization("organization"));
    const cloud = page.getByRole("tab", { name: "Cloud", exact: true });
    await cloud.click();
    const card = page.locator("[data-dispatcher-composer]");
    const editor = card.locator(".composer-pm");
    const create = card.getByRole("button", { name: "Create", exact: true });
    const failure = page.getByText("Couldn't confirm cloud workspace creation", { exact: true });
    const guidance = page.getByText("The base branch no longer exists on GitHub, so choose another branch and press Create again.", { exact: true });
    const prompt = "Keep this prompt and attachment";
    await expect(create).toBeEnabled();
    const model = card.locator("[data-model-pill-label]");
    await model.click();
    await page.getByPlaceholder("Search models").fill("Haiku");
    await page.getByRole("option").filter({ hasText: "Haiku 4.5" }).click();
    await expect(model).toContainText("Haiku 4.5");
    const selectedModel = await model.innerText();
    const project = page.getByRole("button", { name: "Choose project", exact: true });
    await expect(project).toHaveText(initial.repository);
    await editor.fill(prompt);
    await card.locator('input[type="file"]').setInputFiles({
      name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Retry notes\n"),
    });
    const attachment = card.getByRole("button", { name: "Open notes.md", exact: true });
    await expect(attachment).toBeVisible();
    const promptText = () => editor.evaluate(element => {
      const copy = element.cloneNode(true);
      copy.querySelectorAll("[data-attachment-pill]").forEach(pill => pill.remove());
      return copy.textContent;
    });
    const submittedText = await editor.textContent();
    const submittedPrompt = await promptText();
    await create.click();
    await expect(failure).toBeVisible();
    await expect(guidance).toBeVisible();
    await expect(editor).toHaveText(submittedText);
    await expect(attachment).toBeVisible();
    await expect(cloud).toHaveAttribute("aria-selected", "true");
    await expect(model).toHaveText(selectedModel);
    await expect(failure).toHaveCount(1);
    await page.screenshot({ path: ".context/cloud-create-missing-branch-guidance.png" });
    await create.click();
    await expect(card).toHaveCount(0);
    const failedChat = await page.evaluate(async workspaceId => {
      const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
      const { BLANK, useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
      const { setLiveChatDraft } = await import("/apps/desktop/src/renderer/features/agent/composer-live-drafts.ts");
      const { filesToAttachments } = await import("/apps/desktop/src/renderer/features/agent/composer-editor/attachment-io.ts");
      const { prepareAttachmentSource } = await import("/apps/desktop/src/renderer/features/agent/attachment-sources.ts");
      const state = useWorkspaceStore.getState();
      const chat = state.chats.find(chat => chat.folder.includes(workspaceId));
      if (!chat) throw new Error("Missing optimistic Cloud chat");
      const { id: chatId, folder } = chat;
      // The prompt waits as the chat's parked turn and the composer is free. This
      // harness has no AgentChat: stage a file through the real attachment source
      // store and publish the chat draft its composer would save after the prompt.
      const [added] = await filesToAttachments([
        new File(["# Added during setup\n\nThese are the new attachment bytes.\n"], "setup-notes.md", { type: "text/markdown" }),
      ], { agentName: chat.agentName, modelId: chat.model, agentSupportsImage: false, portableSources: true });
      await prepareAttachmentSource(added);
      const json = { type: "doc", content: [{ type: "paragraph", content: [{ type: "attachment", attrs: {
        attachmentId: added.id, name: added.name, mimeType: added.mimeType, kind: added.kind,
      } }] }] };
      setLiveChatDraft(chatId, { text: "", json, attachments: [added] });
      useWorkspaceStore.setState({ pendingWorkspaceValidationFolder: folder, pendingChatHydrationFolder: folder });
      state.dispatch({ type: "SET_EDIT_DRAFT", chatId, messageId: "fixture-edit", stash: { text: "Fixture edit" } });
      state.dispatch({ type: "ENQUEUE_COMPOSER_APPEND", append: { id: "fixture-append", chatId, text: "Fixture append", source: "manual" } });
      useSessionsStore.getState().setSession(chatId, BLANK);
      useSessionsStore.getState().setPendingLocalTurn(chatId, "fixture-turn");
      return { chatId, autoSend: state.pendingAutoSend[chatId] !== undefined, parked: Boolean(state.parkedTurns[chatId]?.length),
        draft: Boolean(state.chatComposerDrafts[chatId]) };
    }, initial.id);
    expect(failedChat).toEqual({ chatId: expect.any(String), autoSend: true, parked: true, draft: false });
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await expect(editor).toBeEmpty();
    await publish(failed);
    await expect.poll(promptText).toBe(submittedPrompt);
    await expect(attachment).toBeVisible();
    await expect(cloud).toHaveAttribute("aria-selected", "true");
    await expect(project).toHaveText(initial.repository);
    await expect(model).toHaveText(selectedModel);
    await attachment.click();
    const preview = page.getByRole("complementary", { name: "Attachment preview" });
    await expect(preview.getByRole("heading", { name: "Retry notes", exact: true })).toBeVisible();
    await preview.getByRole("button", { name: "Close attachment preview" }).click();
    await card.getByRole("button", { name: "Open setup-notes.md", exact: true }).click();
    await expect(preview.getByRole("heading", { name: "Added during setup", exact: true })).toBeVisible();
    await expect(preview.getByText("These are the new attachment bytes.", { exact: true })).toBeVisible();
    await preview.getByRole("button", { name: "Close attachment preview" }).click();
    await expect(failure).toHaveCount(1);
    await expect(guidance).toBeVisible();
    await expect.poll(() => deletes).toBe(1);
    await expect(page.getByText(initial.name, { exact: true })).toHaveCount(0);
    const removedState = await page.evaluate(async ({ workspaceId, chatId }) => {
      const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
      const { useSessionsStore } = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
      const { getLiveChatDraft } = await import("/apps/desktop/src/renderer/features/agent/composer-live-drafts.ts");
      const state = useWorkspaceStore.getState();
      const sessions = useSessionsStore.getState();
      return {
        chat: state.chats.some(chat => chat.id === chatId),
        autoSend: state.pendingAutoSend[chatId] !== undefined,
        parked: state.parkedTurns[chatId] !== undefined,
        draft: state.chatComposerDrafts[chatId] !== undefined,
        liveDraft: getLiveChatDraft(chatId) !== null,
        editDraft: Object.keys(state.editComposerDrafts).some(key => key.startsWith(`${chatId}:`)),
        append: state.pendingComposerAppend?.chatId === chatId,
        pendingValidation: state.pendingWorkspaceValidationFolder?.includes(workspaceId) ?? false,
        pendingHydration: state.pendingChatHydrationFolder?.includes(workspaceId) ?? false,
        session: sessions.sessions[chatId] !== undefined,
        pendingTurn: sessions.pendingLocalTurns[chatId] !== undefined,
      };
    }, { workspaceId: initial.id, chatId: failedChat.chatId });
    expect(removedState).toEqual({
      chat: false, autoSend: false, parked: false, draft: false, liveDraft: false, editDraft: false, append: false,
      pendingValidation: false, pendingHydration: false, session: false, pendingTurn: false,
    });
    await page.screenshot({ path: ".context/cloud-create-missing-branch-restored.png" });
    await create.click();
    await expect(card).toHaveCount(0);
    expect(new Set(createKeys).size).toBe(3);
    await publish({ ...successful, state: "running", updatedAt: "2026-10-21T10:00:02Z" });
    await expect.poll(() => page.evaluate(async id => {
      const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
      const { activeChatId, chats } = useWorkspaceStore.getState();
      return chats.find(chat => chat.id === activeChatId)?.folder.includes(id) ?? false;
    }, successful.id)).toBe(true);
    await publish({ ...successful, state: "failed", errorCode: "worker_boot_timeout", updatedAt: "2026-10-21T10:00:03Z" });
    await expect(card).toHaveCount(0);
    expect(deletes).toBe(1);
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await expect(editor).toBeEmpty();
    check("Cloud Create opens an empty repository and retains drafts across missing-branch failures.", true);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
}

export async function runCloudCreateAgentSmoke({ page, check, harnessBase }) {
  let creates = 0;
  await page.route("https://api.example.test/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/computer/repositories")) return route.fulfill({
      json: { repositories: [{ repository: "example/web", defaultBranch: "main" }] },
    });
    if (path.endsWith("/agent-connections")) return route.fulfill({
      json: { credentials: [], connections: [{ provider: "claude", revision: 1, credentialId: null,
        models: [], allModels: true, connected: false }] },
    });
    if (path === "/v1/cloud-v2/workspaces" && request.method() === "POST") creates++;
    if (path === "/v1/cloud-v2/workspaces" && request.method() === "GET") return route.fulfill({ json: { workspaces: [] } });
    return route.fulfill({ status: 503, json: { error: { code: "fixture_unavailable", message: "Fixture unavailable" } } });
  });
  try {
    await page.goto(`${harnessBase}/harness-folder-workspace.html?create&cloud-enabled`);
    await page.getByRole("button", { name: "Show Create", exact: true }).click();
    await page.evaluate(() => window.setCreateOrganization("organization"));
    await page.getByRole("tab", { name: "Cloud", exact: true }).click();
    const card = page.locator("[data-dispatcher-composer]");
    const create = card.getByRole("button", { name: "Create", exact: true });
    const line = page.getByText(/^Connect Claude(?: Code)? for Organization 1 to create a cloud workspace\.$/);
    await expect(line).toBeVisible();
    await expect(create).toBeDisabled();
    await card.locator(".composer-pm").fill("Show invoices in the account page");
    await card.locator(".composer-pm").press("Enter");
    expect(creates).toBe(0);
    await page.screenshot({ path: ".context/cloud-create-connect-agent.png" });
    const connect = page.getByRole("button", { name: "Connect", exact: true });
    await expect(connect).toBeVisible();
    check("Cloud Create waits for the selected agent's cloud login and names the next step", true);
    await connect.click();
    await expect.poll(() => page.evaluate(async () => {
      const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
      return useWorkspaceStore.getState().activePage;
    })).toBe("settings");
    check("Connect opens Settings for the selected agent", true);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
}
