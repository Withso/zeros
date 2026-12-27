import { expect } from "@playwright/test";

/** A saved project whose list is late, unreadable or without it. Settings shows which, and only a read list may drop the choice. */
export async function runSettingsSavedProjectSmoke({ page, check, harnessBase }) {
  const organizationId = "11111111-1111-4111-8111-111111111111", api = `https://api.example.test/v1/cloud-v2/organizations/${organizationId}`;
  const cloudProject = (digit, name) => ({ id: `88888888-8888-4888-8888-88888888888${digit}`, name, canEdit: true, level: "organization", ownerUserId: null,
    repositories: [1, 2, 3].map(n => ({ repository: `example/${name.toLowerCase().replace(" ", "-")}-${n}`, repositoryId: `${digit}${n}`, connectionId: null, defaultBranch: null, setup: "pnpm install", setupScript: null, position: n })) });
  const shop = cloudProject(1, "Harbor Shop"), site = cloudProject(2, "Harbor Site"), saved = `project:cloud:${shop.id}`;
  let answer = [shop, site], reads = 0, writes = 0, hold = Promise.resolve(), release = () => {};
  const holdList = () => { hold = new Promise(resolve => { release = resolve; }); };
  await page.addInitScript(() => {
    if (!location.pathname.endsWith("/harness-repo-settings.html")) return;
    window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async command => command === "auth_get_access_token" ? { access_token: "synthetic-saved-project-session" }
      : command === "auth_get_session_user" ? { sub: "fixture", email: "fixture@example.test", name: "Fixture", provider: "workos" } : null };
  });
  await page.route(`${api}/**`, async route => {
    const path = route.request().url().slice(api.length);
    if (route.request().method() !== "GET") writes++;
    if (path === "/cloud-projects") {
      reads++;
      await hold;
      return answer ? route.fulfill({ json: { projects: answer, personalAllowed: true, canCreateOrganization: true, limits: { personal: 20, repositories: 10 } } })
        : route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "synthetic outage detail" } } });
    }
    if (path === "/github/connections") return route.fulfill({ json: { organization: [], personal: [], solo: false } });
    return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Fixture route not found" } } });
  });
  const rail = page.getByRole("tablist", { name: "Settings sections" }), content = page.locator(".settings-type-scale"), scroller = content.locator("..");
  const entry = name => rail.getByRole("tab", { name, exact: true }).last();
  const heading = name => expect(content.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
  const loading = content.getByRole("status", { name: "Project" }), retry = content.getByRole("button", { name: "Retry" });
  const kept = () => page.evaluate(id => Object.values(localStorage).some(value => value.includes(id)), saved);
  const link = selection => page.evaluate(value => window.repoSettingsOpenSelection(value), selection);
  const top = () => scroller.evaluate(element => Math.round(element.scrollTop));
  const scrollTo = async value => { await scroller.hover(); await page.mouse.wheel(0, value - await top()); await expect.poll(top).toBe(value); };
  // What the title bar's Back and Forward call.
  const step = direction => page.evaluate(async direction =>
    (await import("/apps/desktop/src/renderer/shell/settings-navigation-history.ts")).stepSettingsHistory(direction), direction);
  const open = async selection => {
    await page.goto(`${harnessBase}/harness-repo-settings.html`);
    await page.waitForFunction(() => typeof window.repoSettingsOpenSelection === "function");
    reads = 0;
    await link(selection);
  };
  try {
    holdList();
    await open("user:appearance");
    await heading("Appearance");
    await scrollTo(200);
    await link(saved);
    await expect(loading).toBeVisible();
    await expect(loading).toHaveAttribute("aria-busy", "true");
    await expect(content.locator("h1:visible")).toHaveCount(0);
    await expect(rail.locator('[role="tab"][data-state="active"]')).toHaveCount(0);
    release();
    await heading(shop.name);
    await expect(loading).toHaveCount(0);
    // Appearance was scrolled in the same scroller, and the project is long enough to have kept that.
    expect(await scroller.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(200);
    await expect.poll(top).toBe(0);
    await scrollTo(121);
    await entry("Appearance").click();
    await heading("Appearance");
    await expect.poll(top).toBe(200);
    await link(saved);
    await heading(shop.name);
    await expect.poll(top).toBe(121);
    check("A saved project shows that it is loading, opens at the top when its list arrives and then keeps its own place", true);

    answer = null;
    await open(saved);
    await expect(retry).toBeVisible();
    await expect(content.getByRole("alert")).toHaveText(/Couldn’t load the project/);
    await expect(page.getByText("synthetic outage detail")).toHaveCount(0);
    expect([reads, await kept()]).toEqual([2, true]);
    await entry("Appearance").click();
    await heading("Appearance");
    await link(saved);
    await expect(retry).toBeVisible();
    answer = [shop, site];
    holdList();
    const before = reads;
    await retry.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(retry).toHaveAttribute("aria-busy", "true");
    await expect(retry).toBeFocused();
    expect(reads).toBe(before + 1);
    release();
    await heading(shop.name);
    expect(reads).toBe(before + 1);
    check("A list that can't be read offers one Retry, which reads once and opens the project", true);

    answer = [site];
    await open(saved);
    await heading("Agents");
    await expect(entry(site.name)).toBeVisible();
    expect(await kept()).toBe(false);
    await entry(site.name).click();
    await heading(site.name);
    await link(saved);
    await heading("Agents");
    expect([reads, writes, await kept()]).toEqual([1, 0, false]);
    check("A list without the project leads to the usual first page, also from an old link", true);

    // The list says so only after another page was chosen. Back finds the project gone, and Forward still leads on.
    holdList();
    await open(saved);
    await expect(loading).toBeVisible();
    await entry("Appearance").click();
    await heading("Appearance");
    release();
    await expect(entry(site.name)).toBeVisible();
    await heading("Appearance");
    expect(await step(-1)).toBe(true);
    await heading("Agents");
    expect(await step(1)).toBe(true);
    await heading("Appearance");
    expect(await step(1)).toBe(false);
    expect(await step(-1)).toBe(true);
    await heading("Agents");
    expect([reads, writes, await kept()]).toEqual([1, 0, false]);
    check("Back to a project that is gone keeps the way forward", true);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
}
