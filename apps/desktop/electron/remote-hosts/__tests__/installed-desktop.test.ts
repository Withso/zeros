// The installed, signed-in Dev app on a disposable Mac, opening work a
// headless host on that Mac made before the app was installed. Everything goes
// through the app window's own commands. scripts/smoke-installed-engine.mjs
// covers the app's own engine. The same journey also runs without the app,
// over the service its main process uses, so only the window is Mac-only.
// With ZEROS_TEST_RELAY_HOSTS the same app works instead on hosts on other
// machines through Relay; relay-journey.test.ts rehearses that without a Mac.
// With ZEROS_TEST_LIVE_SHARED it is the owner of a computer two people share;
// live-shared.test.ts rehearses that.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { _electron, type ElectronApplication, type Page } from "@playwright/test";
import { expect, it, vi } from "vitest";
import { callHostAdmin } from "../../../src/engine/host/admin-channel";
import { RemoteHostController } from "../controller";
import { controllerResources, directController } from "../direct-controller";
import { RemoteHostsEntitlements } from "../entitlement";
import { openHostAt } from "../local-carrier";
import type { RemoteCallResult } from "../controller";
import { RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent } from "../service";
import { fixtureSealing } from "./controller-fixtures";
import { installedDirectHost } from "./installed-direct-host";
import { connectFromCloudChat } from "./connect-live-app";
import { linkFilesBetweenWorkspaces } from "./file-link-live-app";
import { commandInOtherWorkspace } from "./workspace-live-app";
import { assignedLaunch, createPersonalChat, localChatConditions, ownMacSignIn, packagedWriter, showMachines } from "./installed-own-mac";
import { reportOwnMacFailure, reportRequests } from "./own-mac-diagnostics";
import { chooseModel, localModel, runOwnMacProof, storedWorkspace, visibleOnce, type Model } from "./own-mac-proof";
import { installOpenCode } from "./installed-opencode";
import { manageAgents, serveForAgents } from "./agents-proof";
import { archiveWithSubmodule, lastClicks } from "./last-clicks";
import { servedAfterRefusedStart } from "./first-read-proof";
import { holdsPowerOnlyWhileOn, killedWhileSwitchingOff } from "./power-proof";
import { beRemoved, removeOther, type Account, type Round, type Seat } from "./removal-proof";
import { serveThisMac, useOtherMac } from "./two-mac-proof";
import { contentsOf, engineRows, filesHolding, relayJourney, relayWire } from "./relay-journey-desktop";
import { clickJourney } from "./relay-clicks-desktop";
import { handover, pause } from "./relay-journey-handover";
import { ownerJourney, type Questions } from "./live-shared-desktop";
import { handsAt, picturesOf, turnOnRemote } from "./live-shared-window";

/** The repository's own untyped scripts. */
const script = <T>(name: string) => import(pathToFileURL(resolve("scripts", name)).href) as Promise<T>;
interface Installed {
  assertBuild(plist: unknown): void;
  isolatedEnvironment(root: string, port: number): { data: string; project: string; env: Record<string, string> };
  reserveMacProfile(fixture: unknown): () => void;
  reserveSafeStorage(): () => void;
  refuseRealSignIn(): void;
}

const bundle = process.env.ZEROS_TEST_INSTALLED_APP;
const ownMac = process.env.ZEROS_TEST_OWN_MAC === "1";
/** With two Macs of one person: "serve" on the one whose work is opened, "open" on the other. Or "removed" and "remover". */
const twoMacs = ownMac ? process.env.ZEROS_TEST_TWO_MACS : undefined;
/** The names the hosts were started with, such as `linux,windows`. */
const relayHosts = process.env.ZEROS_TEST_RELAY_HOSTS?.split(",") ?? [];
const liveShared = process.env.ZEROS_TEST_LIVE_SHARED === "1";
const step = (name: string) => console.log(`[installed-desktop] ${name}`);
const caller: RemoteHostsCaller = { contents: 1, document: 1, appWindow: true };
const HOSTED_SIGN_IN = ["dev-app.zeros.build", "api.workos.com", "forwarder.workos.com", ".authkit.app"];

/** A private file the runner writes once and this test removes as it reads it. */
const handedOver = <T>(name: string, waitMs: number) =>
  handover(process.env.ZEROS_TEST_HANDOVER!).take<T>(name, AbortSignal.timeout(waitMs), step);

/** The packaged app under its own profile, and the window commands a person's clicks would send. */
function desktop(executablePath: string, env: Record<string, string>, cwd: string) {
  const events: RemoteHostsEvent[] = [];
  let app: ElectronApplication | undefined;
  let win: Page | undefined;
  let closing = false;
  const invoke = <T>(command: string, args: Record<string, unknown> = {}) => win!.evaluate(
    ({ command, args }) => (globalThis as unknown as { __ZEROS_NATIVE__: { invoke(name: string, args: unknown): Promise<unknown> } })
      .__ZEROS_NATIVE__.invoke(command, args), { command, args }) as Promise<T>;
  const listen = () => win!.evaluate(() => {
    const scope = globalThis as unknown as {
      __ZEROS_NATIVE__: { on(name: string, handler: (event: unknown) => void): unknown };
      recordRemote(event: unknown): Promise<void>;
    };
    scope.__ZEROS_NATIVE__.on("remote-hosts", event => void scope.recordRemote(event));
  });
  const hosts = () => invoke<ReturnType<RemoteHostsService["hosts"]>>("remote_hosts_list");
  const api = {
    events, invoke, hosts,
    get window() { return win!; },
    get application() { return app!; },
    async launch(assigned = false, started?: (app: ElectronApplication) => Promise<void>, args: string[] = []) {
      app = await _electron.launch({ executablePath, args, env: assigned ? assignedLaunch(env) : env, cwd, timeout: 80_000 });
      await started?.(app);
      if (!assigned) await app.evaluate(({ dialog, shell }) => {
        const real = dialog.showMessageBox.bind(dialog) as (...args: unknown[]) => Promise<{ response: number; checkboxChecked: boolean }>;
        const asked = (globalThis as { githubQuestions?: unknown[] }).githubQuestions ??= [];
        dialog.showMessageBox = (async (...args: unknown[]) => {
          const { message, detail, buttons } = args.at(-1) as { message: string; detail: string; buttons: string[] };
          if (message === "Allow remote access to this Mac?") {
            const questions = (globalThis as { macQuestions?: string[] }).macQuestions ??= [], n = questions.push("asked") - 1;
            const answer = await real(...args);
            questions[n] = buttons[answer.response]!;
            return answer;
          }
          if (!message.startsWith("Use GitHub on ")) return real(...args);
          // macOS draws this one, and a person answers it.
          asked.push({ message, detail, buttons });
          return real(...args);
        }) as typeof dialog.showMessageBox;
        shell.openExternal = async url => { (globalThis as { openedUrl?: string }).openedUrl = url; };
      });
      win = await app.firstWindow({ timeout: 60_000 });
      await win.waitForSelector("#root > *", { state: "attached", timeout: 60_000 });
      await win.exposeFunction("recordRemote", (event: RemoteHostsEvent) => { events.push(event); });
      await listen();
    },
    async quit(choice = "Keep in Background") {
      await app!.evaluate(({ dialog }, choice) => {
        const show = dialog.showMessageBox.bind(dialog);
        dialog.showMessageBox = (async (...args: Parameters<typeof show>) => {
          const buttons = args.at(-1) as { buttons?: string[] };
          const index = buttons.buttons?.indexOf(choice) ?? -1;
          if (index < 0 || !buttons.buttons?.includes("Quit Completely")) return show(...args);
          return { response: index, checkboxChecked: false };
        }) as typeof dialog.showMessageBox;
      }, choice);
      const child = app!.process();
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
      await app!.close();
      await exited;
      app = win = undefined;
    },
    async signIn(account: { email: string; password: string }, again = 2): Promise<void> {
      await app!.evaluate(() => { delete (globalThis as { openedUrl?: string }).openedUrl; });
      await win!.getByRole("button", { name: "Sign in" }).first().click();
      const opened = () => app!.evaluate(() => (globalThis as { openedUrl?: string }).openedUrl);
      await expect.poll(opened, { timeout: 30_000 }).toBeTruthy();
      const { startEgressGuard } = await script<{ startEgressGuard(options: object): Promise<{ url: string; close(): Promise<void> }> }>("native-alpha/egress.mjs");
      const { completeHostedSignIn } = await script<{ completeHostedSignIn(input: object): Promise<{ link: string }> }>("native-alpha/signin.mjs");
      const proxy = await startEgressGuard({ allowed: HOSTED_SIGN_IN });
      try {
        const { link } = await completeHostedSignIn({ ...account, authorizeUrl: (await opened())!, proxyUrl: proxy.url });
        await app!.evaluate(({ app }, url) => { app.emit("open-url", { preventDefault() {} }, url); }, link);
      } finally { await proxy.close(); }
      // A new account has no workspaces yet, so there is no Home to open.
      // Signed in again, the app is where it was left, which can be Settings.
      const home = win!.getByText("My workspaces").or(win!.locator('nav[aria-label="Settings sections"]')).filter({ visible: true }).first();
      // A busy server ends the attempt with a message and the button back. A person presses it again.
      const failed = win!.getByRole("button", { name: "Sign in", exact: true }).first();
      await home.or(failed.and(win!.locator(":enabled"))).first().waitFor({ timeout: 90_000 });
      if (await home.isVisible()) return;
      if (!again) throw new Error("Sign in failed");
      await pause(2_000, AbortSignal.timeout(10_000));
      return this.signIn(account, again - 1);
    },
    /** By the staff switch in Settings. Main still checks the account's role. */
    async turnOnRemote() {
      await turnOnRemote(win!);
      await win!.reload({ waitUntil: "domcontentloaded" });
      await win!.waitForSelector("#root > *", { state: "attached", timeout: 60_000 });
      await listen();
      await expect.poll(async () => (await hosts()).enabled, { timeout: 60_000, interval: 500 }).toBe(true);
    },
    attached: (hostId: string, timeout = 60_000) => expect.poll(async () => (await hosts()).hosts, { timeout, interval: 500 })
      .toMatchObject([{ hostId, carrier: "local", connected: true }]),
  };
  const read = async (...args: Parameters<RemoteHostsService["read"]>) => {
    const [, hostId, operation, destination, params] = args;
    return invoke<RemoteCallResult>("remote_hosts_read", { hostId, operation, ...(destination ? { destination } : {}), params });
  };
  // What installOpenCode's journey needs of the service, sent from the window instead.
  const service = {
    read,
    operate: (...[, hostId, operation, destination, params]: Parameters<RemoteHostsService["operate"]>) =>
      invoke("remote_hosts_operate", { hostId, operation, destination, params }),
    pending: (_: RemoteHostsCaller, hostId: string) => invoke("remote_hosts_pending", { hostId }),
    contentsEnded: () => { closing = true; },
    async answer(...[, hostId, answer, response]: Parameters<RemoteHostsService["answer"]>) {
      if (closing) await invoke("remote_hosts_feature", { enabled: false });
      return invoke("remote_hosts_answer", { hostId, answer, response });
    },
    /** After `contentsEnded`: the person quit with an approval waiting, and opened the app again. */
    async connect(_: RemoteHostsCaller, hostId: string) {
      if (!closing) return { ok: true };
      closing = false;
      await api.quit();
      await api.launch();
      await api.attached(hostId);
      return { ok: true };
    },
  } as unknown as RemoteHostsService;
  return { ...api, get window() { return win!; }, get application() { return app; }, service };
}

type Desktop = Pick<ReturnType<typeof desktop>, "events" | "service" | "launch" | "quit" | "attached"> & {
  hosts(): Promise<ReturnType<RemoteHostsService["hosts"]>>;
};

/** Main's service in this process, opened and closed as the app opens and quits. */
function mainService(home: string, account = randomUUID()): Desktop {
  const events: RemoteHostsEvent[] = [];
  const controller = directController(home, account, fixtureSealing());
  let current: RemoteHostsService | undefined;
  let closing = false;
  const app: Desktop = {
    events, hosts: async () => current!.hosts(caller),
    async launch() {
      const identity = { account, session: randomUUID() };
      const authorizer = new RemoteHostsEntitlements({ api: () => "https://example.invalid", lookup: async () => ({ accountId: account, staffRole: "developer" }) });
      await authorizer.ensure(identity);
      current = new RemoteHostsService({ controller: () => controller, authorizer, identity: () => identity, emit: (_, event) => events.push(event) });
      expect(current.setEnabled(caller, true)).toEqual({ enabled: true });
    },
    async quit() { current?.contentsEnded(caller.contents); current = undefined; },
    attached: (hostId, timeout = 60_000) => expect.poll(() => current!.hosts(caller).hosts, { timeout, interval: 500 })
      .toMatchObject([{ hostId, carrier: "local", connected: true }]),
    service: {
      read: (...args: Parameters<RemoteHostsService["read"]>) => current!.read(...args),
      operate: (...args: Parameters<RemoteHostsService["operate"]>) => current!.operate(...args),
      pending: (...args: Parameters<RemoteHostsService["pending"]>) => current!.pending(...args),
      contentsEnded: () => { closing = true; },
      async answer(...args: Parameters<RemoteHostsService["answer"]>) {
        if (closing) current!.setEnabled(caller, false);
        return current!.answer(...args);
      },
      async connect(_: RemoteHostsCaller, hostId: string) {
        if (!closing) return { ok: true };
        closing = false;
        await app.quit();
        await app.launch();
        await app.attached(hostId);
        return { ok: true };
      },
    } as unknown as RemoteHostsService,
  };
  return app;
}

const archive = process.env.ZEROS_TEST_OPENCODE_ARCHIVE;

type Host = Awaited<ReturnType<typeof installedDirectHost>>;
/** `open` brings a freshly installed app to the point where it may attach; `relist` follows a host restart. */
async function journey(host: Host, app: Desktop, home: string, open: () => Promise<void>, relist = () => {}) {
  const openCode = await installOpenCode(host, { archive: archive! });
  let earlier: RemoteHostController | undefined;
  try {
    const { hostId, profileId } = JSON.parse(host.cli("host", "status", "--json")) as { hostId: string; profileId: string };
    step("a device paired before the app made work here");
    earlier = new RemoteHostController({ ...controllerResources(join(host.staging, "earlier"), "earlier", fixtureSealing()), openLocal: () => openHostAt(host.profile) });
    const paired = await earlier.pair({ carrier: "local", profileId, controllerName: "Earlier", confirmCode: async () => true, onWaiting: view => {
      void (async () => {
        for (;;) {
          const pending = await callHostAdmin(host.profile, { op: "pairing.pending" });
          const mine = pending.ok && "pairings" in pending ? pending.pairings.find(entry => entry.controllerKey === view.controllerKey && entry.state === "confirmed") : undefined;
          if (mine) return callHostAdmin(host.profile, { op: "pairing.approve", pairingId: mine.pairingId, repositories: { web: ["read", "edit", "create-workspace"] } });
        }
      })();
    } });
    expect(paired.ok).toBe(true);
    const before = await earlier.connect(hostId);
    if (!before.ok) throw new Error(before.reading.state);
    const created = await before.session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" });
    const { workspaceId } = created.result as { workspaceId: string };
    const dest = { kind: "workspace" as const, hostId, workspaceId };
    const text = randomUUID();
    expect(await before.session.operate("checkout.create", dest, { path: "preserved.txt", text })).toMatchObject({ ok: true });

    await open();
    step("attach without a code");
    await app.attached(hostId);
    const read = (operation: Parameters<RemoteHostsService["read"]>[2], params: Record<string, unknown> = {}, to: typeof dest | null = dest) =>
      app.service.read(caller, hostId, operation, to ?? undefined, params);
    expect(await read("workspace.list", {}, null)).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } });
    expect(await read("checkout.read", { path: "preserved.txt" })).toMatchObject({ ok: true, result: { text } });

    step("create, edit, compare and use a terminal");
    const own = await app.service.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    expect(own).toMatchObject({ ok: true });
    expect(await app.service.operate(caller, hostId, "checkout.create", dest, { path: "from-app.txt", text })).toMatchObject({ ok: true });
    expect(await read("git.diff")).toMatchObject({ ok: true, result: { patch: expect.stringContaining("+" + text) } });
    const trees = () => host.git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
    const edited = trees().find(tree => existsSync(join(tree, "preserved.txt")))!;
    expect(readFileSync(join(edited, "from-app.txt"), "utf8")).toBe(text);
    const opened = await app.service.operate(caller, hostId, "PTY_CREATE", dest, { cols: 80, rows: 24 });
    expect(opened).toMatchObject({ ok: true });
    const { terminalId } = opened.result as { terminalId: string };
    // The command's own output, not its echo.
    expect(await app.service.operate(caller, hostId, "PTY_WRITE", dest, { terminalId, data: "cat from-app.txt; echo here > in-terminal.txt\r" })).toMatchObject({ ok: true });
    await expect.poll(async () => (await read("PTY_LIST", { terminalId })).result, { timeout: 15_000 }).toMatchObject({ output: expect.stringContaining(text) });
    await expect.poll(() => existsSync(join(edited, "in-terminal.txt"))).toBe(true);
    expect(await app.service.operate(caller, hostId, "PTY_KILL", dest, { terminalId })).toMatchObject({ ok: true });

    step("deny after quitting with an approval waiting, cancel after a host restart, then allow");
    const readme = await read("checkout.read", { path: "README.md" });
    const { digest } = readme.result as { digest: string };
    expect(await app.service.operate(caller, hostId, "checkout.write", dest, { path: "README.md", text, expectedDigest: digest })).toMatchObject({ ok: true });
    const context = { caller, events: app.events, hostId, workspaceId, edited, home, text, reopen: () => app.service };
    await openCode.run(app.service, context, "deny");
    host.cli("host", "stop");
    expect(await host.host.exit).toBe(0);
    await expect.poll(async () => (await app.hosts()).hosts[0]?.state, { timeout: 20_000 }).toBe("host-not-running");
    const restarted = await host.start();
    relist();
    await app.attached(hostId, 60_000);
    await openCode.run(app.service, context, "cancel");
    await openCode.run(app.service, context, "allow");

    step("quit and reopen");
    await app.quit();
    expect(JSON.parse(host.cli("host", "status", "--json"))).toMatchObject({ hostId, pid: restarted.pid });
    await app.launch();
    await app.attached(hostId);
    expect(await read("workspace.get")).toMatchObject({ ok: true, result: { workspaceId } });

    step("revoke, and stay out");
    const { grants } = JSON.parse(host.cli("host", "grants", "list", "--json")) as { grants: { controllerId: string; repositories: Record<string, string[]> }[] };
    host.cli("disconnect", grants.find(grant => grant.repositories.web?.includes("terminal"))!.controllerId);
    await expect.poll(async () => (await app.hosts()).hosts[0]?.state, { timeout: 20_000 }).toBe("access-revoked");
    expect(await app.service.operate(caller, hostId, "checkout.create", dest, { path: "denied.txt", text })).toMatchObject({ ok: false });
    for (const tree of trees()) expect(existsSync(join(tree, "denied.txt"))).toBe(false);
    await app.quit();
    step("PASS");
  } finally {
    earlier?.shutdown();
    openCode.close();
    host.cleanup();
  }
}

it.runIf(!bundle && !!archive)("opens a headless host's earlier work over the app's main service", async () => {
  const host = await installedDirectHost({ localModel: true, terminals: true });
  const home = join(host.staging, "app");
  vi.stubEnv("HOME", host.folder);
  const app = mainService(home);
  try {
    await journey(host, app, home, async () => { await app.launch(); });
  } finally {
    await app.quit();
    vi.unstubAllEnvs();
  }
}, 10 * 60_000);

type InstalledApp = ReturnType<typeof desktop>;
/** The signed-in installed app under a profile of its own, both gone again afterwards. */
async function installedApp(work: (fixture: { app: InstalledApp; root: string; data: string; project: string; workspaces: string; owned: string[]; open(): Promise<Account | undefined> }) => Promise<void>, model?: Model) {
  expect(process.platform).toBe("darwin");
  const { assertBuild, isolatedEnvironment, refuseRealSignIn, reserveMacProfile, reserveSafeStorage } = await script<Installed>("smoke-installed-engine.mjs");
  refuseRealSignIn();
  const { pickLocalPorts } = await script<{ pickLocalPorts(id: string): Promise<{ engineBase: number }> }>("electron-local.mjs");
  const contents = join(realpathSync(bundle!), "Contents");
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", realpathSync(bundle!)]);
  assertBuild(JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(contents, "Info.plist")], { encoding: "utf8" })));
  const releaseStorage = reserveSafeStorage();
  // A person's projects are in their home. Zeros spells a folder under macOS's own /tmp and /var in two ways.
  const root = realpathSync(mkdtempSync(join(ownMac ? homedir() : tmpdir(), "zeros-installed-")));
  const { engineBase } = await pickLocalPorts(randomUUID());
  const fixture = isolatedEnvironment(root, engineBase);
  const release = reserveMacProfile(fixture);
  const { ZEROS_CHANNEL: _, ...env } = fixture.env;
  if (model) Object.assign(env, model.env, {
    XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
  });
  const assignment = process.env.ZEROS_DEV_SESSION_ASSIGNMENT;
  const pictureFolder = process.env.ZEROS_TEST_HANDOVER || (assignment && dirname(assignment));
  const app = desktop(join(contents, "MacOS", "Zeros Dev"), env, root);
  const workspaces = join(homedir(), `zeros-dev-_installed.${basename(root).toLowerCase()}`);
  try {
    await work({
      app, root, data: fixture.data, project: fixture.project, workspaces,
      owned: [fixture.data, dirname(fixture.project), workspaces, join(homedir(), "Library", "Logs", basename(fixture.data))],
      async open() {
        step("install, launch and sign in");
        let account: Account | undefined;
        if (ownMac) {
          if (ownMacSignIn() === "account") {
            await app.launch();
            account = await handedOver<Account>("account.json", 15 * 60_000);
            await app.signIn(account);
          } else {
            await app.launch(true);
          }
          await app.window.locator("[data-app-rail]").waitFor({ timeout: 15 * 60_000 });
          await showMachines(app.window);
          await expect.poll(async () => (await app.hosts()).enabled, { timeout: 60_000, interval: 500 }).toBe(true);
          return account;
        }
        await app.launch();
        await app.signIn(await handedOver("account.json", 15 * 60_000));
        step("waiting for the staff role");
        await handedOver("role.json", 10 * 60_000);
        await app.quit();
        await app.launch();
        await app.turnOnRemote();
        return account;
      },
    });
  } catch (error) {
    // Said before the cleanup, whose own failure would replace it.
    if (ownMac) {
      reportRequests(join(fixture.data, "logs", "main.log"));
      throw await reportOwnMacFailure(error, app.window, pictureFolder, model);
    }
    const shown = await app.window?.evaluate(() => (globalThis as unknown as { document: { body: { innerText: string } } }).document.body.innerText.slice(0, 300)).catch(() => "");
    step(`failed: ${String(error).split("\n")[0]} | window: ${shown?.replace(/\s+/g, " ") ?? "none"}`);
    throw error;
  } finally {
    if (app.application) await app.quit().catch(() => {});
    const engine = join(contents, "Resources", "zeros-engine");
    const control = { ...env, ZEROS_CHANNEL: "dev" };
    const lock = join(fixture.data, "engine-owner.lock");
    if (existsSync(lock)) {
      execFileSync(engine, ["engine", "stop"], { env: control, cwd: root, stdio: "ignore", timeout: 45_000 });
      await expect.poll(() => existsSync(lock), { timeout: 10_000 }).toBe(false);
    }
    if (existsSync(join(fixture.data, "engine-service", "desktop.key"))) {
      execFileSync("bun", ["--no-env-file", "--define", "__ZEROS_INSTALLED_DEV_PROFILE__:true",
        resolve("scripts/fixtures/installed-engine-profile.ts"), "cleanup"], {
        env: { ...fixture.env, PATH: process.env.PATH }, cwd: root, stdio: "ignore", timeout: 45_000,
      });
    }
    release();
    releaseStorage();
    rmSync(root, { recursive: true, force: true });
    expect(basename(root)).toMatch(/^zeros-installed-/);
  }
}

it.runIf(ownMac && !twoMacs)("sends once through the installed Mac window and keeps Local after the connector exits", async context => {
  if (!bundle || process.platform !== "darwin" || !ownMacSignIn())
    return context.skip("not available without the packaged Dev app on macOS and a Dev account or fixture assignment");
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n");
  stage("profile");
  const model = await localModel();
  try {
    await installedApp(async ({ app, root, data, open }) => {
      stage("sign-in");
      await open();
      const owner = packagedWriter(data, bundle);
      const login = () => app.application!.evaluate(({ app }) => app.getLoginItemSettings().openAtLogin);
      expect(await login()).toBe(false);
      stage("model");
      await chooseModel(app.window, model.openCode);
      stage("chat");
      const chatId = await createPersonalChat(app.window, root, stage, model.openCode);
      await expect.poll(() => Object.values(Object.assign(model.storedChat, localChatConditions(data, root, chatId))).every(Boolean),
        { timeout: 60_000 }).toBe(true);
      stage("chat-stored");
      const localWorkspace = await storedWorkspace(data, chatId);
      await runOwnMacProof({ page: app.window, data, app: bundle, owner, login, chatId, localWorkspace, model, stage });
      stage("cleanup");
    }, model);
  } finally { await model.close(); }
  stage("complete");
}, 40 * 60_000);

it.runIf(twoMacs === "serve")("serves this Mac's own work to another Mac", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n");
  const model = await localModel();
  try {
    await installedApp(async ({ app, root, data, open }) => {
      stage("sign-in");
      await open();
      const owner = packagedWriter(data, bundle!), page = app.window;
      await chooseModel(page, model.openCode);
      const chatId = await createPersonalChat(page, root, stage, model.openCode);
      await expect.poll(() => Object.values(Object.assign(model.storedChat, localChatConditions(data, root, chatId))).every(Boolean), { timeout: 60_000 }).toBe(true);
      await serveThisMac({ page, data, app: bundle!, owner, chatId, model, stage, localWorkspace: await storedWorkspace(data, chatId),
        files: handover(process.env.ZEROS_TEST_HANDOVER!),
        async reopen() {
          await app.quit("Quit Completely");
          await app.launch();
          await app.window.locator("[data-app-rail]").waitFor({ timeout: 60_000 });
          return app.window;
        },
        login: () => app.application!.evaluate(({ app }) => app.getLoginItemSettings().openAtLogin) });
    }, model);
  } finally { await model.close(); }
  stage("complete");
}, 60 * 60_000);

it.runIf(twoMacs === "open")("opens another Mac's own work", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n");
  await installedApp(async ({ app, open }) => {
    stage("sign-in");
    await open();
    await useOtherMac({ page: app.window, files: handover(process.env.ZEROS_TEST_HANDOVER!), stage });
  });
  stage("complete");
}, 60 * 60_000);

it.runIf(twoMacs === "removed" || twoMacs === "remover")("is removed from the person's account, or removes the other one", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n"), round = (process.env.ZEROS_TEST_REMOVAL_RUN ?? "1") as Round;
  expect(round).toMatch(/^[1234]$/);
  const model = twoMacs === "removed" && round === "4" ? await localModel() : undefined;
  await installedApp(async ({ app, root, data, open }) => {
    stage("sign-in");
    const account = await open(), accounts = [account!];
    if (model) {
      await chooseModel(app.window, model.openCode);
      await createPersonalChat(app.window, root, stage, model.openCode);
      await app.window.locator('[data-composer-ask] [contenteditable="true"]:visible').click();
      await app.window.keyboard.insertText(model.local);
      await app.window.keyboard.press("Enter");
      await visibleOnce(app.window, model.again);
      stage("chat-answered");
    }
    if (round === "3") accounts.push(await handedOver<Account>("account-2.json", 15 * 60_000));
    const seat: Omit<Seat, "page"> = { files: handover(process.env.ZEROS_TEST_HANDOVER!), stage, accounts, async become(next) {
      const page = app.window, profile = page.locator("[data-rail-profile]");
      if (!await profile.isVisible()) await page.getByRole("button", { name: "Back", exact: true }).click();
      await profile.click();
      await page.getByRole("menuitem", { name: "Log out", exact: true }).click();
      await page.getByRole("button", { name: "Sign in" }).first().waitFor({ timeout: 60_000 });
      await app.signIn(next);
    } };
    if (twoMacs === "remover") return removeOther({ ...seat, page: app.window, round });
    await beRemoved({ ...seat, page: app.window, round, data, app: bundle!, ...(model && { chat: model.again }),
      login: () => app.application!.evaluate(({ app }) => app.getLoginItemSettings().openAtLogin), appPid: () => app.application!.process().pid!,
      questions: () => app.application!.evaluate(() => (globalThis as { macQuestions?: string[] }).macQuestions ?? []),
      quit: () => app.quit("Quit Completely"),
      async open() {
        await app.launch();
        await app.window.locator("[data-app-rail]").waitFor({ timeout: 60_000 });
        return app.window;
      } });
  }, model).finally(() => model?.close());
  stage("complete");
}, 40 * 60_000);

it.runIf(twoMacs === "commands")("asks for commands on the person's other computers from a Cloud chat", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n"), folder = process.env.ZEROS_TEST_HANDOVER!;
  const computers = process.env.ZEROS_TEST_COMMANDS_ON?.split(",") ?? [], workspace = process.env.ZEROS_TEST_CLOUD_WORKSPACE ?? "";
  expect(computers.length && computers.every(name => /^[a-z0-9-]{1,32}$/.test(name)) && !!workspace, "ZEROS_TEST_COMMANDS_ON and ZEROS_TEST_CLOUD_WORKSPACE").toBe(true);
  await installedApp(async ({ app, open }) => {
    stage("sign-in");
    await open();
    // Beside the handover, not in it: what is handed over is removed, these stay for whoever looks.
    const outcomes = await connectFromCloudChat({ page: app.window, files: handover(folder), computers, workspace, stage, picture: picturesOf(app.window, `${folder}-pictures`) });
    for (const outcome of outcomes) console.log(`[connect-live] ${JSON.stringify(outcome)}`);
    expect(outcomes).toEqual(computers.map(name => ({ name, ok: true, step: "done" })));
  });
  stage("complete");
}, 180 * 60_000);

// The preview needs CLOUD_V2_PROMPT_OUTBOX_ENABLED=true, and CLOUD_V2_DEVICE_PAIRING, CLOUD_V2_DEVICE_COMMANDS and CLOUD_V2_WORKSPACE_COMMANDS on.
it.runIf(twoMacs === "workspaces")("asks for commands in the person's other Cloud workspace from a Cloud chat", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n");
  const workspace = process.env.ZEROS_TEST_CLOUD_WORKSPACE ?? "", other = process.env.ZEROS_TEST_OTHER_WORKSPACE ?? "";
  expect(!!workspace && !!other && workspace !== other && !!process.env.ZEROS_TEST_HANDOVER, "ZEROS_TEST_CLOUD_WORKSPACE, ZEROS_TEST_OTHER_WORKSPACE and ZEROS_TEST_HANDOVER").toBe(true);
  await installedApp(async ({ app, open }) => {
    stage("sign-in");
    await open();
    const outcome = await commandInOtherWorkspace({ page: app.window, workspace, other, stage, picture: picturesOf(app.window, `${process.env.ZEROS_TEST_HANDOVER!}-pictures`) });
    console.log(`[workspace-live] ${JSON.stringify(outcome)}`);
    expect(outcome).toEqual({ ok: true, step: "done" });
  });
  stage("complete");
}, 60 * 60_000);

// The preview needs CLOUD_V2_FILE_LINKS on. Both workspaces hold the same repository.
it.runIf(twoMacs === "links")("links files between the person's two Cloud workspaces", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n");
  const workspace = process.env.ZEROS_TEST_CLOUD_WORKSPACE ?? "", other = process.env.ZEROS_TEST_OTHER_WORKSPACE ?? "";
  expect(!!workspace && !!other && workspace !== other && !!process.env.ZEROS_TEST_HANDOVER, "ZEROS_TEST_CLOUD_WORKSPACE, ZEROS_TEST_OTHER_WORKSPACE and ZEROS_TEST_HANDOVER").toBe(true);
  await installedApp(async ({ app, open }) => {
    stage("sign-in");
    await open();
    const outcome = await linkFilesBetweenWorkspaces({ page: app.window, workspace, other, stage, picture: picturesOf(app.window, `${process.env.ZEROS_TEST_HANDOVER!}-pictures`) });
    console.log(`[file-link-live] ${JSON.stringify(outcome)}`);
    expect(outcome).toEqual({ ok: true, step: "done" });
  });
  stage("complete");
}, 60 * 60_000);

it.runIf(twoMacs === "agents" || twoMacs === "agents-mac")("manages the agents of another computer, or is the Mac that keeps its own", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n"), files = handover(process.env.ZEROS_TEST_HANDOVER!), waitMs = 40 * 60_000;
  await installedApp(async ({ app, open }) => {
    stage("sign-in");
    await open();
    if (twoMacs === "agents-mac") return serveForAgents({ page: app.window, app: bundle!, files, stage, waitMs });
    await manageAgents({ page: app.window, files, stage, name: process.env.ZEROS_TEST_AGENTS_HOST ?? "empty", mac: process.env.ZEROS_TEST_AGENTS_MAC !== "0", waitMs });
  });
  stage("complete");
}, 60 * 60_000);

// Only the first part needs an agent here, the real OpenCode with a loopback model. The second needs one Linux computer: relay-journey-host.ts --cursor.
it.runIf(twoMacs === "last")("asks before it archives a submodule's work, installs Cursor on another computer and follows a Git row there", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n"), model = await localModel();
  await installedApp(async ({ app, root, data, open }) => {
    stage("sign-in");
    await open();
    const page = app.window, picture = picturesOf(page, `${process.env.ZEROS_TEST_HANDOVER!}-pictures`);
    await chooseModel(page, model.openCode);
    await archiveWithSubmodule({ page, data, root, chatId: await createPersonalChat(page, root, stage, model.openCode), stage, picture });
    await lastClicks({ page, picture, files: handover(process.env.ZEROS_TEST_HANDOVER!), stage, name: process.env.ZEROS_TEST_AGENTS_HOST ?? "last", waitMs: 40 * 60_000,
      opened: () => app.application!.evaluate(() => (globalThis as { openedUrl?: string }).openedUrl) });
  }, model).finally(() => model.close());
  stage("complete");
}, 60 * 60_000);

it.runIf(twoMacs === "power" && process.platform === "darwin")("keeps this Mac awake only while Remote access is on", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n");
  await installedApp(async ({ app, data, open }) => {
    stage("sign-in");
    await open();
    await holdsPowerOnlyWhileOn({ page: app.window, engine: packagedWriter(data, bundle!).pid, stage, quit: () => app.quit() });
  });
  stage("complete");
}, 20 * 60_000);

it.runIf(twoMacs === "killed")("leaves nothing on when it is killed while Remote access goes off", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n");
  await installedApp(async ({ app, data, open }) => {
    stage("sign-in");
    await open();
    await killedWhileSwitchingOff({ page: app.window, data, app: bundle!, stage, appPid: () => app.application!.process().pid!,
      login: () => app.application!.evaluate(({ app }) => app.getLoginItemSettings().openAtLogin),
      async open() {
        await app.launch();
        await app.window.locator("[data-app-rail]").waitFor({ timeout: 60_000 });
        return app.window;
      } });
  });
  stage("complete");
}, 30 * 60_000);

it.runIf(twoMacs === "first-read")("is served again after a start at which the account couldn't be read", async () => {
  const stage = (name: string) => process.stderr.write("\nzeros-own-mac-step " + name + "\n");
  await installedApp(async ({ app, data, open }) => {
    stage("sign-in");
    await open();
    await servedAfterRefusedStart({ page: app.window, data, app: bundle!, stage, quit: () => app.quit("Quit Completely"),
      async open(started, args) {
        await app.launch(false, started, args);
        await app.window.locator("[data-app-rail]").waitFor({ timeout: 60_000 });
        return app.window;
      } });
  });
  stage("complete");
}, 30 * 60_000);

it.runIf(!ownMac && !!bundle && !relayHosts.length && !liveShared)("opens a headless host's earlier work in the signed-in installed app", () => installedApp(async ({ app, data, open }) => {
  const host = await installedDirectHost({ localModel: true, terminals: true });
  // The host keeps its own HOME so its provider settings stay disposable. The
  // app looks in the real one, where a host of this user would have listed itself.
  const listed = join(host.folder, ".zeros-host", "running");
  const running = join(homedir(), ".zeros-host", "running");
  const [registration] = readdirSync(listed);
  const list = () => cpSync(join(listed, registration!), join(running, registration!));
  try {
    await journey(host, app, data, async () => {
      mkdirSync(running, { recursive: true, mode: 0o700 });
      list();
      await open();
    }, list);
  } finally {
    host.cleanup();
    rmSync(join(running, registration!), { force: true });
  }
}), 45 * 60_000);

/** Opens the app, and says afterwards whether anything of `secrets` reached this Mac outside its own profile. */
async function watched({ root, data, project, workspaces, owned, open }: Parameters<Parameters<typeof installedApp>[0]>[0]) {
  // What an app that confused machines would edit: the same repository, here.
  const lookalike = join(root, "repo");
  mkdirSync(lookalike);
  writeFileSync(join(lookalike, "README.md"), "original");
  const home = realpathSync(homedir());
  const inHome = (folder: string, keep: (name: string) => boolean) => readdirSync(join(home, folder)).filter(keep).map(name => join(home, folder, name));
  const personal = new Set(["Library", "Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public", ".Trash"]);
  const checkout = realpathSync(process.cwd());
  await open();
  // Its own engine puts workspaces in the first and would work in `project`.
  const local = [workspaces, lookalike];
  const before = local.map(contentsOf), engine = engineRows(data), since = Date.now();
  return (secrets: readonly string[]) => {
    step("nothing landed on this Mac");
    expect(local.map(contentsOf)).toEqual(before);
    const now = engineRows(data);
    expect(now.workspaces).toEqual(engine.workspaces);
    expect(now.chats.filter(id => secrets.includes(id))).toEqual([]);
    const outside = [root, project, ...inHome("", name => !personal.has(name)),
      ...["Library/Application Support", "Library/Logs", "Library/Caches", "Library/Preferences"].flatMap(folder => inHome(folder, name => /zeros/i.test(name)))]
      .filter(path => !owned.includes(path) && path !== checkout);
    expect(filesHolding(outside, since, secrets)).toEqual([]);
  };
}

it.runIf(!ownMac && !!bundle && relayHosts.length > 0 && process.env.ZEROS_TEST_RELAY_CLICKS !== "1")("works on hosts on other machines through Relay in the signed-in installed app", () => installedApp(async fixture => {
  const { app } = fixture, nothingLanded = await watched(fixture);
  step(`ready for ${relayHosts.join(" and ")}`);
  const { hosts, secrets } = await relayJourney({
    events: app.events, invoke: app.invoke, wire: input => app.application!.evaluate(relayWire, input),
  }, relayHosts, { handover: process.env.ZEROS_TEST_HANDOVER!, waitMs: 40 * 60_000, say: step });
  for (const host of hosts) console.log(`[relay-journey] ${JSON.stringify(host)}`);
  await app.quit();
  nothingLanded(secrets);
  expect(hosts.map(({ name, ok, step, reason }) => ({ name, ok, step, reason }))).toEqual(relayHosts.map(name => ({ name, ok: true, step: "done", reason: undefined })));
  step("PASS");
}), 90 * 60_000);

/**
 * Presses a button of the question macOS shows. Without this account's
 * permission to press for it, whoever sits at this Mac presses it when told.
 */
function macQuestions(app: InstalledApp, shots: string): Questions & { refresh(): Promise<void>; pressed: string[] } {
  let asked: ReturnType<Questions["asked"]> = [];
  const pressed: string[] = [];
  const refresh = async () => { asked = await app.application!.evaluate(() => (globalThis as { githubQuestions?: unknown[] }).githubQuestions ?? []) as typeof asked; };
  return {
    pressed, refresh, asked: () => asked,
    answer(choice) {
      const from = asked.length;
      void (async () => {
        // A question that never came is not answered with the next one.
        for (const until = Date.now() + 60_000; asked.length === from; await refresh()) {
          if (Date.now() > until) return;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        await new Promise(resolve => setTimeout(resolve, 700));
        try { execFileSync("/usr/sbin/screencapture", ["-x", join(shots, `question-${from + 1}.png`)], { timeout: 10_000, stdio: "ignore" }); } catch { /* not allowed to look */ }
        try {
          execFileSync("/usr/bin/osascript", ["-e", `tell application "System Events" to tell process "Zeros Dev" to click button "${choice}" of sheet 1 of window 1`], { timeout: 10_000, stdio: "ignore" });
          pressed.push(`${choice}: pressed by the test`);
        } catch {
          pressed.push(`${choice}: pressed by the person`);
          step(`PRESS ${choice} in the question on screen now`);
        }
      })().catch(() => {});
    },
  };
}

it.runIf(!ownMac && !!bundle && liveShared)("owns a computer two people share, in the signed-in installed app", () => installedApp(async fixture => {
  const { app } = fixture, folder = process.env.ZEROS_TEST_HANDOVER!, nothingLanded = await watched(fixture);
  const questions = macQuestions(app, folder);
  step("ready for the shared computer");
  const { planted, ...result } = await ownerJourney({ events: app.events, invoke: app.invoke }, {
    handover: folder, waitMs: 60 * 60_000, questions, say: step,
    // Beside the handover, not in it: what is handed over is removed, these stay for whoever looks.
    hands: handsAt(app.window, picturesOf(app.window, `${folder}-pictures`)),
  });
  console.log(`[live-shared] ${JSON.stringify({ ...result, pressed: questions.pressed })}`);
  await app.quit();
  if (planted) nothingLanded([planted]);
  expect(result).toMatchObject({ ok: true, step: "done" });
  step("PASS");
}), 120 * 60_000);

it.runIf(!!bundle && process.env.ZEROS_TEST_RELAY_CLICKS === "1" && relayHosts.length > 0)("uses other machines by clicks, in the signed-in installed app", () => installedApp(async fixture => {
  const { app } = fixture, folder = process.env.ZEROS_TEST_HANDOVER!, nothingLanded = await watched(fixture);
  const questions = macQuestions(app, folder);
  // The staging Relay ends its rooms with each window, so there one long window does it all.
  const windows = process.env.ZEROS_TEST_RELAY_WINDOWS === "1" ? 1 : 2;
  // Beside the handover, not in it: what is handed over is removed, these stay for whoever looks.
  const { hosts, secrets } = await clickJourney(app.window, relayHosts, { handover: folder, waitMs: 40 * 60_000, windows, say: step,
    picture: picturesOf(app.window, `${folder}-pictures`), 
    questions: { asked: async () => { await questions.refresh(); return questions.asked().map(({ message }) => message); }, allow: () => questions.answer("Allow") } });
  for (const host of hosts) console.log(`[relay-clicks] ${JSON.stringify(host)}`);
  console.log(`[relay-clicks] ${JSON.stringify({ pressed: questions.pressed })}`);
  await app.quit();
  nothingLanded(secrets);
  expect(hosts.map(({ name, ok, step, reason }) => ({ name, ok, step, reason }))).toEqual(relayHosts.map(name => ({ name, ok: true, step: "done", reason: undefined })));
  step("PASS");
}), 120 * 60_000);
