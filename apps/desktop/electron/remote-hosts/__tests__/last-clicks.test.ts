// The rehearsal of last-clicks.ts on Linux. For the archive a real engine with its own data stands behind the window, and
// the chat's agent is the real OpenCode with a loopback model. For the other computer: the built standalone release and
// its CLI at a terminal, the local staging Relay and Zeros' computer routes over a test PostgreSQL. Cursor's files come
// from npm and its sign-in's link from its own SDK; nobody opens it.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { ZerosEngine } from "../../../src/engine/zeros-engine";
import { workspaceInitRepo, workspaceInspectFolder } from "../../ipc/commands/git";
import { appWindow } from "./fixtures/app-window";
import { livePreview } from "./fixtures/live-preview";
import { createPersonalChat, showMachines } from "./installed-own-mac";
import { archiveWithSubmodule, lastClicks } from "./last-clicks";
import { peer } from "./live-shared-peer";
import { picturesOf } from "./live-shared-window";
import { chooseModel, localModel } from "./own-mac-proof";
import { localRelay } from "./recovery-fixture";
import { handover } from "./relay-journey-handover";

const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), DATABASE = process.env.TEST_DATABASE_URL, OPENCODE = process.env.ZEROS_TEST_OPENCODE_BINARY;
const walk = process.platform === "linux" && process.env.ZEROS_TEST_WALK === "1" && !!DATABASE;

async function rehearsal(name: string) {
  const relay = await localRelay({ minutes: 12 }), preview = await livePreview(relay.issuer, LEASE, DATABASE!);
  onTestFinished(() => preview.close());
  const root = mkdtempSync(join(realpathSync("/tmp"), "zlast-"));
  onTestFinished(() => {
    // What is installed there is read-only.
    execFileSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  });
  const folder = (name: string) => { const at = join(root, name); mkdirSync(at, { mode: 0o700, recursive: true }); return at; };
  const appHome = folder("app"), login = randomBytes(24).toString("hex");
  process.env.ZEROS_JOURNEY_PREVIEW = preview.url;
  await import(PRELOAD);
  expect(await runCliAccount(["login", "--preview", LEASE], { home: appHome, secret: async () => login,
    out: line => { const code = /enter ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]; if (code) preview.approve(code, "a"); } })).toBe(0);
  const main = peer({ home: appHome, lease: LEASE, login, account: preview.people.a.id, relay: relay.origin, ask: async () => false });
  onTestFinished(() => main.close());
  const window = await appWindow({ main, preview, lease: LEASE, personal: randomUUID() });
  let opened: string | undefined;
  window.commands.shell_open_url = ({ url }) => { opened = url; };
  const steps: string[] = [];
  const stage = (step: string) => { expect(step).toMatch(/^[a-z-]+$/); steps.push(step); console.log(`[last-clicks] ${step}`); };
  const pictured = async (error: unknown) => { await window.page.screenshot({ path: resolve(`.context/tmp/last-clicks-${name}.png`) }).catch(() => {}); throw error; };
  return { ...window, picture: picturesOf(window.page, resolve(".context/tmp/last-clicks")), relay, preview, root, folder, steps, stage, pictured, opened: async () => opened };
}

it.runIf(walk && !!OPENCODE)("asks before it archives work that exists only in a submodule", async () => {
  const { page, commands, root, folder, steps, stage, picture, pictured } = await rehearsal("archive"), model = await localModel();
  onTestFinished(() => model.close());
  copyFileSync(OPENCODE!, join(folder("bin"), "opencode"));
  const data = folder("data"), home = folder("person");
  for (const [name, value] of Object.entries({ ...model.env, HOME: home, TMPDIR: folder("tmp"), PATH: `${join(root, "bin")}:${process.env.PATH}`, ZEROS_DATA_DIR: data, ZEROS_WORKSPACES_DIR: folder("workspaces"), ZEROS_RUNTIME_MODE: "dev", ZEROS_VITE_PORT: new URL(page.url()).port,
    XDG_DATA_HOME: folder("xdg/data"), XDG_CONFIG_HOME: folder("xdg/config"), XDG_CACHE_HOME: folder("xdg/cache"), XDG_STATE_HOME: folder("xdg/state") })) vi.stubEnv(name, value);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const engine = new ZerosEngine({ root: folder("project"), port: 47_300 }), inside = engine as unknown as { localToken: string; local: { actualPort: number } };
  await engine.start();
  onTestFinished(() => engine.stop());
  Object.assign(commands, { get_engine_port: () => inside.local.actualPort, get_engine_token: () => inside.localToken, get_engine_root: () => join(root, "project"),
    // Main's own.
    workspace_init_repo: (args: never) => workspaceInitRepo(args, null as never), workspace_inspect_folder: (args: never) => workspaceInspectFolder(args, null as never),
    // The Mac keeps these in its Keychain.
    opencode_provider_keys: () => ({ ids: [], revision: null }) });
  // Its page has no address of its own to the browser, which then asks before it reaches this computer.
  await page.context().grantPermissions(["local-network-access"]);
  await page.reload({ timeout: 60_000 });
  await (async () => {
    await showMachines(page);
    await chooseModel(page, model.openCode);
    const chatId = await createPersonalChat(page, root, stage, model.openCode);
    await archiveWithSubmodule({ page, data, root, chatId, stage, picture });
  })().catch(pictured);
  expect(steps).toEqual(["chat-opened", "repository-made", "workspace-made", "submodule-made", "archive-asked", "archive-refused-keeps-all", "archived"]);
}, 6 * 60_000);

it.runIf(walk)("installs Cursor on another computer and follows a workspace's Git row there", async () => {
  const { page, preview, relay, folder, steps, stage, picture, pictured, opened } = await rehearsal("computer"), shared = folder("shared");
  let output = "", summary = "", ended = false;
  const child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "relay-journey-host.ts"), "--cursor", "--name", "last", "--relay", relay.origin, "--preview", LEASE,
    "--handover", shared, "--wait-minutes", "8", "--window-seconds", "600"],
  { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: folder("home"), ZEROS_JOURNEY_PRELOAD: PRELOAD, ZEROS_JOURNEY_PREVIEW: preview.url } });
  onTestFinished(() => { child.kill("SIGKILL"); });
  child.stderr.on("data", chunk => { output += String(chunk); process.stderr.write(chunk); });
  child.stdout.on("data", chunk => { summary += String(chunk); });
  const closed = new Promise<void>(done => child.once("close", () => { ended = true; done(); }));
  void (async () => {
    const file = join(shared, "sign-in-last.json");
    while (!ended && !existsSync(file)) await sleep(50);
    if (!ended) preview.approve((JSON.parse(readFileSync(file, "utf8")) as { code: string }).code, "a");
  })();
  const gaveUp = closed.then(() => { if (!steps.includes("row-push")) throw new Error("The computer stopped first"); return new Promise<never>(() => {}); });
  await Promise.race([gaveUp, lastClicks({ page, files: handover(shared), stage, picture, name: "last", opened, waitMs: 6 * 60_000 })]).catch(pictured);
  await closed;
  expect(JSON.parse(summary)).toMatchObject({ ok: true, step: "done", room: "removed", released: true, signedOut: true, cleaned: true });
  expect(steps).toEqual(["computer-added", "cursor-installing", "cursor-cancelled", "cursor-installed", "cursor-link-opened", "cursor-still-signed-out",
    "row-nothing-new", "row-commit", "row-push", "row-offline"]);
  expect(output).not.toMatch(/loginDeepControl|[0-9a-f]{24}/);
  expect(readdirSync(shared)).toEqual([]);
}, 12 * 60_000);
