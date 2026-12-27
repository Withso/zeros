import { expect } from "@playwright/test";
import { expectLinkRowHintReadable, expectListRowTextReadable } from "./ui-smoke-link-row-hint.mjs";

const HARNESS = "/apps/desktop/src/renderer/harnesses/harness-customize.html?servers=redesign";
const SHOTS = process.env.CUSTOMIZE_SMOKE_SHOTS || "";

async function openMcpList(page, url) {
  await page.goto(url);
  await page.getByRole("tab", { name: "MCP servers", exact: true }).click();
  await expect(page.locator("[data-customize-redesign]")).toBeVisible();
  await expect(page.getByRole("button", { name: /^docs/ })).toBeVisible();
}

// The entrance is a 150ms fade and 12px slide; measure where it settles.
const settled = (locator) => locator.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
const row = (page, name) => page.getByRole("button", { name: new RegExp(`^${name}\\b`) });
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/b6-${name}.png` }); };
const skillShot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/b7-${name}.png` }); };

/** The Skills tab: Skills on this computer, Needs attention for a SKILL.md
 * whose front matter isn't closed, the skill drawer, New skill, and read-only Built in and From
 * other tools with Copy to mine. */
async function runSkillsTabSmoke(page, check, url) {
  await page.goto(url);
  await page.getByRole("tab", { name: "Skills", exact: true }).click();
  const skills = page.getByRole("region", { name: "Skills" });
  await expect(skills.getByRole("heading", { name: "Skills on this computer" })).toBeVisible();
  const attention = page.getByRole("region", { name: "Needs attention" });
  await expect(attention.getByRole("button", { name: /^release-notes/ })).toContainText("Front matter isn’t closed.");
  await expect(attention.getByRole("button", { name: "Fix release-notes", exact: true })).toBeVisible();
  await expect(attention.getByRole("button", { name: /^changelog/ })).toContainText("SKILL.md can’t be read");
  await expect(page.getByRole("region", { name: "Built into Zeros" }).getByRole("button", { name: /^zeros-design/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Also on this computer" }).getByRole("button", { name: /^pdf-reader/ })).toContainText("From Claude Code");
  const providers = JSON.parse(await page.locator("#inventory-providers").textContent());
  expect(providers).toEqual(expect.arrayContaining(["zeros", "claude", "codex", "cursor"]));
  await skillShot(page, "list");
  check("Skills lists this computer's skills, Needs attention, Built in and From other tools", true);

  // The drawer: saved as you leave a field, against its revision; Reload in ⋯; Stored last.
  await row(page, "review-changes").click();
  const drawer = page.getByRole("dialog", { name: "review-changes", exact: true });
  await expect(drawer).toBeVisible();
  await settled(drawer);
  await expect(drawer.getByRole("heading", { name: "review-changes" })).toBeFocused();
  await expect(drawer).toContainText(/Stored.*review-changes\/SKILL\.md/);
  await skillShot(page, "drawer");
  const menu = async (item) => {
    await drawer.getByRole("button", { name: "More for review-changes", exact: true }).click();
    await page.getByRole("menuitem", { name: item }).click();
  };
  await drawer.getByLabel("Instructions", { exact: true }).fill("Inspect the diff, then run the tests.");
  await drawer.getByLabel("When to use it", { exact: true }).focus();
  await expect.poll(() => page.locator("#last-write").textContent()).toContain('"expectedRevision":"r1"');
  await expect(drawer).toContainText("Saved");
  await menu("Reload from disk");
  await expect(drawer.getByRole("status").filter({ hasText: "Up to date" })).toBeVisible();
  await page.evaluate(() => window.skillsFixture.touch("review-changes"));
  await menu("Reload from disk");
  await expect(drawer.getByRole("status").filter({ hasText: "Changed on disk" })).toBeVisible();
  await expect(drawer.getByLabel("Instructions", { exact: true })).toHaveValue(/Edited elsewhere\./);
  check("The skill drawer saves on leaving a field against its revision and Reload reports a change on disk", true);

  // Remove from ⋯, with Undo (Cust-Skills-Drawer #3).
  await menu("Remove review-changes");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row(page, "review-changes")).toHaveCount(0);
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "review-changes removed" }).getByRole("button", { name: "Undo" })).toBeVisible();
  await skillShot(page, "removed-undo");
  await page.locator("[data-sonner-toast]").filter({ hasText: "review-changes removed" }).getByRole("button", { name: "Undo" }).click();
  await expect(row(page, "review-changes")).toBeVisible();
  check("Remove takes the skill out and Undo puts it back", true);

  // New skill: the drawer in create mode, the Use switch first; the name stays editable (rename) once created.
  await page.getByRole("button", { name: "New skill", exact: true }).click();
  const create = page.getByRole("dialog", { name: "New skill", exact: true });
  await settled(create);
  await expect(create.getByRole("switch", { name: "Use this skill", exact: true })).toBeChecked();
  await expect(create).not.toContainText("on this computer");
  await create.getByLabel("Name", { exact: true }).fill("triage-issues");
  await create.getByLabel("When to use it", { exact: true }).fill("Triage new issues by area and urgency");
  await create.getByLabel("Instructions", { exact: true }).fill("Label each issue, then summarize.");
  if (SHOTS) await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 10_000 });
  await skillShot(page, "new-skill");
  await create.getByRole("button", { name: "Create skill", exact: true }).click();
  const created = page.getByRole("dialog", { name: "triage-issues", exact: true });
  await expect(created).toBeVisible();
  await expect(created.getByLabel("Name", { exact: true })).toBeEditable();
  await expect(page.locator("#last-write")).toContainText('"expectedRevision":null');
  await page.keyboard.press("Escape");
  await expect(row(page, "triage-issues")).toBeFocused();
  check("New skill creates in the drawer and opens the saved skill", true);

  // Unclosed front matter: Fix opens a card with the front matter; Edit here, its whole text.
  await attention.getByRole("button", { name: "Fix release-notes", exact: true }).click();
  const broken = page.getByRole("dialog", { name: "release-notes", exact: true });
  const problem = broken.locator("[data-skill-problem]");
  await expect(problem).toContainText("SKILL.md needs a fix");
  await expect(problem).toContainText("Front matter isn’t closed.");
  await expect(problem.locator("pre")).toHaveText("---\nname: release-notes\ndescription: Draft release notes");
  await settled(broken);
  await skillShot(page, "needs-attention");
  await broken.getByRole("button", { name: "Edit here", exact: true }).click();
  await expect(broken.getByLabel("Instructions", { exact: true })).toHaveValue(/^---\nname: release-notes/);
  await expect(broken.getByLabel("Instructions", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Unreadable: an Error pill and why, and nothing to edit here.
  await attention.getByRole("button", { name: "Fix changelog", exact: true }).click();
  const unreadable = page.getByRole("dialog", { name: "changelog", exact: true });
  await expect(unreadable.locator("header")).toContainText("Error");
  await expect(unreadable.locator("[data-skill-problem]")).toContainText("SKILL.md can’t be read");
  await expect(unreadable.getByRole("button", { name: "Edit here", exact: true })).toHaveCount(0);
  await settled(unreadable);
  await skillShot(page, "unreadable");
  check("Fix opens a SKILL.md's problem on a card; Edit here opens unclosed front matter's whole text", true);

  // Read-only: a lock pill naming the source; another tool's skill copies to mine.
  // The drawer covers half the island, so close it before picking another row.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await row(page, "zeros-design").click();
  const builtin = page.getByRole("dialog", { name: "zeros-design", exact: true });
  await expect(builtin.locator("[data-skill-source]")).toHaveText("Built into Zeros");
  await expect(builtin.getByRole("button", { name: "Copy to mine", exact: true })).toHaveCount(0);
  await expect(builtin.getByRole("switch", { name: "Use zeros-design", exact: true })).toBeChecked();
  await expect(builtin).toContainText(/Stored at\s*Inside the app/);
  await settled(builtin);
  await skillShot(page, "builtin-drawer");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await row(page, "pdf-reader").click();
  const other = page.getByRole("dialog", { name: "pdf-reader", exact: true });
  await expect(other.locator("[data-skill-source]")).toHaveText("Claude Code");
  await settled(other);
  await skillShot(page, "read-only-drawer");
  await other.getByRole("button", { name: "Copy to mine", exact: true }).click();
  const copied = page.getByRole("dialog", { name: "pdf-reader", exact: true });
  await expect(copied.getByRole("button", { name: "More for pdf-reader", exact: true })).toBeVisible();
  await expect(page.locator('[aria-label="Your skills"]').getByRole("button", { name: /^pdf-reader/ })).toBeVisible();
  await expect.poll(() => page.locator("#last-write").textContent()).toContain('"name":"pdf-reader"');
  check("Read-only skills name their source; Copy to mine creates and opens a Zeros skill", true);
  await page.keyboard.press("Escape");
}

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "33333333-3333-4333-8333-333333333333";
const ATTEMPT = "55555555-5555-4555-8555-555555555555";

/** A signed-in account in one organization, with fixture control-plane
 * replies for its MCP servers and GitHub catalog. */
async function installCloudFixture(page, { role }) {
  const organization = { id: ORG, name: "Acme", slug: "acme", role, isPersonal: false, logo: null, defaultTeamId: null,
    workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false } };
  const me = { user: { id: USER, email: "fixture@example.test", displayName: "Fixture", staffRole: null }, teams: [organization], organizations: [organization] };
  const extension = (id, owner, config, extra = {}) => ({ id, kind: "mcp", owner, repository: null, revision: 1, config,
    secrets: { env: [], headers: [], oauthClientSecret: false }, canEdit: owner === "user" || role !== "member",
    updatedAt: new Date(0).toISOString(),
    // A control plane that keeps members' own tool rules (U9) sends them on every organization row, null for none.
    ...(owner === "organization" ? { memberToolPermissions: null } : {}), ...extra });
  const state = {
    rows: [
      extension("66666666-6666-4666-8666-666666666661", "user", { name: "my-tracker", transport: "http", url: "https://tracker.example.test/mcp", auth: "oauth" }, { oauth: { status: "needs-auth" }, usedIn: { excluded: [] } }),
      extension("66666666-6666-4666-8666-666666666662", "organization", { name: "shared-docs", transport: "http", url: "https://shared.example.test/mcp" }, { usedIn: { excluded: [] } }),
      extension("66666666-6666-4666-8666-666666666663", "organization", { name: "app-search", transport: "http", url: "https://search.example.test/mcp" }, { repository: "acme/app" }),
    ],
    writes: [],
    memberToolRules: [],
    authStarts: 0,
  };
  await page.addInitScript(({ user }) => {
    window.__ZEROS_NATIVE__ = {
      on: () => () => {},
      invoke: async (command, args) => {
        if (command === "auth_get_access_token") return { access_token: "fixture-" + user };
        if (command === "auth_get_session_user") return { sub: user, email: "fixture@example.test", name: "Fixture", provider: "workos" };
        if (command === "app_info") return { version: "0.0.0", runtimeMode: "dev" };
        if (command === "shell_open_url") return;
        if (command === "gh_cloud") {
          if (args.action === "catalog") return { login: "fixture", complete: true, installUrl: "https://github.com/apps/fixture/installations/new",
            installations: [{ id: "77777777-7777-4777-8777-777777777777", accountLogin: "acme", accountType: "Organization", connected: true, suspendedAt: null }] };
          if (args.action === "repositories") return { repositories: [], nextPage: null };
        }
        return null;
      },
    };
  }, { user: USER });
  await page.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (data) => route.fulfill({ contentType: "application/json", body: JSON.stringify(data) });
    if (url.pathname === "/v1/me") return json(me);
    if (url.pathname.endsWith("/mcp/repositories")) return json({ repositories: [{ repository: "acme/app" }, { repository: "acme/site" }] });
    if (url.pathname.endsWith("/mcp/probe")) return json({ status: "connected", toolCount: 2, tools: ["search", "update"],
      stages: [{ stage: "transport", status: "passed" }, { stage: "initialize", status: "passed" }, { stage: "tools", status: "passed" }] });
    if (url.pathname.endsWith("/mcp/oauth/start")) {
      state.authStarts++;
      return json({ attemptId: ATTEMPT, authorizationUrl: "https://identity.example.test/authorize", expiresAt: Date.now() + 60_000 });
    }
    if (url.pathname.endsWith(`/mcp/oauth/${ATTEMPT}`)) {
      if (request.method() === "DELETE") return json({ ok: true });
      for (const row of state.rows) if (row.config.auth === "oauth") row.oauth = { status: "connected" };
      return json({ status: "connected" });
    }
    if (url.pathname.endsWith("/extensions") && request.method() === "GET") return json({ extensions: structuredClone(state.rows) });
    if (url.pathname.endsWith("/mcp/tool-rules") && request.method() === "PUT") {
      const { toolPermissions } = request.postDataJSON();
      const ruled = state.rows.find((row) => url.pathname.includes(`/${row.id}/`));
      state.memberToolRules.push(toolPermissions);
      if (ruled) ruled.memberToolPermissions = toolPermissions;
      return json({ memberToolPermissions: toolPermissions });
    }
    const id = url.pathname.split("/").at(-1);
    if (request.method() === "PUT") {
      const input = request.postDataJSON();
      state.writes.push(input);
      const existing = state.rows.find((row) => row.id === id);
      const saved = extension(id, input.owner, input.config, { repository: input.repository, revision: (existing?.revision ?? 0) + 1 });
      state.rows = [...state.rows.filter((row) => row.id !== id), saved];
      return json({ extension: saved });
    }
    if (request.method() === "DELETE") { state.rows = state.rows.filter((row) => row.id !== id); return json({ ok: true }); }
    return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":{"code":"fixture","message":"Unexpected fixture request"}}' });
  });
  const selectOrganization = () => page.evaluate(async ({ id, snapshot }) => {
    const store = await import("/apps/desktop/src/renderer/features/team/team-store.ts");
    const active = await import("/apps/desktop/src/renderer/features/team/active-team.ts");
    store.acceptOrganizationSnapshot(snapshot);
    active.setActiveOrganizationSelection(id, false);
  }, { id: ORG, snapshot: me });
  return { state, selectOrganization };
}

async function chooseView(page, name) {
  await page.getByRole("button", { name: /^Install MCPs for/ }).click();
  await page.getByRole("menuitemradio", { name: new RegExp(`^${name}`) }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Install MCPs for ${name}`) })).toBeVisible();
}

/** Every kind of server and skill row, read on the fill behind it. */
async function runRowTextSmoke(parent, check) {
  const pairs = {};
  const visit = async (role, run) => {
    const context = await parent.context().browser().newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      const cloud = await installCloudFixture(page, { role });
      await openMcpList(page, new URL(`${HARNESS}&account=signed-in`, parent.url()).href);
      await cloud.selectOrganization();
      await run(page, cloud);
    } finally {
      await context.close();
    }
  };
  const opening = (page, target) => async () => { await target.click(); await expect(page.getByRole("dialog")).toBeVisible(); };
  await Promise.all([
    visit("owner", async (page) => {
      pairs.server = await expectListRowTextReadable(page, row(page, "docs"), { open: opening(page, row(page, "docs")) });
      await chooseView(page, "Acme");
      pairs.add = await expectListRowTextReadable(page, page.locator("[data-customize-add-row]"), { opens: false, dim: true });
      await chooseView(page, "Myself");
      await page.evaluate(() => {
        Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
        window.dispatchEvent(new Event("offline"));
      });
      const saved = row(page, "my-tracker");
      await expect(saved).toContainText("Offline · using saved settings");
      pairs.offline = await expectListRowTextReadable(page, saved, { open: opening(page, saved), dim: true });
    }),
    visit("member", async (page, cloud) => {
      await page.getByRole("tab", { name: "Skills", exact: true }).click();
      const skill = row(page, "review-changes");
      pairs.skill = await expectListRowTextReadable(page, skill, { open: opening(page, skill) });
      await page.getByRole("tab", { name: "MCP servers", exact: true }).click();
      await chooseView(page, "Acme");
      // An admin removes the server a member has open: its row stays, greyed, until its details close.
      await opening(page, row(page, "shared-docs"))();
      cloud.state.rows = cloud.state.rows.filter((entry) => entry.config.name !== "shared-docs");
      await page.evaluate(async () => (await import("/apps/desktop/src/renderer/features/agent-extensions/mcp-cloud-api.ts")).cloudMcpCache.invalidateAll());
      const removed = page.locator("[data-customize-removed-row]");
      await expect(removed).toContainText("Removed by an admin");
      pairs.removed = await expectListRowTextReadable(page, removed, {});
      // Without the computer's engine the skills it last listed are greyed too.
      await page.evaluate(async () => {
        const { RuntimeClient } = await import("/apps/desktop/src/renderer/platform/bridge/ws-client.ts");
        Object.defineProperty(RuntimeClient.prototype, "status", { configurable: true, get: () => "disconnected" });
      });
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: "Skills", exact: true }).click();
      await expect(page.getByText("Can’t reach the engine on this computer")).toBeVisible();
      pairs["offline skill"] = await expectListRowTextReadable(page, skill, { open: opening(page, skill), dim: true });
    }),
  ]);
  check("Server and skill rows stay readable under the pointer and while open, in both themes", true, JSON.stringify(pairs));
}

/** The dev-channel Customize page: views, the server drawer and Add. */
export async function runCustomizeRedesignSmoke({ page: parent, check }) {
  const context = await parent.context().browser().newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const cloud = await installCloudFixture(page, { role: "member" });
    const harness = new URL(`${HARNESS}&account=signed-in`, parent.url()).href;
    await openMcpList(page, harness);
    await cloud.selectOrganization();
    await expect(page.getByRole("button", { name: "Customize scope" })).toHaveCount(0);
    await expect(page.getByRole("tab")).toHaveText(["MCP servers", "Skills"]);
    // This computer serves every organization, so its scope line names none.
    await expect(page.getByText("in Acme", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Only on this computer, in every organization. Cloud chats don’t get them.")).toBeVisible();

    // ── This computer: Needs attention, then the view's servers ──
    const attention = page.getByRole("region", { name: "Needs attention" });
    await expect(attention.getByRole("button", { name: /^gateway-error/ })).toBeVisible();
    await expect(page.getByRole("region", { name: "Found in other tools" }).getByRole("button", { name: /^linear/ })).toBeVisible();
    await shot(page, "this-computer");
    check("This computer lists Needs attention first and servers found in other tools", true);

    // ── The drawer ──
    const docs = row(page, "docs");
    const before = await docs.boundingBox();
    await docs.click();
    const drawer = page.getByRole("dialog", { name: "docs", exact: true });
    await expect(drawer).toBeVisible();
    await settled(drawer);
    await expect(drawer).not.toHaveAttribute("aria-modal", /.*/);
    const host = await page.locator("[data-customize-redesign]").boundingBox();
    const box = await drawer.boundingBox();
    // Half the island (Arun, 15 Dec), at its right edge.
    expect(Math.abs(box.width - host.width / 2)).toBeLessThanOrEqual(1);
    expect(Math.round(box.x + box.width)).toBe(Math.round(host.x + host.width));
    expect(await docs.boundingBox()).toEqual(before);
    await expect(docs).toHaveAttribute("data-selected", "true");
    await expect(page.locator(".bg-scrim")).toHaveCount(0);
    // Focus lands on the drawer's Use switch (Cust-Keyboard #2).
    await expect(drawer.getByRole("switch", { name: "Use docs" })).toBeFocused();
    await expect(drawer.locator("section").last()).toContainText("Metadata");
    await expect(drawer.locator("dl")).toContainText("Streamable HTTP");
    await expect(drawer.locator("dl")).toContainText("This computer");
    await shot(page, "drawer");
    check("A row opens a non-modal drawer half the island wide at its edge without moving the list", true);

    // Edit is its own step from the ··· menu (Cust-MCP-Edit-flows); Save returns to the details.
    await expect(drawer.getByLabel("URL", { exact: true })).toHaveCount(0);
    await drawer.getByRole("button", { name: "More for docs", exact: true }).click();
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Edit docs", exact: true });
    await edit.getByLabel("URL", { exact: true }).fill("https://docs.example/v2/mcp");
    await edit.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => page.locator("#last-write").textContent()).toContain("https://docs.example/v2/mcp");
    await expect(drawer).toBeVisible();
    await expect(drawer.locator("dl")).toContainText("docs.example/v2/mcp");
    check("The drawer edits a This computer server's connection in its own step and saves it", true);

    await row(page, "filesystem").click();
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(page.getByRole("dialog", { name: "filesystem", exact: true }).getByRole("region", { name: "Command", exact: true })).toContainText("npx fixture-files --root .");
    await expect(docs).not.toHaveAttribute("data-selected", /.*/);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(row(page, "filesystem")).toBeFocused();
    check("Another row swaps the drawer; Escape closes it and returns focus", true);

    // Arrows move between rows; Enter opens one with the keyboard ring on its
    // first control (Cust-Keyboard #2).
    await page.keyboard.press("ArrowUp");
    await expect(docs).toBeFocused();
    await page.keyboard.press("Enter");
    const byKeyboard = page.getByRole("dialog", { name: "docs", exact: true });
    await expect(byKeyboard.getByRole("switch", { name: "Use docs" })).toBeFocused();
    await expect.poll(() => byKeyboard.getByRole("switch", { name: "Use docs" }).evaluate((node) =>
      node.matches(":focus-visible") && getComputedStyle(node).outlineStyle !== "none")).toBe(true);
    await shot(page, "drawer-keyboard");
    await page.keyboard.press("Escape");
    await expect(docs).toBeFocused();
    check("Arrows and Enter open the drawer with the keyboard ring on its first control", true);

    // ── The view picker, its dots and Repositories ──
    await page.getByRole("button", { name: /^Install MCPs for/ }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitemradio")).toHaveText([/^This computer/, /^Myself/, /^Acme/]);
    await expect(menu.getByRole("menuitemradio", { name: /^Myself/ }).locator("[data-attention-dot]")).toHaveCount(1);
    await expect(menu.getByRole("menuitemradio", { name: /^Myself/ })).toContainText("Needs attention");
    await expect(menu.getByRole("menuitemradio", { name: /^Acme/ }).locator("[data-attention-dot]")).toHaveCount(0);
    // The trigger names the current view; its row has the selected fill and no tick (D24).
    await expect(menu.getByRole("menuitemradio", { name: /^This computer/ })).toHaveAttribute("aria-checked", "true");
    await expect(menu.getByRole("menuitemradio").locator("svg")).toHaveCount(0);
    check("The view menu draws no tick or count", true);
    await menu.getByRole("menuitem", { name: /^Repositories/ }).hover();
    const search = page.getByRole("combobox", { name: "Search repositories" });
    await expect(search).toBeVisible();
    // GitHub accounts first; Repo A is acme/app checked out here, so it joins that row (Cust-MCP-Repo-view #1).
    await expect(page.getByRole("option", { name: /acme\/app/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /Repo A/ })).toHaveCount(0);
    await expect(page.getByText("From the GitHub accounts connected to Acme and the repositories on this computer.")).toBeVisible();
    // The keys the search owns show once keys are used, not for the pointer (Cust-Keyboard #1, Cust-MCP-Repo-view #1).
    await expect(page.locator("[data-customize-picker-keys]")).toHaveCount(0);
    await search.fill("site");
    await expect(page.getByRole("option")).toHaveText(["acme/site"]);
    await expect(page.locator("[data-customize-picker-keys]")).toHaveText(/to move.*to pick.*back/);
    await expect(page.getByText("From the GitHub accounts connected to Acme and the repositories on this computer.")).toHaveCount(0);
    await search.fill("app");
    await shot(page, "dropdown-repositories");
    await page.getByRole("option", { name: /acme\/app/ }).click();
    // D84: Repo A is acme/app checked out here: its view goes by the GitHub
    // name and lists what the repository gets, plus This computer.
    await expect(page.getByRole("button", { name: /^Install MCPs for acme\/app/ })).toBeVisible();
    check("The picker shows a dot for Myself and searches repositories", true);
    const here = page.getByRole("region", { name: "From your views" });
    await expect(here.getByRole("button", { name: /^shared-docs\s*Acme · / })).toBeVisible();
    await expect(page.getByRole("region", { name: "Only in this repository" }).getByRole("button", { name: /^app-search\s*Acme · / })).toBeVisible();
    await expect(here.getByRole("button", { name: /^docs\s*This computer · / })).toBeVisible();
    await shot(page, "checkout-repository");
    check("A checkout matched by its origin lists its organization repository's servers", true);
    // D83: a member switches Used in here only for their own servers.
    await expect(page.getByRole("switch", { name: "Use my-tracker in acme/app" })).toBeChecked();
    await expect(page.getByRole("switch", { name: "Use shared-docs in acme/app" })).toHaveCount(0);
    if (SHOTS) { await page.getByRole("switch", { name: "Use my-tracker in acme/app" }).scrollIntoViewIfNeeded(); await shot(page, "repository-switch"); }
    check("A repository list offers its Used in switch only where you may change it", true);

    // ── Myself: one sign-in through the control plane ──
    await chooseView(page, "Myself");
    await row(page, "my-tracker").click();
    const mine = page.getByRole("dialog", { name: "my-tracker", exact: true });
    await mine.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect.poll(() => cloud.state.authStarts).toBe(1);
    await expect(mine.locator("[data-mcp-status]")).toHaveText("Connected");
    await expect(page.getByRole("region", { name: "Needs attention" })).toHaveCount(0);
    await expect(mine.locator("dl")).toContainText("You · Myself in Acme");
    check("Myself signs in through the control plane and leaves Needs attention", true);
    await page.keyboard.press("Escape");

    // ── The organization, as a member: read-only, no Add ──
    await chooseView(page, "Acme");
    await expect(page.getByRole("button", { name: "Add server", exact: true })).toHaveCount(0);
    await row(page, "shared-docs").click();
    const shared = page.getByRole("dialog", { name: "shared-docs", exact: true });
    await expect(shared.getByRole("switch", { name: "Use shared-docs" })).toBeDisabled();
    // A member signs in again or copies the configuration: no Edit or Remove.
    await shared.getByRole("button", { name: "More for shared-docs", exact: true }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Reconnect", "Copy configuration"]);
    await page.keyboard.press("Escape");
    await expect(shared.getByText("Connection", { exact: true })).toHaveCount(0);
    // A member makes a tool stricter for themselves, never looser (Cust-MCP-Roles #2, U9); the
    // control plane keeps their own rules. One without them shows locked modes (unit tests).
    await expect(shared).toContainText("Admins set the most it can do. You can make it stricter.");
    const searchTool = shared.getByRole("list", { name: "Tools" }).getByRole("listitem").filter({ hasText: "Search" });
    await expect(searchTool.locator("[data-mcp-tool-locked]")).toHaveCount(0);
    await searchTool.getByRole("radio", { name: "Off", exact: true }).click();
    await expect.poll(() => cloud.state.memberToolRules.length).toBe(1);
    expect(cloud.state.memberToolRules[0]?.tools?.search).toBe("off");
    await expect(searchTool.getByRole("radio", { name: "Off", exact: true })).toBeChecked();
    await expect(shared.locator("dl")).toContainText("Everyone in Acme");
    await expect(shared.locator("[data-mcp-status]")).toHaveText("Connected");
    // The tools say when they were read, and what a member's limits mean (Cust-MCP-States #1, Roles #2).
    await expect(shared.getByRole("heading", { name: "Tools" })).toContainText("Updated just now");
    await settled(shared);
    await shot(page, "org-member");
    check("Members see the organization's servers read-only, without Add, and can make a tool stricter for themselves", true);
    await page.keyboard.press("Escape");

    // The last view is remembered for this organization.
    await page.reload();
    await cloud.selectOrganization();
    await page.getByRole("tab", { name: "MCP servers", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Install MCPs for Acme/ })).toBeVisible();
    check("The last view is remembered per organization", true);

    // ── Add on This computer: paste a URL, duplicate warning ──
    await chooseView(page, "This computer");
    await page.getByRole("button", { name: "Add server", exact: true }).click();
    // Two steps (Cust-MCP-Add): the paste box and Custom server, then the form.
    const pick = page.getByRole("dialog", { name: "Add MCP server", exact: true });
    await expect(pick).toBeVisible();
    await expect(pick.getByRole("button", { name: /^Custom server/ })).toBeVisible();
    await expect(pick.getByRole("button", { name: /^Import from other tools/ })).toBeVisible();
    await expect(pick).toContainText("Adds to This computer: only on this computer, in every organization.");
    await settled(pick);
    await shot(page, "add-drawer");
    for (const name of [/^Custom server/, /^Import from other tools/]) await expectLinkRowHintReadable(page, pick.getByRole("button", { name }));
    // Import is a step of the same drawer, with Back (Cust-MCP-Add-flows #4).
    await pick.getByRole("button", { name: /^Import from other tools/ }).click();
    const importing = page.getByRole("dialog", { name: "Import from other tools", exact: true });
    await expect(importing.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await settled(importing);
    await shot(page, "add-import");
    await importing.getByRole("button", { name: "Back", exact: true }).click();
    await expect(pick.getByRole("button", { name: /^Custom server/ })).toBeVisible();
    const paste = pick.getByLabel("Paste a URL or a config", { exact: true });
    await paste.fill("https://shared.example.test/mcp");
    await paste.press("Enter");
    // A pasted address waits on the first step, without Custom server or the
    // note (Cust-MCP-Add-flows #1).
    await expect(pick).toContainText("Pasting JSON or TOML from another tool lists every server it holds, ready to import.");
    await expect(pick.getByRole("button", { name: /^Custom server/ })).toHaveCount(0);
    await expect(pick).not.toContainText("Adds to");
    await expectLinkRowHintReadable(page, pick.getByRole("button", { name: /^Add as a custom server/ }));
    check("The small text of a row that opens something stays readable under the pointer, in both themes", true);
    await pick.getByRole("button", { name: /^Add as a custom server/ }).click();
    const add = page.getByRole("dialog", { name: "Custom server", exact: true });
    await expect(add.getByLabel("Name", { exact: true })).toHaveValue("shared");
    await expect(add.getByLabel("URL", { exact: true })).toHaveValue("https://shared.example.test/mcp");
    await settled(add);
    await shot(page, "add-custom");
    // Sign in is the default and names the button; without sign-in it's Add server.
    await expect(add.getByRole("button", { name: "Add and sign in", exact: true })).toBeVisible();
    await add.getByRole("radiogroup", { name: "Authentication" }).getByRole("radio", { name: "None", exact: true }).click();
    await add.getByRole("button", { name: "Add server", exact: true }).click();
    // Asked once in the drawer, D37's words; one Cancel, and Add server adds anyway (Q6 A).
    await expect(add.getByRole("alert")).toHaveText("Acme already shares this server. Add your own copy anyway?");
    await expect(add.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(1);
    await add.getByRole("button", { name: "Add server", exact: true }).click();
    // The drawer stays and turns into the new server's (Cust-MCP-Add-flows #3).
    await expect(page.getByRole("dialog", { name: "shared", exact: true })).toBeVisible();
    await expect(row(page, "shared")).toBeVisible();
    await expect.poll(() => page.locator("#last-write").textContent()).toContain("https://shared.example.test/mcp");
    check("Add takes a pasted URL, warns about the same address in another view, then adds", true);

    // ── Remove ──
    await page.getByRole("dialog", { name: "shared", exact: true }).getByRole("button", { name: "More for shared", exact: true }).click();
    await page.getByRole("menuitem", { name: "Remove shared", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(row(page, "shared")).toHaveCount(0);
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "shared removed from" })).toBeVisible();
    check("Remove takes the server out at once", true);

    // ── Offline: saved settings, editing locked ──
    await page.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
      window.dispatchEvent(new Event("offline"));
    });
    await chooseView(page, "Myself");
    await expect(page.getByRole("status").filter({ hasText: "Can’t reach Zeros. Servers on this computer still work." })).toBeVisible();
    // Add stays enabled: This computer still takes a server (Cust-MCP-Page-states #2).
    await expect(page.getByRole("button", { name: "Add server", exact: true })).toBeEnabled();
    await expect(row(page, "my-tracker")).toContainText("Offline · using saved settings");
    await shot(page, "offline");
    await row(page, "my-tracker").click();
    await expect(page.getByRole("dialog", { name: "my-tracker" }).getByRole("switch")).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
      window.dispatchEvent(new Event("online"));
    });
    check("Offline warns with Retry, keeps the saved list and Add, and locks editing", true);

    // ── Signed out: Myself asks to sign in, This computer works ──
    await page.unroute("**/v1/**");
    await page.goto(new URL(HARNESS, parent.url()).href);
    await page.getByRole("tab", { name: "MCP servers", exact: true }).click();
    await expect(page.locator("[data-customize-signed-out]")).toHaveCount(0);
    await expect(row(page, "docs")).toBeVisible();
    await chooseView(page, "Myself");
    await expect(page.locator("[data-customize-signed-out]")).toBeVisible();
    await shot(page, "signed-out");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.customizeSignIns.length)).toBe(1);
    await chooseView(page, "This computer");
    await expect(row(page, "docs")).toBeVisible();
    check("Signed out, Myself shows Sign in while This computer keeps working", true);

    // ── First run and a gateway that can't start (Cust-MCP-Page-states #3, #4) ──
    const base = HARNESS.split("?")[0];
    await page.goto(new URL(`${base}?servers=empty`, parent.url()).href);
    await page.getByRole("tab", { name: "MCP servers", exact: true }).click();
    await chooseView(page, "This computer");
    const offer = page.locator("[data-customize-import-offer]");
    await expect(offer).toContainText("4 servers found in Cursor and Claude Code");
    await expect(offer).toContainText("figma, postgres, sentry, context7");
    await expect(page.locator("[data-customize-empty]")).toHaveText("No servers yet");
    await expect(page.getByRole("region", { name: "Found in other tools" })).toHaveCount(0);
    await shot(page, "first-run");
    check("A first run offers to import what other tools have, above No servers yet", true);
    await page.goto(new URL(`${base}?gateway=down`, parent.url()).href);
    await page.getByRole("tab", { name: "MCP servers", exact: true }).click();
    await chooseView(page, "This computer");
    await expect(page.getByRole("alert").filter({ hasText: "Zeros couldn’t start the tool gateway on this computer" })).toBeVisible();
    await expect(row(page, "gateway-error")).toContainText("Paused on this computer");
    await expect(page.getByRole("region", { name: "Needs attention" })).toHaveCount(0);
    await shot(page, "gateway-down");
    check("A gateway that can't start pauses its servers under one warning with Retry", true);

    await runSkillsTabSmoke(page, check, new URL(HARNESS, parent.url()).href);
    await runRowTextSmoke(parent, check);

    // The legacy page stays reachable with the flag pinned off.
    await page.goto(new URL(`${HARNESS}&feature-off=customize-redesign`, parent.url()).href);
    await expect(page.getByRole("button", { name: "Customize scope" })).toBeVisible();
    await expect(page.locator("[data-customize-redesign]")).toHaveCount(0);
    check("feature-off=customize-redesign keeps the legacy Customize page", true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

/** Under 880px of island the drawer fills it like a page with Back; the list
 * behind is inert and keeps its scroll, and resizing keeps the item open. */
export async function runCustomizeRedesignNarrowSmoke({ page, check, harnessBase }) {
  await openMcpList(page, `${harnessBase}/harness-customize.html?servers=redesign&sidebar`);
  const list = page.locator("[data-customize-redesign] > div").first();
  await list.evaluate((node) => { node.scrollTop = 160; });
  const scrolled = await list.evaluate((node) => node.scrollTop);
  expect(scrolled).toBeGreaterThan(0);

  await row(page, "tools-6").click();
  const drawer = page.getByRole("dialog", { name: "tools-6", exact: true });
  await expect(drawer).toHaveAttribute("data-side-drawer", "full");
  await settled(drawer);
  const host = await page.locator("[data-customize-redesign]").boundingBox();
  expect(await drawer.boundingBox()).toEqual(host);
  await expect(list).toHaveAttribute("inert", "");
  // ← and × both stay in the full mode (Cust-MCP-Drawer-sizes).
  await expect(drawer.getByRole("button", { name: "Close", exact: true })).toBeVisible();
  await shot(page, "narrow-drawer");
  check("A narrow island shows the drawer as a page and makes the list inert", true);

  await page.setViewportSize({ width: 1440, height: 700 });
  await expect(drawer).toHaveAttribute("data-side-drawer", "side");
  await expect(list).not.toHaveAttribute("inert", /.*/);
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect(drawer).toHaveAttribute("data-side-drawer", "full");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  check("Resizing across 880px swaps modes and keeps the same item open", true);

  await drawer.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row(page, "tools-6")).toBeFocused();
  expect(await list.evaluate((node) => node.scrollTop)).toBe(scrolled);
  check("Back returns to the list at the same scroll with the row focused", true);

  // The Add drawer fills a narrow island too, and Cancel returns to Add.
  await page.getByRole("button", { name: "Add server", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add MCP server", exact: true });
  await expect(add).toHaveAttribute("data-side-drawer", "full");
  // Custom server's Back returns to the first step; the first step's Back closes.
  await add.getByRole("button", { name: /^Custom server/ }).click();
  const custom = page.getByRole("dialog", { name: "Custom server", exact: true });
  await custom.getByRole("button", { name: "Back", exact: true }).click();
  await expect(add).toBeVisible();
  await add.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add server", exact: true })).toBeFocused();
  check("The Add drawer fills a narrow island; Back steps back, then returns focus to Add", true);

  // A skill drawer fills a narrow island too, and Back returns to its row.
  await page.getByRole("tab", { name: "Skills", exact: true }).click();
  await row(page, "review-changes").click();
  const skill = page.getByRole("dialog", { name: "review-changes", exact: true });
  await expect(skill).toHaveAttribute("data-side-drawer", "full");
  await skill.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row(page, "review-changes")).toBeFocused();
  check("A skill drawer fills a narrow island and Back returns to its row", true);
}
