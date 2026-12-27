import { join } from "node:path";
import { expect } from "@playwright/test";

/** Tab walks past every script field in Settings. Only an edit is saved, on each field's own terms. */
export async function runSettingsScriptFieldsSmoke({ page, check, harnessBase }) {
  const organizationId = "11111111-1111-4111-8111-111111111111", api = `https://api.example.test/v1/cloud-v2/organizations/${organizationId}`;
  const REPO = "example/cloud-settings", shots = process.env.UI_SMOKE_SCREENSHOT_DIR;
  const repository = name => ({ repository: name, repositoryId: String(name.length), connectionId: null, defaultBranch: null, setup: "pnpm install", setupScript: null, position: 0 });
  const project = { id: "88888888-8888-4888-8888-888888888881", name: "Example app", canEdit: true, level: "organization", ownerUserId: null, repositories: [repository("example/repo"), repository("example/second")] };
  const projects = { projects: [project], personalAllowed: true, canCreateOrganization: true, limits: { personal: 20, repositories: 10 } };
  const connections = { organization: [], personal: [], solo: false }, readyCopy = { status: { state: "ready", updatedAt: null, nextUpdateAt: null }, history: [], canBuild: true };
  let installScript = "apt-get install -y jq", recipe = { repositories: [{ repository: REPO, setup: "pnpm install" }] }, recipeRevision = 1;
  const cloudWrites = [], computer = () => ({ activeBuildId: null, snapshotName: null, builds: [], recipe, installScript, recipeRevision, readyCopies: true });
  await page.addInitScript(() => {
    if (!location.pathname.endsWith("/harness-repo-settings.html")) return;
    window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async command => command === "auth_get_access_token" ? { access_token: "synthetic-settings-scripts-session" }
      : command === "auth_get_session_user" ? { sub: "fixture", email: "fixture@example.test", name: "Fixture", provider: "workos" } : null };
  });
  await page.route(`${api}/**`, async route => {
    const request = route.request(), path = request.url().slice(api.length);
    if (request.method() !== "GET" && request.method() !== "OPTIONS") cloudWrites.push({ path, body: request.postDataJSON() });
    if (path === "/computer/recipe" && request.method() === "PUT") {
      const { revision: _revision, ...next } = request.postDataJSON();
      recipe = { ...recipe, ...next };
      return route.fulfill({ json: { recipe, recipeRevision: ++recipeRevision } });
    }
    if (path === "/computer") return route.fulfill({ json: computer() });
    if (path === "/computer/install-script") {
      if (request.method() === "PUT") { installScript = request.postDataJSON().installScript; recipeRevision++; }
      return route.fulfill({ json: { installScript, recipeRevision } });
    }
    if (path === "/cloud-projects") return route.fulfill({ json: projects });
    if (path === "/github/connections") return route.fulfill({ json: connections });
    if (path === `/cloud-projects/${project.id}` && request.method() === "PATCH") return route.fulfill({ json: { project } });
    return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Fixture route not found" } } });
  });
  const localWrites = () => page.evaluate(() => window.repoSettingsRequests.filter(op => op === "settings.write").length);
  const writes = async () => cloudWrites.length + await localWrites();
  const focused = locator => locator.evaluate(element => element === document.activeElement);
  /** Walks through `field` with the caret in it and with everything selected, forward and back. */
  const walk = async (field, value) => {
    const before = await writes();
    for (const selected of [false, true]) for (const key of ["Tab", "Shift+Tab"]) {
      await field.focus();
      if (selected) await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press(key);
      expect(await focused(field), `${key} leaves the field`).toBe(false);
      expect(await page.evaluate(() => document.activeElement !== document.body), `${key} reaches a neighbour`).toBe(true);
      await page.keyboard.press(key === "Tab" ? "Shift+Tab" : "Tab");
      await expect(field).toBeFocused();
    }
    await page.waitForTimeout(900);
    expect(await writes(), "nothing is saved").toBe(before);
    expect(await field.evaluate(element => [...element.querySelectorAll(".cm-line")].map(line => line.textContent).join("\n"))).toBe(value);
  };
  const append = async (field, text) => { await field.focus(); await page.keyboard.press("ControlOrMeta+End"); await page.keyboard.type(text); };
  const cloudSetup = body => body.repositories.find(row => row.repository === REPO).setup;
  try {
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.goto(`${harnessBase}/harness-repo-settings.html`);
    await page.waitForFunction(() => typeof window.repoSettingsOpenSelection === "function");
    await page.evaluate(() => window.repoSettingsOpenProject("both-admin"));
    const joined = page.locator("[data-project-page]"), setup = joined.getByRole("textbox", { name: "Setup script", exact: true }), archive = joined.getByRole("textbox", { name: "Archive script", exact: true });
    const command = joined.getByRole("textbox", { name: `${REPO} setup command`, exact: true });
    await walk(setup, "");
    await setup.focus();
    await page.keyboard.press("Tab");
    await expect(archive).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(setup).toBeFocused();
    await append(setup, "pnpm install");
    await expect.poll(localWrites).toBe(1);
    await append(archive, "docker compose down");
    await expect.poll(localWrites).toBe(2);
    await walk(setup, "pnpm install");
    await walk(archive, "docker compose down");
    check("Tab leaves Setup and Archive in both directions without a save, and an edit still saves by itself", true);

    await walk(command, "pnpm install");
    if (shots) { await command.focus(); await page.keyboard.press("Tab"); await page.screenshot({ path: join(shots, "settings-script-next-field.png"), animations: "disabled" }); }
    await append(command, "\npnpm build");
    await expect.poll(() => cloudWrites.length).toBe(1);
    expect(cloudSetup(cloudWrites[0].body)).toBe("pnpm install\npnpm build");
    await walk(command, "pnpm install\npnpm build");
    check("Tab leaves the Cloud setup command without changing the shared recipe, and an edit still saves by itself", true);

    const seed = () => page.evaluate(fixture => window.repoSettingsSeedProjects({ ...fixture, secrets: [], readable: {} }), { projects, connections, readyCopy, computer: computer() });
    await page.evaluate(() => window.repoSettingsOpenSelection("cloud-computer"));
    await seed();
    const install = page.getByRole("textbox", { name: "Install script", exact: true }), save = page.getByRole("button", { name: "Save", exact: true });
    await walk(install, "apt-get install -y jq");
    await expect(save).toBeDisabled();
    await append(install, " ripgrep");
    await expect(save).toBeEnabled();
    await page.keyboard.press("Tab");
    await expect(save).toBeFocused();
    await page.waitForTimeout(900);
    expect(cloudWrites).toHaveLength(1);
    await page.keyboard.press("Enter");
    await expect.poll(() => cloudWrites.length).toBe(2);
    expect(cloudWrites[1].body.installScript).toBe("apt-get install -y jq ripgrep");

    await page.evaluate(id => window.repoSettingsOpenSelection(`project:cloud:${id}`), project.id);
    await seed();
    await page.locator("[data-cloud-project]").getByRole("button", { name: "example/repo settings" }).click();
    const sheet = page.getByRole("dialog", { name: "example/repo" }), script = sheet.getByRole("textbox", { name: "example/repo setup script", exact: true });
    await walk(script, "pnpm install");
    await append(script, " --offline");
    await page.keyboard.press("Tab");
    await expect(sheet.getByRole("button", { name: "Save", exact: true })).toBeFocused();
    await page.waitForTimeout(900);
    expect(cloudWrites).toHaveLength(2);
    await page.keyboard.press("Enter");
    await expect.poll(() => cloudWrites.length).toBe(3);
    expect(cloudWrites[2].body.repositories.map(row => row.setup)).toEqual(["pnpm install --offline", "pnpm install"]);
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    check("Install script and a project's repository keep their own Save: Tab reaches it and only Save writes", true);

    await page.evaluate(() => window.repoSettingsOpenSelection("cloud-computer", "member"));
    const shown = page.getByLabel("Install script", { exact: true });
    await expect(shown).toHaveAttribute("contenteditable", "false");
    await page.evaluate(() => window.repoSettingsOpenProject("both-member"));
    await expect(command).toHaveCount(0);
    await walk(setup, "pnpm install");
    expect(cloudWrites).toHaveLength(3);
    check("A member reads the install script, edits only this Mac's scripts, and Tab saves neither", true);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
}
