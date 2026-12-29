import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

const ORGANIZATION = "11111111-1111-4111-8111-111111111111", ME = "22222222-2222-4222-8222-222222222222", HOST = "33333333-3333-4333-8333-333333333333";
const id = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, "0")}`;
const src = "/apps/desktop/src/renderer";
let browser: Browser, server: ViteDevServer, cache: string, origin: string;
const listener = createHttpServer();

beforeAll(async () => {
  const directory = path.resolve("node_modules/.cache");
  await mkdir(directory, { recursive: true });
  cache = await mkdtemp(path.join(directory, "machine-sidebar-"));
  server = await createServer({ mode: "ui-smoke", cacheDir: cache, logLevel: "error",
    define: { "import.meta.env.VITE_CONTROL_PLANE_URL": JSON.stringify("https://api.example.test") },
    server: { middlewareMode: true, watch: null, hmr: { server: listener } } });
  listener.on("request", server.middlewares);
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  browser = await chromium.launch();
  // The first load transforms the whole app.
  await (await app()).close();
}, 180_000);
afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (listener.listening) await new Promise<void>(resolve => listener.close(() => resolve()));
  if (cache) await rm(cache, { recursive: true, force: true });
});

type Options = { paired?: boolean; allowed?: boolean; project?: boolean };
/** The whole app over a synthetic main process and control plane: one Local and one Cloud workspace, and one paired computer. */
async function app({ paired = true, allowed = true, project = true }: Options = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultNavigationTimeout(120_000);
  const html = await server.transformIndexHtml("/app.html", `<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="${src}/main.tsx"></script></body></html>`);
  await page.route(`${origin}/app.html`, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.route("https://api.example.test/**", route => {
    const { pathname } = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
    if (pathname === "/v1/me") return json({ user: { id: ME, email: "me@example.test", displayName: "Me", staffRole: null }, organizations: [], teams: [],
      capabilities: { createOrganization: false, ...(allowed && { remoteMachines: true }) } });
    return json({ error: { code: "not_found", message: "Not found" } }, 404);
  });
  await page.addInitScript(({ HOST, ME, ids, paired }) => {
    const calls: { op: string; params?: Record<string, unknown> }[] = [];
    const workspace = (n: number, repositoryId: string, title: string) => ({ workspaceId: ids[n]!, branch: `zeros/${title}`, title, status: "active", repository: { repositoryId, name: repositoryId },
      access: { accessRevision: "r1", owner: { accountId: ME, name: "Me" }, visibility: null } });
    const hosts = paired ? [{ hostId: HOST, name: "studio-linux", hostKeyFingerprint: "aa", carrier: "relay", sshKeyFingerprint: null, lastSeen: 1, repositoryLabels: {}, connected: true, state: null,
      grant: { repositories: { web: ["read", "edit", "run-agent"], tools: ["read"] } }, pairing: "first", organizationId: null }] : [];
    if (hosts[0] && sessionStorage.getItem("expired")) Object.assign(hosts[0], { connected: false, expired: true, unconfirmed: true });
    const github: Record<string, string | null> = { web: "acme/web", tools: null };
    const archived = new Map<string, number>(), priya = { kind: "people", people: [{ person: { accountId: ids[8], name: "Priya" }, agent: true }], confirm: "a".repeat(64) };
    const rows = [workspace(1, "web", "boston"), workspace(2, "tools", "lisbon")];
    let chatTitle = "Fix the menu";
    const read = (operation: string, destination: { workspaceId?: string } | undefined, asked: { archived?: true }) => {
      const row = rows.find(entry => entry.workspaceId === destination?.workspaceId && !archived.has(entry.workspaceId));
      if (operation === "session.operations") return { operations: ["workspace.get", "workspace.list", "chats.list"].map(name => ({ operation: name, revision: 1, state: "available" }))
        .concat({ operation: "workspace.access", revision: 2, state: "available" }, ...["workspace.rename", "chats.rename", "workspace.archive", "workspace.restore"].map(name => ({ operation: name, revision: 1, state: "available" }))) };
      if (operation === "workspace.list") return { workspaces: rows.filter(row => !archived.has(row.workspaceId)).map(row => asked.archived ? { ...row, mayArchive: true } : row), ...(asked.archived && { archived:
        rows.filter(row => archived.has(row.workspaceId)).map(({ status: _, ...row }) => ({ ...row, archivedAt: archived.get(row.workspaceId), mayRestore: true })) }) };
      if (operation === "workspace.get" && row) return row;
      if (operation === "chats.list") return { chats: [{ chatId: ids[9], title: chatTitle, agentId: "opencode", updatedAt: 5 }] };
      if (operation === "workspace.access" && row) return { workspaceId: row.workspaceId, accessRevision: "r1", github: github[row.repository.repositoryId] ?? null, sharing: null,
        may: { capabilities: ["read"], share: false, agents: true, terminal: "none", untrackedFiles: false } };
      return undefined;
    };
    const answers: Record<string, (params: Record<string, unknown>) => unknown> = {
      app_info: () => ({ runtimeMode: "dev", channel: "dev", version: "0.1.0", platform: "darwin", arch: "arm64" }),
      auth_get_access_token: () => ({ access_token: "fixture-only" }),
      auth_get_session_user: () => ({ sub: "fixture", accountId: ME, sessionId: "s", email: "me@example.test", name: "Me", provider: "workos" }),
      remote_hosts_feature: () => ({ enabled: true }),
      remote_hosts_list: () => ({ enabled: true, hosts }),
      remote_hosts_open_workspace: params => ({ ok: true, result: { scope: { placement: "remote", pairingId: "first", hostId: HOST, profileId: ids[7], deviceId: ids[6], grantEpoch: 1,
        workspaceId: params.workspaceId, bindingGeneration: 1, accessRevision: "r1", chatId: ids[9],
        accountId: ME, owner: "personal", ownerId: ME, projectId: "web", repositoryId: "web" } } }),
      remote_hosts_read: params => {
        const result = read(String(params.operation), params.destination as never, (params.params ?? {}) as never);
        return result === undefined ? { ok: false, reason: "not-available" } : { ok: true, result };
      },
      remote_hosts_operate: params => {
        const { title, confirmed } = params.params as { title: string; confirmed?: string[] }, { workspaceId } = params.destination as { workspaceId: string };
        if (params.operation === "workspace.archive") {
          if (!confirmed) return { ok: true, result: { workspaceId, ask: priya } };
          archived.set(workspaceId, Date.now());
          // It says that it is gone before it answers.
          for (const listener of listeners) listener({ kind: "access", hostId: HOST, changed: [], removed: [workspaceId] });
          return { ok: true, result: { workspaceId, archivedAt: archived.get(workspaceId) } };
        }
        if (params.operation === "workspace.restore") { archived.delete(workspaceId); return { ok: true, result: { workspaceId, branch: "zeros/boston", conflicts: 0 } }; }
        if (params.operation === "workspace.rename") rows.find(row => row.workspaceId === workspaceId)!.title = title;
        if (params.operation === "chats.rename") chatTitle = title;
        return { ok: true, result: params.operation === "workspace.rename" ? { workspaceId, title } : params.params };
      },
    };
    const listeners = new Set<(event: unknown) => void>();
    /** The computer passed its limit: main says so, as it says every change of a computer. */
    const expire = (unconfirmed?: boolean) => {
      Object.assign(hosts[0]!, { expired: true, ...(unconfirmed && { unconfirmed }) });
      for (const listener of listeners) listener({ kind: "hosts", enabled: true, hosts: structuredClone(hosts) });
    };
    let sequence = 0;
    const order = () => ({ bootId: ids[5], sequence });
    const send = (body: object) => { for (const listener of listeners) listener({ hostId: HOST, stream: ids[4], seq: sequence++, ...body }); };
    const works = (event: object) => {
      if (!sequence) send({ kind: "sync", mode: "resynced", requests: [],
        snapshot: { order: order(), workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false } });
      send({ kind: "event", order: order(), event: { workspaceId: ids[1], chatId: ids[9], turnId: ids[3], ...event } });
    };
    const startWorkspace = () => {
      const row = workspace(0, "web", "oslo");
      rows.push(row);
      const sender = { accountId: ME, controllerId: ids[6], operationId: ids[7], name: "Me" };
      works({ kind: "message", workspaceId: row.workspaceId, sender, operationId: sender.operationId, text: "List files", state: "running" });
      works({ kind: "permission", workspaceId: row.workspaceId, requestId: ids[2], resolverEpoch: 1, expiresAt: Date.now() + 600_000, title: "Bash: ls" });
    };
    const falls = (silent: boolean, paused?: boolean) => {
      Object.assign(hosts[0]!, { connected: !silent, reconnects: true, paused });
      for (const listener of listeners) listener({ kind: "hosts", enabled: true, hosts: structuredClone(hosts) });
    };
    Object.assign(window, { calls, expire, works, startWorkspace, falls, __ZEROS_NATIVE__: {
      on: (name: string, listener: (event: unknown) => void) => { if (name === "remote-hosts") listeners.add(listener); return () => listeners.delete(listener); },
      invoke: async (op: string, params: Record<string, unknown> = {}) => { calls.push({ op, params }); if (answers[op]) return structuredClone(answers[op](params)); throw new Error(`${op} is unavailable`); },
    } });
  }, { HOST, ME, ids: Array.from({ length: 10 }, (_, n) => id(n)), paired });
  await page.goto(`${origin}/app.html`);
  await page.getByText("My workspaces").first().waitFor({ timeout: 60_000 }).catch(async error => { throw new Error(`${String(error).split("\n")[0]} | ${(await page.locator("body").innerText()).slice(0, 400)}`); });
  if (project) await page.evaluate(`(async () => {
    const { upsertProject } = await import("${src}/state/projects-store.ts");
    const project = upsertProject({ repoRoot: "/fixture/web", originUrl: "https://github.com/acme/web.git", isGitRepository: true });
    const { setWorkspaceRowsForTesting, notifyProjectsChanged } = await import("${src}/state/use-projects.ts");
    setWorkspaceRowsForTesting(project.repoSlug, [{ id: "local-1", path: "/fixture/worktrees/atlanta", repoRoot: "/fixture/web", repoSlug: project.repoSlug, branch: "zeros/atlanta", title: "atlanta",
      baseBranch: "main", status: "in-progress", createdAt: 1, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: 1 },
      { id: "cloud-1", path: "cloud://${ORGANIZATION}/${id(8)}", repoRoot: "/fixture/web", repoSlug: project.repoSlug, branch: "zeros/denver", title: "denver", baseBranch: "main",
        status: "in-progress", createdAt: 1, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: 1 }]);
    notifyProjectsChanged();
  })()`);
  return page;
}

const list = (page: Page) => page.getByRole("region", { name: "Workspaces grouped by repository" });
/** The rows as a person reads them. */
const lines = async (page: Page) => (await list(page).innerText()).split("\n").map(line => line.trim()).filter(Boolean);
const remoteCalls = (page: Page) => page.evaluate(() => (window as unknown as { calls: { op: string; params: { operation?: string } }[] }).calls
  .filter(call => call.op.startsWith("remote_hosts_")).map(call => call.params.operation ?? call.op));

it("lists a paired computer's workspaces under their repositories, and leaves every other row as it was", async () => {
  const [without, page] = await Promise.all([app({ paired: false }), app()]);
  try {
    await page.getByText("boston", { exact: true }).waitFor({ timeout: 10_000 });
    const before = await lines(without), after = await lines(page);
    expect(before.slice(0, 2)).toEqual(["My workspaces", "2"]);
    expect(before.join(" ")).toMatch(/atlanta.*denver/);
    // Its last use isn't known yet, so it ends its project's rows; one no project here stands for has the computer's name for its repository.
    const added = ["boston", "studio-linux", "tools", "1", "lisbon", "studio-linux"];
    expect(after.slice(-added.length)).toEqual(added);
    const counts = (rows: string[]) => rows.map(row => /^\d+$/.test(row) ? "n" : row);
    expect(counts(after.slice(0, -added.length))).toEqual(counts(before));
  } finally { await Promise.all([page.close(), without.close()]); }
}, 60_000);

it("places a new workspace on another computer first while its first message awaits approval", async () => {
  const page = await app();
  try {
    await list(page).getByText("boston", { exact: true }).waitFor();
    await page.evaluate(() => (window as unknown as { startWorkspace(): void }).startWorkspace());
    const row = list(page).locator("[data-active]").filter({ hasText: "oslo" });
    await row.getByText("Needs approval").waitFor({ timeout: 10_000 });
    if (process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR, "new-workspace.png") });
    expect((await lines(page)).filter(line => ["atlanta", "denver", "boston", "oslo"].includes(line))).toEqual(["oslo", "atlanta", "denver", "boston"]);
  } finally { await page.close(); }
}, 60_000);

it("opens one in the ordinary panels", async () => {
  const page = await app();
  try {
    await page.getByRole("button", { name: "Open workspace boston, studio-linux" }).click();
    await page.getByText("Fix the menu").first().waitFor({ timeout: 10_000 });
    expect(await page.getByRole("button", { name: "Open workspace boston, studio-linux" }).getAttribute("aria-current")).toBe("page");
    expect(await remoteCalls(page)).toEqual(expect.arrayContaining(["workspace.get", "chats.list"]));
  } finally { await page.close(); }
}, 60_000);

it("renames one from its row and from the header, and its chat from the list of sessions, as for any other", async () => {
  const page = await app();
  const picture = async (name: string) => {
    if (!process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR) return;
    // Its menu or card fades in.
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR, `${name}.png`) });
  };
  const item = page.getByRole("menuitem", { name: /^Rename/ });
  try {
    const row = page.getByRole("button", { name: "Open workspace boston, studio-linux" });
    await row.click({ button: "right" });
    await picture("remote-row-menu");
    await item.press("Enter");
    await page.getByRole("textbox", { name: "Workspace name" }).fill("Login");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Open workspace Login, studio-linux" }).click();
    const sessions = page.getByRole("navigation", { name: "Sessions" });
    await sessions.getByRole("button", { name: "Fix the menu" }).click({ timeout: 10_000 });
    await picture("remote-session-menu");
    const chat = page.getByRole("textbox", { name: "Rename session" });
    await chat.fill("Fix the form");
    await chat.press("Enter");
    await page.keyboard.press("Escape");
    await sessions.getByText("Fix the form").waitFor({ timeout: 10_000 });
    await page.locator("button[data-workspace-identity]").click();
    const card = page.getByRole("dialog", { name: "Remote workspace details" });
    await card.getByText("studio-linux").waitFor({ timeout: 10_000 });
    await picture("remote-details");
    await card.getByRole("button", { name: "Rename workspace" }).click();
    await card.getByRole("textbox").first().fill("Sign-in");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Open workspace Sign-in, studio-linux" }).waitFor({ timeout: 10_000 });
    expect((await remoteCalls(page)).filter(call => String(call).endsWith(".rename"))).toEqual(["workspace.rename", "chats.rename", "workspace.rename"]);
  } finally { await page.close(); }
}, 60_000);

async function acceptOlderHost(page: Page) {
  await page.getByText("Archive without checking for unsaved work?").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Archive anyway", exact: true }).click();
}

it("archives one from its menu after the question that its computer asks, and brings it back", async () => {
  const page = await app();
  const picture = async (name: string) => {
    if (!process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR) return;
    for (const theme of ["dark", "light"]) {
      await page.evaluate(theme => document.documentElement.setAttribute("data-theme", theme), theme);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR, `${name}-${theme}.png`) });
    }
  };
  const asked = async () => (await page.evaluate(() => (window as unknown as { calls: { op: string; params: { operation?: string; params?: unknown } }[] }).calls.filter(call => call.op === "remote_hosts_operate").map(call => [call.params.operation, call.params.params])));
  const away = page.locator("[data-sidebar-archived]"), item = page.getByRole("menuitem", { name: "Archive" });
  try {
    await page.evaluate(`import("${src}/state/sidebar-list-preferences.ts").then(({ setSidebarView }) => setSidebarView({ showArchived: true }))`);
    const row = page.getByRole("button", { name: "Open workspace boston, studio-linux" });
    await row.click();
    await page.getByText("Fix the menu").first().waitFor({ timeout: 10_000 });
    // This person may only read in the other one's repository.
    await page.getByRole("button", { name: "Open workspace lisbon, studio-linux" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy link" }).waitFor({ timeout: 10_000 });
    expect(await item.count()).toBe(0);
    await page.keyboard.press("Escape");
    await row.click({ button: "right" });
    await item.waitFor({ timeout: 10_000 });
    await picture("remote-archive-menu");
    await item.press("Enter");
    await acceptOlderHost(page);
    const question = page.getByText("Priya’s agent is working here. Archive anyway?");
    await question.waitFor({ timeout: 10_000 });
    await row.waitFor({ timeout: 10_000 });
    expect(await away.count()).toBe(0);
    await picture("remote-archive-question");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await question.waitFor({ state: "detached", timeout: 10_000 });
    expect(await asked()).toEqual([["workspace.archive", {}]]);

    await row.click({ button: "right" });
    await item.press("Enter");
    await acceptOlderHost(page);
    await page.getByRole("button", { name: "Archive", exact: true }).click({ timeout: 10_000 });
    await away.getByText("boston").waitFor({ timeout: 10_000 });
    await row.waitFor({ state: "detached", timeout: 10_000 });
    await page.getByText('Archived "boston"').waitFor({ timeout: 10_000 });
    expect(await away.innerText()).toContain("studio-linux");
    await picture("remote-archive-undo");
    await page.getByRole("button", { name: "Undo" }).click();
    await row.waitFor({ timeout: 10_000 });
    await expect.poll(() => away.count(), { timeout: 10_000 }).toBe(0);
    await page.getByText('Archived "boston"').waitFor({ state: "detached", timeout: 10_000 });

    // From the list it comes back too, but only while its computer is there.
    await row.click({ button: "right" });
    await item.press("Enter");
    await acceptOlderHost(page);
    await page.getByRole("button", { name: "Archive", exact: true }).click({ timeout: 10_000 });
    await away.getByText("boston").waitFor({ timeout: 10_000 });
    const falls = (silent: boolean) => page.evaluate(silent => (window as unknown as { falls(silent: boolean): void }).falls(silent), silent);
    await falls(true);
    await away.getByText("Offline").waitFor({ timeout: 10_000 });
    await picture("remote-archived-offline");
    const before = (await asked()).length;
    await page.getByRole("button", { name: "boston, archived, studio-linux" }).click();
    await page.getByText("Connect to that computer first.").waitFor({ timeout: 10_000 });
    expect(await asked()).toHaveLength(before);
    await falls(false);
    await away.getByText("Offline").waitFor({ state: "detached", timeout: 10_000 });
    await page.getByRole("button", { name: "boston, archived, studio-linux" }).click();
    await row.waitFor({ timeout: 10_000 });
    await expect.poll(() => row.getAttribute("aria-current"), { timeout: 10_000 }).toBe("page");
    expect((await asked()).at(-1)).toEqual(["workspace.restore", {}]);
  } finally { await page.close(); }
}, 90_000);

it("archives one from the Dashboard, lists it as archived there, and brings it back", async () => {
  const page = await app();
  const picture = async (name: string) => {
    if (!process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR) return;
    for (const theme of ["dark", "light"]) {
      await page.evaluate(theme => document.documentElement.setAttribute("data-theme", theme), theme);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR, `${name}-${theme}.png`) });
    }
  };
  const asked = () => page.evaluate(() => (window as unknown as { calls: { op: string; params: { operation?: string } }[] }).calls.filter(call => call.op === "remote_hosts_operate").map(call => call.params.operation));
  const falls = (silent: boolean) => page.evaluate(silent => (window as unknown as { falls(silent: boolean): void }).falls(silent), silent);
  const card = (name: string) => page.locator("[data-dashboard-workspace]").filter({ hasText: name });
  const item = page.getByRole("menuitem", { name: "Archive" }), view = (name: string) => page.getByRole("button", { name: `${name} view`, exact: true }).click();
  const question = page.getByText("Priya’s agent is working here. Archive anyway?"), yes = page.getByRole("button", { name: "Archive", exact: true });
  const archived = page.getByRole("button", { name: "boston, archived, studio-linux" });
  try {
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await card("boston").waitFor({ timeout: 10_000 });
    // This person may only read in the other one's repository: neither its menu nor its row offers it.
    await card("lisbon").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy link" }).waitFor({ timeout: 10_000 });
    expect(await item.count()).toBe(0);
    await page.keyboard.press("Escape");
    await card("boston").click({ button: "right" });
    await picture("dashboard-remote-menu");
    await item.press("Enter");
    await acceptOlderHost(page);
    await question.waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await question.waitFor({ state: "detached", timeout: 10_000 });
    expect(await archived.count()).toBe(0);
    await view("List");
    const button = page.getByRole("button", { name: "Archive boston" });
    await button.waitFor({ timeout: 10_000 });
    expect(await page.getByRole("button", { name: "Archive atlanta" }).count()).toBe(1);
    expect(await page.getByRole("button", { name: "Archive lisbon" }).count()).toBe(0);
    // Nothing can be archived there while it is away. The menu says why.
    await falls(true);
    await button.waitFor({ state: "detached", timeout: 10_000 });
    await card("boston").click({ button: "right" });
    expect(await item.getAttribute("aria-disabled")).toBe("true");
    await page.keyboard.press("Escape");
    await falls(false);
    await button.click({ timeout: 10_000 });
    await acceptOlderHost(page);
    await yes.click({ timeout: 10_000 });
    await archived.waitFor({ timeout: 10_000 });
    expect(await card("boston").count()).toBe(1);
    expect(await card("boston").innerText()).toContain("Archived");
    await picture("dashboard-remote-archived-list");
    await view("Board");
    await archived.waitFor({ timeout: 10_000 });
    expect(await card("boston").count()).toBe(1);
    await picture("dashboard-remote-archived-board");

    // Only its computer can bring it back.
    await falls(true);
    const before = await asked();
    await archived.click();
    await page.getByText("Connect to that computer first.").waitFor({ timeout: 10_000 });
    expect(await asked()).toEqual(before);
    await falls(false);
    await archived.click();
    await page.getByText("Fix the menu").first().waitFor({ timeout: 10_000 });
    expect((await asked()).at(-1)).toBe("workspace.restore");
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await card("boston").waitFor({ timeout: 10_000 });
    expect(await archived.count()).toBe(0);
  } finally { await page.close(); }
}, 90_000);

it("closes the peeked sidebar once one is opened from it, as every other row does", async () => {
  const page = await app();
  try {
    await page.getByRole("button", { name: "Open workspace boston, studio-linux" }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Hide sidebar" }).click();
    await page.getByRole("button", { name: "Workspaces", exact: true }).hover();
    const peek = page.locator("[data-sidebar-peek]");
    await peek.getByRole("button", { name: "Open workspace boston, studio-linux" }).click({ timeout: 10_000 });
    await page.getByText("Fix the menu").first().waitFor({ timeout: 10_000 });
    await expect.poll(() => peek.count(), { timeout: 3_000 }).toBe(0);
  } finally { await page.close(); }
}, 60_000);

it("shows an agent at work there in the row and the tab, and that its computer went away", async () => {
  const page = await app();
  const works = (event: object) => page.evaluate(event => (window as unknown as { works(event: object): void }).works(event), event);
  const watches = () => page.evaluate(() => (window as unknown as { calls: { op: string; params: { hostIds?: string[] } }[] }).calls.filter(call => call.op === "remote_hosts_watch").map(call => call.params.hostIds));
  const watched = async () => (await watches()).at(-1);
  const picture = async (name: string) => { if (process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR, `${name}.png`) }); };
  try {
    const row = list(page).locator("[data-active]").filter({ hasText: "boston" });
    await row.waitFor({ timeout: 10_000 });
    expect(await watched()).toEqual([]);
    await works({ kind: "text", text: "On it" });
    await row.getByText("Working").waitFor({ timeout: 10_000 });
    await expect.poll(watched).toEqual([HOST]);
    await page.getByRole("button", { name: "Open workspace boston, studio-linux" }).click();
    await page.getByRole("tab", { name: "boston" }).getByLabel("Agent working").waitFor({ timeout: 10_000 });
    await picture("remote-working");
    await works({ kind: "permission", requestId: id(2), resolverEpoch: 1, expiresAt: Date.now() + 600_000, title: "Bash: ls" });
    await row.getByText("Needs approval").waitFor({ timeout: 10_000 });
    await picture("remote-needs-approval");
    const before = (await watches()).length;
    await page.evaluate(() => (window as unknown as { falls(silent: boolean): void }).falls(true));
    await row.getByText("Offline").waitFor({ timeout: 10_000 });
    expect(await row.innerText()).not.toMatch(/Working|Needs/);
    // Its workspace is still open, so main is told to go on trying it.
    await expect.poll(async () => (await watches()).slice(before)).toEqual([[HOST]]);
    await picture("remote-offline");
    const falls = (paused: boolean) => page.evaluate(paused => (window as unknown as { falls(silent: boolean, paused: boolean): void }).falls(true, paused), paused);
    await falls(true);
    await row.getByText("Paused by Zeros").waitFor({ timeout: 10_000 });
    expect(await row.innerText()).not.toMatch(/Offline|Working|Needs/);
    await picture("remote-paused");
    await falls(false);
    await row.getByText("Offline").waitFor({ timeout: 10_000 });
  } finally { await page.close(); }
}, 60_000);

it("asks no computer anything for an account that may not use other computers", async () => {
  const page = await app({ allowed: false });
  try {
    expect((await lines(page)).join(" ")).not.toContain("studio-linux");
    expect((await remoteCalls(page)).filter(call => call !== "remote_hosts_feature")).toEqual([]);
  } finally { await page.close(); }
}, 60_000);

it("shows and opens them for someone with no project on this Mac", async () => {
  const page = await app({ project: false });
  try {
    await page.getByRole("button", { name: "Open workspace boston, studio-linux" }).click({ timeout: 10_000 });
    await page.getByText("Fix the menu").first().waitFor({ timeout: 10_000 });
  } finally { await page.close(); }
}, 60_000);

it("takes the content of a computer past its limit off the screen, and its names once nobody confirms the person there", async () => {
  const page = await app();
  try {
    await page.getByRole("button", { name: "Open workspace boston, studio-linux" }).click();
    await page.getByText("Fix the menu").first().waitFor({ timeout: 10_000 });
    await page.evaluate(() => (window as unknown as { expire(): void }).expire());
    await page.getByText("Work on studio-linux is hidden").waitFor({ timeout: 10_000 });
    const shown = await page.locator("body").innerText();
    expect(shown).not.toContain("Fix the menu");
    for (const kept of ["boston", "lisbon", "atlanta"]) expect(shown).toContain(kept);
    await page.evaluate(() => (window as unknown as { expire(unconfirmed: boolean): void }).expire(true));
    await page.getByText("lisbon").first().waitFor({ state: "detached", timeout: 10_000 });
    const left = await page.locator("body").innerText();
    expect(left).not.toContain("boston");
    expect(left).toContain("atlanta");
  } finally { await page.close(); }
}, 60_000);

it("restores the hidden workspace page when the limit passed while the app was closed", async () => {
  const page = await app();
  try {
    await page.getByRole("button", { name: "Open workspace boston, studio-linux" }).click();
    await page.getByText("Fix the menu").first().waitFor({ timeout: 10_000 });
    await page.evaluate(() => sessionStorage.setItem("expired", "yes"));
    await page.reload();
    await page.getByText("Work on studio-linux is hidden").waitFor({ timeout: 10_000 });
    const shown = await page.locator("body").innerText();
    expect(shown).toContain("offline too long");
    expect(shown).not.toContain("Fix the menu");
    expect(shown).not.toContain("boston");
  } finally { await page.close(); }
}, 60_000);
