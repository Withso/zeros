import { expect } from "@playwright/test";

export async function runCloudProjectSettingsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const api = `https://api.example.test/v1/cloud-v2/organizations/${organizationId}`;
  const repository = name => ({
    repository: name, repositoryId: String(name.length), connectionId: null, defaultBranch: null,
    setup: "pnpm install", setupScript: null, position: 0,
  });
  const project = (suffix, name, canEdit, repositories, level = "organization") => ({
    id: `88888888-8888-4888-8888-88888888888${suffix}`, name, canEdit, level, repositories,
    ownerUserId: level === "personal" ? organizationId : null,
  });
  const standalone = project(1, "Example app", true, [repository("example/repo"), repository("example/second")]);
  const readOnly = project(2, "Read-only app", false, [repository("example/read-only")]);
  const joined = project(3, "Cloud fixture for this Mac", true, [repository("example/cloud-settings")], "personal");
  const remaining = project(4, "Remaining app", true, [repository("example/cloud-only")]);
  const projects = { projects: [standalone, readOnly, joined, remaining], personalAllowed: true, canCreateOrganization: true,
    limits: { personal: 20, repositories: 10 } };
  const connections = { organization: [], personal: [], solo: false };
  const readyCopy = { status: { state: "ready", updatedAt: null, nextUpdateAt: null }, history: [], canBuild: true };
  const offline = new Set([standalone.id, joined.id]);
  const requests = [];
  let releaseFirstDelete;
  let rejectedDelete;
  const firstDeletePending = new Promise(resolve => { releaseFirstDelete = resolve; });
  const recipeWrites = [];
  let recipeRevision = 1;
  let recipe = { repositories: [{ repository: "example/read-only", setup: "pnpm install" }, { repository: "example/cloud-only", setup: "pnpm install" }] };
  let releaseRecipe;
  let recipeRefresh;
  const recipePending = new Promise(resolve => { releaseRecipe = resolve; });
  await page.addInitScript(() => {
    if (!location.pathname.endsWith("/harness-repo-settings.html")) return;
    window.__ZEROS_NATIVE__ = {
      on: () => () => {},
      invoke: async command => {
        if (command === "auth_get_access_token") return { access_token: "synthetic-project-settings-session" };
        if (command === "auth_get_session_user") return { sub: "fixture", email: "fixture@example.test", name: "Fixture", provider: "workos" };
        return null;
      },
    };
  });
  const endpoint = `${api}/**`;
  const handle = async route => {
    const request = route.request();
    const path = request.url().slice(api.length);
    if (path.endsWith("/ready-copy")) {
      const id = path.split("/").at(-2);
      if (offline.has(id)) return route.fulfill({ status: 503, json: { error: { code: "offline", message: "Offline" } } });
      if (id !== joined.id) return route.fulfill({ json: readyCopy });
      return route.fulfill({ json: { ...readyCopy, status: { ...readyCopy.status, state: "failed",
        failure: { reason: "setup_failed", detail: null, failures: 1, nextRetryAt: null } } } });
    }
    if (path === "/cloud-projects") return route.fulfill({ json: projects });
    if (path === "/github/connections") return route.fulfill({ json: connections });
    if (path === "/computer/repositories") return route.fulfill({ json: { repositories: projects.projects
      .filter(row => row.repositories.length === 1).map(row => ({ repository: row.repositories[0].repository, defaultBranch: null })) } });
    if (path === "/computer") {
      const reply = { activeBuildId: null, snapshotName: null, builds: [], recipe, recipeRevision, readyCopies: true };
      if (recipeRevision === 2) {
        recipeRefresh = recipePending.then(() => route.fulfill({ json: reply }));
        return recipeRefresh;
      }
      return route.fulfill({ json: reply });
    }
    if (path === "/computer/recipe" && request.method() === "PUT") {
      const input = request.postDataJSON();
      recipeWrites.push(input);
      if (input.revision !== recipeRevision) return route.fulfill({ status: 409, json: {
        error: { code: "computer_recipe_changed", message: "Changed elsewhere" },
      } });
      recipe = { repositories: input.repositories };
      return route.fulfill({ json: { recipe, recipeRevision: ++recipeRevision } });
    }
    if (request.method() === "DELETE" && path.startsWith("/cloud-projects/")) {
      const id = path.split("/").at(-1);
      requests.push(id);
      if (requests.length === 1) {
        rejectedDelete = firstDeletePending.then(() => route.fulfill({ status: 403, json: {
          error: { code: "forbidden", message: "You don't have permission to delete this project." },
        } }));
        return rejectedDelete;
      }
      projects.projects = projects.projects.filter(row => row.id !== id);
      if (id === standalone.id) recipeRevision++;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Fixture route not found" } } });
  };
  await page.route(endpoint, handle);
  try {
    await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-repo-settings.html`);
    await page.waitForFunction(() => typeof window.repoSettingsOpenSelection === "function");
    await page.evaluate(({ projects, connections }) => {
      document.documentElement.dataset.theme = "dark";
      window.repoSettingsSeedProjects({ projects, connections, secrets: [], readable: {} });
    }, { projects, connections });
    const recoverStatus = async (scope, project, action) => {
      const retry = scope.getByRole("button", { name: "Retry", exact: true });
      await expect(retry).toBeVisible();
      offline.delete(project.id);
      const before = await retry.boundingBox();
      await retry.click();
      const build = scope.getByRole("button", { name: action, exact: true });
      await expect(build).toBeVisible();
      // A second press anywhere on Retry must not start a build after a fast response.
      const after = await build.boundingBox();
      expect(before.x + before.width).toBeLessThanOrEqual(after.x);
      check(`Retry reads status away from ${action} on ${project.name}`, true);
    };
    const button = scope => scope.getByRole("button", { name: "Delete cloud project", exact: true });

    await page.evaluate(id => window.repoSettingsOpenSelection(`project:cloud:${id}`, "member"), readOnly.id);
    await expect(page.locator("[data-cloud-project]")).toHaveAttribute("data-cloud-project", readOnly.id);
    await expect(button(page)).toHaveCount(0);

    await page.evaluate(id => window.repoSettingsOpenSelection(`project:cloud:${id}`, "owner"), standalone.id);
    const cloudPage = page.locator("[data-cloud-project]");
    const destinations = page.getByRole("toolbar", { name: "Settings pages" });
    const standaloneRow = destinations.getByRole("button", { name: standalone.name, exact: true });
    await expect(standaloneRow).toHaveAttribute("aria-current", "page");
    await recoverStatus(cloudPage, standalone, "Build now");
    await cloudPage.getByRole("button", { name: "Add repositories", exact: true }).click();
    const adding = page.getByRole("dialog", { name: "Add repositories" });
    await expect(adding).toContainText("Connect a GitHub account or organization to choose its repositories.");
    await expect(adding.getByRole("button", { name: "Connect GitHub", exact: true })).toBeVisible();
    await expect(adding.getByRole("button", { name: "Manage connections", exact: true })).toBeVisible();
    check("An empty project repository picker offers Connect and Manage connections", true);
    await adding.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(adding).toHaveCount(0);
    await cloudPage.getByRole("button", { name: "example/repo settings" }).click();
    const sheet = page.getByRole("dialog", { name: "example/repo" });
    await expect(sheet).toContainText("Workspaces started from that build skip setup.");
    await expect(sheet).toContainText("New workspaces run it when they start without a project build.");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    await button(cloudPage).click();
    const confirm = page.getByRole("dialog", { name: `Delete ${standalone.name}?`, exact: true });
    await expect(confirm).toContainText(/Removes it for everyone in .+, with its build and build secrets\. Workspaces already created from it keep working\./);
    const cancel = confirm.getByRole("button", { name: "Cancel", exact: true });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(confirm).toHaveCount(0);
    await expect(button(cloudPage)).toBeFocused();
    expect(requests).toEqual([]);

    await button(cloudPage).click();
    await button(confirm).click();
    const deleting = confirm.getByRole("button", { name: /Deleting/ });
    await expect(deleting).toHaveAttribute("aria-busy", "true");
    await expect(deleting.locator('[data-zeros-loader="stream"]')).toBeVisible();
    await expect(cancel).toBeDisabled();
    releaseFirstDelete();
    await expect(confirm.getByRole("alert")).toContainText("You don't have permission");
    await button(confirm).click();
    await expect(standaloneRow).toHaveCount(0);
    await expect(cloudPage).toHaveCount(0);
    await expect(destinations.getByRole("button", { name: "Agents", exact: true })).toBeVisible();
    await expect(destinations.getByRole("button", { name: "Agents", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("heading", { name: "Agents", exact: true, level: 1 })).toBeVisible();
    expect(requests).toEqual([standalone.id, standalone.id]);

    await destinations.getByRole("button", { name: remaining.name, exact: true }).click();
    const script = page.getByLabel("example/cloud-only workspace setup script", { exact: true });
    await expect(script).toBeDisabled();
    expect(recipeWrites).toEqual([]);
    releaseRecipe();
    await script.fill("scripts/after-deletion.sh");
    await expect.poll(() => recipeWrites.length).toBe(1);
    expect(recipeWrites[0].revision).toBe(2);
    await expect.poll(() => recipe.repositories.find(row => row.repository === "example/cloud-only")?.setupScript).toBe("scripts/after-deletion.sh");
    await expect(script).toHaveValue("scripts/after-deletion.sh");
    check("The first setup edit after an organization project deletion saves against the refreshed recipe", true);
    await destinations.getByRole("button", { name: "cloud-settings", exact: true }).click();
    const macPage = page.locator('[data-project-page="github:example/cloud-settings"]');
    await expect(macPage.getByRole("heading", { level: 2 }).last()).toHaveText("Delete project");
    await expect(macPage.getByText("On the Cloud Computer", { exact: true })).toBeVisible();
    await recoverStatus(macPage, joined, "Retry now");
    await button(macPage).click();
    const macConfirm = page.getByRole("dialog", { name: `Delete ${joined.name}?`, exact: true });
    await expect(macConfirm).toContainText("Removes your project with its build and build secrets. Workspaces already created from it keep working. Your Mac folder isn't affected.");
    await button(macConfirm).click();
    await expect(button(macPage)).toHaveCount(0);
    await expect(macPage.getByText("On the Cloud Computer", { exact: true })).toHaveCount(0);
    await expect(macPage.getByRole("button", { name: "Add to cloud", exact: true })).toBeVisible();
    await expect(macPage.getByText("/fixture/cloud-settings", { exact: true }).first()).toBeVisible();
    expect(requests).toEqual([standalone.id, standalone.id, joined.id]);
    check("Cloud project Settings explains setup, gates deletion by canEdit, confirms and retries deletion, and preserves a matched Mac folder", true);
  } finally {
    releaseFirstDelete();
    releaseRecipe();
    await rejectedDelete;
    await recipeRefresh;
    await page.unroute(endpoint, handle);
  }
}
