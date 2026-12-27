import { expect } from "@playwright/test";

/** Every Settings page returns to where this owner left it. Project pages share one scroller with the sections. */
export async function runSettingsProjectScrollSmoke({ page, check, harnessBase }) {
  const organizationId = "11111111-1111-4111-8111-111111111111", api = `https://api.example.test/v1/cloud-v2/organizations/${organizationId}`;
  const cloudProject = (digit, name) => ({ id: `88888888-8888-4888-8888-88888888888${digit}`, name, canEdit: true, level: "organization", ownerUserId: null,
    repositories: [1, 2, 3, 4].map(n => ({ repository: `example/${name.toLowerCase().replace(" ", "-")}-${n}`, repositoryId: `${digit}${n}`, connectionId: null, defaultBranch: null, setup: "pnpm install", setupScript: null, position: n })) });
  const shop = cloudProject(1, "Harbor Shop"), site = cloudProject(2, "Harbor Site");
  const projects = { projects: [shop, site], personalAllowed: true, canCreateOrganization: true, limits: { personal: 20, repositories: 10 } }, connections = { organization: [], personal: [], solo: false };
  let list = Promise.resolve(), release = () => {};
  await page.addInitScript(() => {
    if (!location.pathname.endsWith("/harness-repo-settings.html")) return;
    window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async command => command === "auth_get_access_token" ? { access_token: "synthetic-settings-scroll-session" }
      : command === "auth_get_session_user" ? { sub: "fixture", email: "fixture@example.test", name: "Fixture", provider: "workos" } : null };
  });
  await page.route(`${api}/**`, async route => {
    const path = route.request().url().slice(api.length);
    if (path === "/cloud-projects") { await list; return route.fulfill({ json: projects }); }
    if (path === "/github/connections") return route.fulfill({ json: connections });
    return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Fixture route not found" } } });
  });
  const rail = page.getByRole("tablist", { name: "Settings sections" }), scroller = page.locator(".settings-type-scale").locator("..");
  const entry = name => rail.getByRole("tab", { name, exact: true }).last();
  const top = () => scroller.evaluate(element => Math.round(element.scrollTop));
  const scrollTo = async value => { await scroller.hover(); await page.mouse.wheel(0, value - await top()); await expect.poll(top).toBe(value); };
  const heading = name => expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
  const visit = async (name, expected) => { await entry(name).click(); await heading(name); await expect.poll(top).toBe(expected); };
  const openHarness = async () => {
    await page.goto(`${harnessBase}/harness-repo-settings.html`);
    await page.waitForFunction(() => typeof window.repoSettingsOpenSelection === "function");
  };
  try {
    await page.setViewportSize({ width: 1100, height: 480 });
    await openHarness();
    await page.evaluate(() => window.repoSettingsOpenSelection("user:general"));
    await expect(entry(shop.name)).toBeVisible();
    await entry("Appearance").click();
    await scrollTo(288);
    await visit(shop.name, 0);
    await scrollTo(121);
    await visit(site.name, 0);
    await scrollTo(177);
    await visit(shop.name, 121);
    await visit("cloud-settings", 0);
    await scrollTo(640);
    await visit(site.name, 177);
    await visit("cloud-settings", 640);
    await visit("Appearance", 288);
    check("Settings opens a project at the top first and returns each project and section to its own position", true);

    // The keyboard stays where it was, and nothing typed is lost on the way.
    await entry(shop.name).focus();
    await page.keyboard.press("Enter");
    await expect.poll(top).toBe(121);
    await expect(entry(shop.name)).toBeFocused();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page.evaluate(id => window.repoSettingsOpenSelection(`project:cloud:${id}`), shop.id);
    await heading(shop.name);
    await expect.poll(top).toBe(121);
    check("Back, a direct link and the keyboard reach a project at its position", true);

    // Personal has the same Mac folders and its own positions.
    await visit("Local", 0);
    await scrollTo(200);
    await page.evaluate(() => window.openLegacyRepoSettingsSection("git"));
    await expect(page.locator("[data-project-page]")).toBeVisible();
    await expect.poll(top).toBe(0);
    await scrollTo(90);
    await page.evaluate(id => window.repoSettingsOpenSelection(`project:cloud:${id}`), site.id);
    await expect.poll(top).toBe(177);
    await visit("Local", 200);
    check("The same folder keeps one position in Personal and another in an organization", true);

    // A saved project waits for the list.
    list = new Promise(resolve => { release = resolve; });
    await openHarness();
    await page.evaluate(id => window.repoSettingsOpenSelection(`project:cloud:${id}`), shop.id);
    await expect(entry(shop.name)).toHaveCount(0);
    await expect(page.locator(".settings-type-scale h1:visible")).toHaveCount(0);
    const surface = await scroller.elementHandle();
    release();
    await heading(shop.name);
    await expect.poll(top).toBe(0);
    expect(await surface.evaluate(element => element.isConnected)).toBe(true);
    await scrollTo(121);
    await visit("Appearance", 0);
    await visit(shop.name, 121);
    check("A project that arrives late starts at the top without remounting Settings", true);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
}
