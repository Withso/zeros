import { join } from "node:path";
import { expect } from "@playwright/test";
import { runCloudBranchFieldSmoke } from "./ui-smoke-cloud-branch-field.mjs";
import { runCloudEnvironmentSmoke } from "./ui-smoke-cloud-environment.mjs";
import { runCloudProjectSettingsSmoke } from "./ui-smoke-cloud-project-settings.mjs";

export async function runRepoSettingsSmoke({ page, check }) {
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-repo-settings.html`,
  );
  const navigation = page.locator("[data-repo-settings-navigation]");
  const tab = (name) => navigation.getByRole("tab", { name, exact: true });
  const repositories = page.getByRole("navigation", {
    name: "Fixture repositories",
  });
  const selectRepo = (name) =>
    repositories.getByRole("button", { name, exact: true }).click();
  const projectPage = page.locator("[data-project-page]");
  const expectProjectFolder = async () => {
    const folder = projectPage.locator("section").filter({
      has: page.getByRole("heading", { level: 2, name: "Folder", exact: true }),
    });
    await expect(folder.getByRole("heading", { name: "Identity", exact: true })).toBeVisible();
    await expect(folder.getByRole("textbox", { name: "Workspaces path" })).toBeVisible();
  };
  const expectSettingsNavigation = async () => {
    await expect(navigation.getByRole("tab")).toHaveText([
      "Workspaces",
      "Environment",
      "Git",
      "Actions",
      "Files",
      "Paths",
    ]);
    await expect(
      navigation.getByRole("button", { name: /Code mode|Design mode/ }),
    ).toHaveCount(0);
    await expect(
      navigation.getByRole("tab", { name: /Directory|Preferences/ }),
    ).toHaveCount(0);
  };
  const expectNoDesignRequests = async () => {
    expect(
      await page.evaluate(() =>
        window.repoSettingsRequests.filter((op) => op.startsWith("design.")),
      ),
    ).toEqual([]);
  };

  const selections = [
    ["Local", "Actions"],
    ["Organization local", "Paths"],
    ["cloud-settings", "Environment"],
  ];
  for (const theme of ["dark", "light"]) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    for (const [name, view] of selections) {
      await selectRepo(name);
      await expect(
        page.getByRole("heading", { level: 1, name, exact: true }),
      ).toBeVisible();
      await expectSettingsNavigation();
      await tab(view).click();
      await expect(tab(view)).toHaveAttribute("aria-selected", "true");
    }
    for (const [name, view] of selections) {
      await selectRepo(name);
      await expect(tab(view)).toHaveAttribute("aria-selected", "true");
    }
    await expectNoDesignRequests();
    check(
      `Repository settings omit Design controls and retain each owner's tab in ${theme}`,
      true,
    );
  }

  for (const owner of ["Local", "Organization local"]) {
    await selectRepo(owner);
    await tab("Git").click();
    await expect(page.getByRole("switch", { name: "Delete branch on archive" })).toBeVisible();
    const archive = page.getByRole("switch", { name: "Archive on merge" });
    await expect(archive).not.toBeChecked();
    if (owner === "Local") {
      await archive.click();
      await expect(archive).toBeChecked();
    }
    // One dropdown holds the review agent, model, effort and Fast.
    const review = page.getByRole("button", { name: "Review model" });
    await expect(review).toHaveText(/Agent default/);
    await review.click();
    await expect(page.getByRole("menuitem", { name: /^Agent/ })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /^Model/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    // Auto-run and Run mode sit with the run actions, on the Environment tab.
    await tab("Environment").click();
    await expect(page.getByRole("switch", { name: "Auto-run after setup" })).toBeVisible();
    const mode = page.getByRole("combobox", { name: "Run mode" });
    await expect(mode).toHaveText("In parallel");
    if (owner === "Local") {
      await mode.click();
      await page.getByRole("option", { name: "One at a time" }).click();
      await expect(mode).toHaveText("One at a time");
    }
    if (owner === "Organization local") await tab("Paths").click();
  }
  await selectRepo("Local");
  await tab("Paths").click();
  await expect(page.getByRole("heading", { name: "Identity", exact: true })).toBeVisible();
  const path = "/fixture/settings-local";
  await page.getByText(path, { exact: true }).hover();
  await expect(page.getByRole("tooltip")).toHaveText(path);
  const rootPath = page.locator("[aria-describedby]").filter({ hasText: path });
  expect(await rootPath.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
  await expect(rootPath).toHaveCSS("user-select", "text");
  await expect(page.getByRole("textbox", { name: "Workspaces path" })).toBeVisible();
  await selectRepo("Organization local");
  await expect(tab("Paths")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("textbox", { name: "Workspaces path" })).toBeVisible();
  check("Repository Paths shows the personal workspace path for both Local owners", true);
  await selectRepo("Local");
  await tab("Workspaces").click();
  await tab("Workspaces").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab("Environment")).toBeFocused();
  await expect(tab("Environment")).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem("zeros:ui-state:v1"));
        return saved?.repoPageViewByProject?.[saved.activeRepoId];
      }),
    )
    .toBe("environment");
  await page.reload();
  await expectSettingsNavigation();
  await expect(tab("Environment")).toHaveAttribute("aria-selected", "true");
  check(
    "Keyboard navigation and reload retain an available repository tab",
    true,
  );

  for (const [name, retired, code, expected] of [
    ["Local", "design", "actions", "Actions"],
    ["Organization local", "design-preferences", "paths", "Paths"],
    ["cloud-settings", "design-preferences", null, "Environment"],
  ]) {
    await page.evaluate(
      ({ name, retired, code }) => {
        const project = window.repoSettingsProjects.find(
          (candidate) => candidate.name === name,
        );
        const saved = JSON.parse(localStorage.getItem("zeros:ui-state:v1"));
        localStorage.setItem(
          "zeros:ui-state:v1",
          JSON.stringify({
            ...saved,
            activePage: "repo",
            activeRepoId: project.id,
            repoPageViewByProject: {
              ...saved.repoPageViewByProject,
              [project.id]: retired,
            },
            repoPageViewByModeByProject: {
              [project.id]: { code, design: retired },
            },
          }),
        );
      },
      { name, retired, code },
    );
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 1, name, exact: true }),
    ).toBeVisible();
    await expectSettingsNavigation();
    await expect(tab(expected)).toHaveAttribute("aria-selected", "true");
    await expectNoDesignRequests();
  }
  check(
    "Retired saved Design tabs recover to the same owner's Code tab or Environment",
    true,
  );

  for (const section of ["design", "design-preferences"]) {
    await selectRepo("Local");
    await tab("Actions").click();
    await page.evaluate(
      (section) => window.openRepoSettingsSection(section),
      section,
    );
    await expect(tab("Environment")).toHaveAttribute("aria-selected", "true");
    // Dev runs unified-workspaces: a saved repository selection opens its
    // joined project page in Settings instead of the repository page.
    await page.evaluate(
      (section) => window.openLegacyRepoSettingsSection(section),
      section,
    );
    await expect(
      page.getByRole("heading", { level: 1, name: "Local", exact: true }),
    ).toBeVisible();
    await expect(projectPage).toBeVisible();
    await expect(
      page.getByRole("tablist", { name: "Settings sections" }).getByRole("tab", { name: "Local", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  }
  await expectProjectFolder();
  await expectNoDesignRequests();
  check(
    "Legacy repository Design sections resolve to Environment without Design operations",
    true,
  );

  // Without an origin or a saved name, a Git checkout takes both values from the folder.
  const longName = `${"X".repeat(160)}-shop`;
  await page.evaluate(async (name) => {
    const { upsertProject } = await import("/apps/desktop/src/renderer/state/projects-store.ts");
    const { notifyProjectsChanged } = await import("/apps/desktop/src/renderer/state/use-projects.ts");
    upsertProject({ repoRoot: `/fixture/${name}`, isGitRepository: true });
    notifyProjectsChanged();
    await window.repoSettingsOpenProject("both-admin");
  }, longName);
  await page.getByRole("tab", { name: longName, exact: true }).click();
  const title = page.getByRole("heading", { level: 1, name: longName, exact: true });
  const nameValue = projectPage.getByText(longName, { exact: true });
  const slugValue = projectPage.getByText(longName.toLowerCase(), { exact: true });
  await expect(title).toBeVisible();
  await expect(nameValue).toBeVisible();
  await expect(slugValue).toBeVisible();
  const fits = (node) => node.scrollWidth <= node.clientWidth;
  expect({
    heading: await title.evaluate(fits),
    name: await nameValue.locator("../..").evaluate(fits),
    slug: await slugValue.locator("../..").evaluate(fits),
  }).toEqual({ heading: true, name: true, slug: true });
  check("A long folder name and its derived slug fit in the heading and Identity", true);

  // The real app settings rail keeps Back at the top of the sidebar column,
  // below the title bar, for every owner and in both themes. Public agent controls no longer need staff access.
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    for (const [name] of selections) {
      await selectRepo(name);
      await page.evaluate(() => window.repoSettingsOpenApp());
      const sections = page.getByRole("tablist", { name: "Settings sections" });
      const back = page.getByRole("button", { name: "Back", exact: true });
      const band = back.locator("xpath=..");
      await expect(band).toHaveAttribute("data-tauri-drag-region", "true");
      const [backBox, bandBox, orgBox] = await Promise.all([
        back.boundingBox(), band.boundingBox(),
        sections.getByRole("button", { name: "Switch organization", exact: true }).boundingBox(),
      ]);
      expect(bandBox.height).toBe(40);
      expect(bandBox.y).toBeGreaterThanOrEqual(38);
      expect(backBox.x).toBeGreaterThanOrEqual(bandBox.x + 12);
      expect(backBox.y).toBeGreaterThanOrEqual(bandBox.y);
      expect(backBox.y + backBox.height).toBeLessThanOrEqual(bandBox.y + bandBox.height);
      expect(orgBox.y).toBeGreaterThanOrEqual(bandBox.y + bandBox.height);
      expect(await back.evaluate(node => getComputedStyle(node).getPropertyValue("-webkit-app-region"))).toBe("no-drag");
      // Dev runs the unified rail: Computer use, Browser and Simulators are
      // Personal device pages for every owner.
      // An organization adds its own General after the Personal one.
      for (const feature of ["General", "Computer use", "Browser", "Simulators"])
        await expect(sections.getByRole("tab", { name: feature, exact: true }).first()).toBeVisible();
      await expect(sections.getByRole("tab", { name: "Internal", exact: true })).toHaveCount(0);
      await back.focus();
      await page.keyboard.press("Enter");
      await expect(sections).toHaveCount(0);
    }
  }
  check("Settings Back stays at the top of the sidebar column and public agent settings are available for every owner in both themes", true);

  await selectRepo("Local");
  await page.evaluate(() => {
    window.repoSettingsSetInternal(true);
    window.repoSettingsOpenApp();
  });
  const internal = page.getByRole("tab", { name: "Internal", exact: true });
  await internal.click();
  const resourceSummary = page.getByRole("switch", { name: "Show resource summary", exact: true });
  await expect(resourceSummary).toBeChecked();
  // The recorded Design canvas is an experiment staff opt into.
  await expect(page.getByRole("switch", { name: "Draw Design frames from recordings", exact: true })).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Show Bots", exact: true })).toBeChecked();
  // Zeros says who may use other computers; only a build from source has a switch.
  await expect(page.getByRole("switch", { name: "Remote workspaces", exact: true })).toHaveCount(0);
  // The new Design tab is built step by step; everybody starts on today's.
  await expect(page.getByRole("switch", { name: "New Design tab", exact: true })).not.toBeChecked();
  // Live updates for visible chats only: staff opt into it.
  await expect(page.getByRole("switch", { name: "Stream visible remote chats", exact: true })).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Remote update details", exact: true })).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Enable Drive", exact: true })).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Enable cloud Drive", exact: true })).not.toBeChecked();
  await expect(page.getByRole("switch")).toHaveCount(9);
  await resourceSummary.click();
  await expect(resourceSummary).not.toBeChecked();
  await page.getByRole("tab", { name: "General", exact: true }).click();
  await internal.click();
  await expect(resourceSummary).not.toBeChecked();
  await page.evaluate(() => window.repoSettingsSetInternal(false));
  await expect(internal).toHaveCount(0);
  await expect(resourceSummary).toHaveCount(0);
  check("Internal offers Copy logs, default-on Resource summary and Bots and default-off Recorded Design canvas, preserves the toggle and closes on staff revocation", true);

  // A joined project page as an owner and a member of an organization with the
  // repository in both places, and for a repository only on the Cloud Computer.
  const shots = process.env.ZEROS_SMOKE_SHOTS;
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  const text = (value) => projectPage.getByText(value, { exact: true });
  const button = (name) => projectPage.getByRole("button", { name, exact: true });
  const sideHeadings = () => projectPage.locator("h3").allTextContents();
  for (const state of ["both-admin", "both-member", "cloud-only"]) {
    await page.evaluate((state) => window.repoSettingsOpenProject(state), state);
    const key = state === "cloud-only" ? "github:example/cloud-only" : "github:example/cloud-settings";
    await expect(projectPage).toHaveAttribute("data-project-page", key);
    await expect(projectPage.locator("h2")).toHaveText(state === "cloud-only"
      ? ["Where it runs", "Scripts", "Git", "Environment", "Run actions", "Actions"]
      : ["Where it runs", "Scripts", "Git", "Environment", "Run actions", "Actions", "Files to copy", "Folder"]);
    await expect(projectPage.getByRole("switch", { name: "Archive on merge" })).toHaveCount(state === "cloud-only" ? 1 : 2);
    await expect(projectPage.getByRole("combobox", { name: "Run mode" })).toHaveCount(state === "cloud-only" ? 0 : 1);
    await expect(projectPage.getByRole("switch", { name: "Auto-run after setup" })).toHaveCount(state === "cloud-only" ? 1 : 2);
    await expect(projectPage.getByRole("textbox", { name: "Workspaces path" })).toHaveCount(state === "cloud-only" ? 0 : 1);
    await expect(text("On the Cloud Computer")).toBeVisible();
    if (shots) await page.screenshot({ path: join(shots, `p3-${state}.png`), fullPage: true, animations: "disabled" });
    await expect(button("Add to cloud")).toHaveCount(0);
    if (state === "cloud-only") {
      // The person's cloud run actions edit in the same cards as this Mac's.
      const runActions = projectPage.locator("section").filter({ hasText: "Private to you, in every cloud workspace you create or open." }).last();
      await expect(runActions.getByRole("textbox", { name: "Action name" })).toHaveValue("Dev server");
      await expect(runActions.getByRole("button", { name: "Add action" })).toBeVisible();
      await expect(runActions.getByRole("switch", { name: "Auto-run after setup" })).toHaveCount(1);
      await expect(runActions.getByRole("button", { name: "Copy from this Mac" })).toHaveCount(0);
      if (shots) {
        await runActions.scrollIntoViewIfNeeded();
        await runActions.screenshot({ path: join(shots, "p3-cloud-run-actions.png"), animations: "disabled" });
      }
      await expect(text("Not on this Mac")).toBeVisible();
      await expect(text("/fixture/cloud-settings")).toHaveCount(0);
      await expect(text("Managed by admins")).toHaveCount(0);
      expect(await sideHeadings()).not.toContain("This Mac");
      await button("Clone to this Mac").click();
      expect(await page.evaluate(() => window.repoSettingsCloneRequests.at(-1)))
        .toEqual({ placement: "local", url: "https://github.com/example/cloud-only.git" });
    } else {
      await expectProjectFolder();
      await expect(text("/fixture/cloud-settings").first()).toBeVisible();
      await expect(text("Not on this Mac")).toHaveCount(0);
      await expect(button("Clone to this Mac")).toHaveCount(0);
      const admin = state === "both-admin";
      // Owners edit both sides under This Mac and Cloud; members read the cloud side as rows.
      const headings = await sideHeadings();
      expect(headings).toContain("This Mac");
      expect(headings).toContain("Cloud");
      await expect(text("Managed by admins")).toHaveCount(admin ? 0 : 2);
      await expect(projectPage.getByRole("textbox", { name: "example/cloud-settings branch" })).toHaveCount(admin ? 1 : 0);
      await expect(projectPage.getByRole("textbox", { name: "example/cloud-settings setup command" })).toHaveCount(admin ? 1 : 0);
    }
  }
  check("A joined project page shows both places to owners, a read-only cloud side to members, and Clone to this Mac for a cloud-only repository", true);
  check("The unified Folder section keeps identity and shows the personal workspace path for Personal Local and joined projects", true);

  const longFolder = `/Users/sam/code/${"X".repeat(160)}-shop`;
  await page.evaluate(async (repoRoot) => {
    const { upsertProject } = await import("/apps/desktop/src/renderer/state/projects-store.ts");
    const { notifyProjectsChanged } = await import("/apps/desktop/src/renderer/state/use-projects.ts");
    upsertProject({ repoRoot, name: "shop", originUrl: "https://github.com/example/cloud-settings.git" });
    notifyProjectsChanged();
    await window.repoSettingsOpenProject("both-admin");
  }, longFolder);
  const places = projectPage.locator("section").filter({
    has: page.getByRole("heading", { name: "Where it runs", exact: true }),
  });
  await expect(places.getByText(longFolder, { exact: true })).toBeVisible();
  await expect(places.getByText("/fixture/cloud-settings · Default for new workspaces", { exact: true })).toBeVisible();
  expect(await places.evaluate((section) => section.scrollWidth - section.clientWidth)).toBe(0);
  check("Where it runs keeps long folder names inside the page and identifies the default checkout", true);

  await runCloudEnvironmentSmoke({ page, check });
  await runCloudProjectSettingsSmoke({ page, check });
  await runCloudBranchFieldSmoke({ page, check });
}
