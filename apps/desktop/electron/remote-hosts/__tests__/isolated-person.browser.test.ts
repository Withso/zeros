// Somebody an administrator isolates on another computer, by clicks in two
// windows: Limited, when they make a workspace of their own; then trusted,
// when everything of the computer's owner can be read; then isolated in a
// closed space; then without access; then added again, with a new invitation.
// No agent and no GitHub is needed.
//
// On a real Dev preview, on a Linux computer that keeps closed spaces:
//   ZEROS_TEST_ISOLATED=<private folder> ZEROS_TEST_PREVIEW=<slot>/<lease> ZEROS_TEST_RELAY=<origin> ZEROS_TEST_ORGANIZATION=<id>
//   npx vitest run apps/desktop/electron/remote-hosts/__tests__/isolated-person.browser.test.ts
//
// It hands over three sign-ins in that folder, each with an address and a code:
// sign-in-computer.json and sign-in-app.json for the organization's
// administrator, sign-in-person.json for an ordinary member. Everything slow
// comes before the Relay: it says READY, and asks the Relay for nothing until
// go.json (any JSON, 0600) is there. It ends only its own three sign-ins.
//
// Without a preview it rehearses against a local one (TEST_DATABASE_URL) and the
// local Relay. ZEROS_TEST_COMPUTER names a program that starts isolated-host.ts
// with these arguments on another machine and carries the folder there and back.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "@playwright/test";
import { expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { appWindow } from "./fixtures/app-window";
import { livePreview } from "./fixtures/live-preview";
import type { IsolatedInvitation, Prepared, Seen } from "./isolated-host";
import { peer } from "./live-shared-peer";
import { picturesOf } from "./live-shared-window";
import { machineClicks } from "./machine-clicks";
import { localRelay } from "./recovery-fixture";
import { handover } from "./relay-journey-handover";

const { ZEROS_TEST_ISOLATED: FOLDER, ZEROS_TEST_PREVIEW: LIVE, TEST_DATABASE_URL: DATABASE, ZEROS_TEST_COMPUTER: ELSEWHERE } = process.env;
const LEASE = LIVE ?? "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs");
const say = (line: string) => console.log(`[isolated] ${line}`);
interface Computer { ok: boolean; step: string; reason?: string; spaces: string; room: string; released: boolean; signedOut: boolean; cleaned: boolean }

/** What an administrator clicks to say who may do what on a computer. */
function people(page: Page) {
  const access = () => page.getByRole("button", { name: /^Access for / }).filter({ visible: true });
  /** The question itself, and not the computer's drawer behind it. */
  const question = page.locator('[role="dialog"]:not([data-side-drawer])');
  return {
    async open(machine: string) {
      const { openMachines, leave } = machineClicks(page);
      await leave();
      await openMachines();
      await page.getByRole("button", { name: new RegExp(`^${machine}.*online`, "i") }).first().click();
      await page.getByText("Works offline for").waitFor();
    },
    async add(email: string) {
      await page.getByRole("button", { name: "Add person" }).click();
      await question.getByRole("combobox", { name: "Person" }).click();
      await page.getByRole("option").filter({ hasText: email }).click();
      await question.getByText("Walk", { exact: true }).click();
      await question.getByRole("button", { name: "Add", exact: true }).click();
      await question.waitFor({ state: "hidden" });
      await access().first().waitFor();
    },
    async set(level: string) {
      await access().first().click();
      await page.getByRole("menuitemradio", { name: level, exact: true }).click();
      await page.getByRole("button", { name: new RegExp(`^Access for .*: ${level}$`) }).waitFor({ timeout: 20_000 });
    },
    async remove() {
      await access().first().click();
      await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
      await question.getByRole("button", { name: "Remove", exact: true }).click();
      await question.waitFor({ state: "hidden" });
    },
  };
}

it.runIf(!!FOLDER && process.platform !== "win32" && (!!LIVE || !!DATABASE))("keeps an isolated person in their own space, by clicks", async () => {
  if (LIVE && !(process.env.ZEROS_TEST_RELAY && process.env.ZEROS_TEST_ORGANIZATION)) throw new Error("A preview needs ZEROS_TEST_RELAY and ZEROS_TEST_ORGANIZATION.");
  const folder = resolve(FOLDER!), root = mkdtempSync(join(realpathSync.native(homedir()), ".zip-"));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files = handover(folder), login = randomBytes(24).toString("hex");
  const relay = LIVE ? null : await localRelay({ minutes: 14, answering: false }), local = relay && await livePreview(relay.issuer, LEASE, DATABASE!);
  if (local) {
    onTestFinished(() => local.close());
    process.env.ZEROS_JOURNEY_PREVIEW = local.url;
    await import(PRELOAD);
  }
  const origin = relay?.origin ?? process.env.ZEROS_TEST_RELAY!, organization = local?.organization ?? process.env.ZEROS_TEST_ORGANIZATION!;
  if (local) for (const [name, who] of [["sign-in-computer.json", "a"], ["sign-in-app.json", "a"], ["sign-in-person.json", "b"]] as const)
    void files.take<{ code: string }>(name, AbortSignal.timeout(20 * 60_000)).then(({ code }) => local.approve(code, who), () => {});

  // ── The computer, which gets ready meanwhile ──
  const given = ["--relay", origin, "--preview", LEASE, "--organization", organization, "--handover", folder, ...(process.env.ZEROS_TEST_RELEASE ? ["--release", process.env.ZEROS_TEST_RELEASE] : [])];
  const child = spawn(ELSEWHERE ?? process.execPath, [...(ELSEWHERE ? [] : ["--import", "tsx", resolve(__dirname, "isolated-host.ts")]), ...given], { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...(local && { ZEROS_JOURNEY_PRELOAD: PRELOAD, ZEROS_JOURNEY_PREVIEW: local.url }) } });
  let printed = "", over = false;
  createInterface({ input: child.stderr }).on("line", line => console.log(line));
  child.stdout.on("data", chunk => { printed += String(chunk); });
  const stopped = new AbortController(), ended = new Promise<Computer>(done => child.once("close", () => {
    over = true;
    say(`the computer: ${printed.trim()}`);
    const said = (() => { try { return JSON.parse(printed) as Computer; } catch { return { ok: false, step: "nothing", reason: printed.slice(0, 300) } as Computer; } })();
    stopped.abort(new Error(`The computer ended first: ${said.step}: ${said.reason}`));
    done(said);
  }));
  onTestFinished(async () => { if (!over) { child.kill("SIGINT"); await Promise.race([ended, sleep(60_000)]); } });

  // ── Two people, each with a window of their own ──
  const signIn = async (who: "a" | "b", file: string) => {
    const home = join(root, who);
    mkdirSync(home, { mode: 0o700 });
    const cli = (command: string, out: (line: string) => void = () => {}) => runCliAccount([command, "--preview", LEASE], { home, secret: async () => login, out });
    for (let asked = false; ; asked = false) {
      if (await cli("login", line => {
        const device = /Open (https:\/\/\S+) on a trusted device and enter ([A-Z0-9]{4}-[A-Z0-9]{4})\./.exec(line);
        if (!device) return;
        asked = true;
        files.discard(file);
        files.write(file, { url: device[1], code: device[2] });
        say(`${file} is ready`);
      }) === 0) break;
      if (!asked) throw new Error(`${file}: the sign-in could not start.`);
    }
    files.discard(file);
    onTestFinished(async () => { say(`the sign-in of ${who} ended: ${await cli("logout") === 0}`); });
    let account = "";
    await cli("whoami", line => { account ||= /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/.exec(line)?.[0] ?? ""; });
    expect(account).not.toBe("");
    return { home, account };
  };
  const signedIn = { a: await signIn("a", "sign-in-app.json"), b: await signIn("b", "sign-in-person.json") };
  expect(signedIn.a.account, "Both sign-ins are the same person's.").not.toBe(signedIn.b.account);
  const id = (account: string) => account as ReturnType<typeof randomUUID>;
  const known = { a: { id: id(signedIn.a.account), subject: "", email: "administrator@example.invalid" }, b: { id: id(signedIn.b.account), subject: "", email: "member@example.invalid" }, c: { id: id(randomUUID()), subject: "", email: "" } };
  const windowOf = async (who: "a" | "b") => {
    const main = peer({ home: signedIn[who].home, lease: LEASE, login, account: signedIn[who].account, relay: origin, ask: async () => false });
    onTestFinished(() => main.close());
    const { page } = await appWindow({ main, lease: LEASE, as: who, preview: { url: local?.url ?? "", organization: id(organization), people: known }, ...(LIVE && { api: `https://dev-api.zeros.build/p/${LEASE}` }) });
    page.setDefaultTimeout(20_000);
    // So that the pictures below come in both.
    await page.getByRole("button", { name: "Settings", exact: true }).last().click();
    await page.getByText("Appearance", { exact: true }).first().click();
    await page.getByRole("radiogroup", { name: "Mode" }).getByRole("radio", { name: "System" }).click();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    const picture = picturesOf(page, join(folder, "pictures", who));
    /** Dark and light, as the system asks for them. */
    const both = async (name: string) => { for (const colorScheme of ["light", "dark"] as const) { await page.emulateMedia({ colorScheme }); await sleep(300); await picture(`${name} ${colorScheme}`); } };
    return { main, page, clicks: machineClicks(page), picture, both };
  };
  const administrator = await windowOf("a"), person = await windowOf("b");
  const { planted, port } = await files.take<Prepared>("prepared.json", stopped.signal);
  say("READY: everything slow is done. Open the Relay, then write go.json");
  if (local) { await relay!.start(); files.write("go.json", {}); }

  let machine = "";
  const result: { ok: boolean; step: string; reason?: string; seconds: Record<string, number>; seen: Record<string, Seen> } = { ok: false, step: "", seconds: {}, seen: {} };
  const step = async <T>(name: string, at: typeof person, work: () => Promise<T>) => {
    result.step = name;
    say(name);
    try { const value = await work(); await at.picture(name); return value; } catch (error) { await administrator.picture(`failed ${name}`); await person.picture(`failed ${name}`); throw error; }
  };
  const look = async (name: string) => {
    files.write("look.json", {});
    return result.seen[name] = await files.take<Seen>("seen.json", AbortSignal.any([stopped.signal, AbortSignal.timeout(20_000)]));
  };
  const pair = async (who: "a" | "b", at: typeof person, fullTerminal: boolean) => {
    files.write(`invite-${who}.json`, { fullTerminal });
    const { text } = await files.take<IsolatedInvitation>(`invitation-${who}.json`, AbortSignal.any([stopped.signal, AbortSignal.timeout(60_000)]));
    machine = (JSON.parse(text) as { name: string }).name;
    await at.clicks.leave();
    await at.clicks.openMachines();
    files.write(`code-${who}.json`, { code: await at.clicks.startAdding(text) });
    await files.take(`approved-${who}.json`, AbortSignal.any([stopped.signal, AbortSignal.timeout(60_000)]));
    await at.clicks.added(60_000);
    await at.clicks.reads(machine, "Online", 30_000);
  };
  const { clicks } = person, screen = () => person.page.locator(".xterm").filter({ visible: true }).last().locator(".xterm-rows");
  const reads = `cat ${planted.file}; echo asked`;
  const bar = () => person.page.locator("[data-remote-no-agents]").filter({ visible: true }), box = () => person.page.getByRole("textbox", { name: "Message" }).filter({ visible: true });
  const mine = () => person.page.getByRole("button", { name: /^Open workspace / }), told = () => person.page.getByText(`Your account no longer has access to ${machine}. Ask its administrator.`, { exact: true });
  const back = () => person.page.getByText(`You have access to ${machine} again. Ask its administrator for a new invitation, then add it in Settings.`, { exact: true });
  try {
    await step("the administrator adds the computer", administrator, () => pair("a", administrator, true));
    // Trusted when their device is added, since the computer's owner can allow a full terminal only then.
    await step("adds the other person and trusts them", administrator, async () => {
      await people(administrator.page).open(machine);
      await people(administrator.page).add(known.b.email);
      await people(administrator.page).set("Trusted with full terminal");
    });
    await step("the person adds the computer", person, () => pair("b", person, true));
    await step("the administrator limits them", administrator, () => people(administrator.page).set("Limited"));
    await step("creates an empty workspace", person, async () => {
      await clicks.createOn(machine, false);
      await person.page.getByText(`You can’t run agents on ${machine}. Create opens an empty workspace.`).waitFor();
      await person.both("Create without agents");
      await person.page.locator("[data-remote-create]").getByRole("button", { name: "Create", exact: true }).click();
      await person.page.locator('[data-item-path="README.md"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      expect(await bar().innerText()).toBe(`You can’t run agents on ${machine}.`);
      expect(await box().count()).toBe(0);
      await person.both("the empty workspace");
    });
    await step("finds it again after the app was started anew", person, async () => {
      await person.page.reload({ timeout: 60_000 });
      const row = person.page.getByRole("button", { name: new RegExp(`^Open workspace .*, ${machine}$`) }).first();
      await row.waitFor({ timeout: 60_000 });
      await clicks.leave();
      await person.page.getByRole("button", { name: "Home", exact: true }).first().click();
      await person.both("Home");
      await row.click();
      await person.page.locator('[data-item-path="README.md"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
    });
    await step("the administrator trusts them again", administrator, () => people(administrator.page).set("Trusted with full terminal"));
    // The control: this is what isolation has to take away.
    await step("trusted, reads the owner's file", person, async () => {
      // The same open chat follows the administrator's word at once.
      await box().waitFor();
      expect(await bar().count()).toBe(0);
      const terminal = await clicks.terminal();
      await terminal.type(reads);
      await terminal.shows(planted.text);
    });
    expect((await look("trusted")).inSpaces).toBe(0);
    await step("the administrator isolates them", administrator, () => people(administrator.page).set("Isolated"));
    await step("isolated, reads nothing of the owner's", person, async () => {
      await bar().waitFor();
      expect(await box().count()).toBe(0);
      const terminal = await clicks.terminal();
      await terminal.type(reads);
      await terminal.shows("No such file or directory");
      await terminal.type("id -un; ls /home");
      await terminal.shows(/^user\s*$/);
      expect(await screen().innerText()).not.toContain(planted.text);
    });
    const isolated = await look("isolated");
    expect(isolated.inSpaces).toBeGreaterThan(0);
    await step("runs Setup", person, async () => {
      await clicks.tab("Setup");
      await clicks.button(/^(Run|Rerun) setup$/).click();
      await person.page.getByText("Setup ran in /workspace").filter({ visible: true }).last().waitFor({ timeout: 40_000 });
    });
    await step("starts Run", person, async () => {
      await person.page.getByRole("button", { name: /tab|tool/i }).filter({ has: person.page.locator("svg.lucide-plus"), visible: true }).last().click();
      await person.page.getByLabel("Environment", { exact: true }).hover();
      await person.page.getByRole("menuitem", { name: "Run", exact: true }).click();
      await clicks.button("Start Run").click();
      await person.page.getByText("Run is up").filter({ visible: true }).last().waitFor({ timeout: 40_000 });
    });
    await step("reaches its page from a terminal", person, async () => {
      const terminal = await clicks.terminal();
      await terminal.type(`curl -s http://127.0.0.1:${port}/ | grep -o README.md | head -1; curl -s https://example.com; echo; echo over`);
      await terminal.shows("README.md");
      await terminal.shows("example.com isn't allowed on this computer.");
    });
    const busy = await look("working");
    expect(busy.inSpaces).toBeGreaterThan(isolated.inSpaces);
    await step("the administrator takes their access away", administrator, () => people(administrator.page).remove());
    const from = Date.now();
    let left = busy;
    while (left.inSpaces && Date.now() - from < 60_000) { await sleep(250); left = await look("without access"); }
    result.seconds["until nothing of theirs ran"] = Math.round((Date.now() - from) / 100) / 10;
    expect(left.inSpaces).toBe(0);
    await step("the person reads why", person, async () => {
      await told().waitFor({ timeout: 10_000 });
      await expect.poll(() => mine().count(), { timeout: 10_000 }).toBe(0);
      await person.both("access ended");
      await clicks.leave();
      await clicks.openMachines();
      await clicks.reads(machine, "No access", 10_000);
      await person.both("No access");
      // Longer than any other message stays.
      await sleep(12_000);
      expect(await told().isVisible()).toBe(true);
    });
    await step("the administrator adds them again", administrator, () => people(administrator.page).add(known.b.email));
    await step("the person reads what to do", person, async () => {
      // Their app asks Zeros every minute.
      await back().waitFor({ timeout: 80_000 });
      expect(await told().count()).toBe(0);
      await clicks.reads(machine, "No access", 5_000);
      await person.both("added again");
    });
    await step("the person adds the computer again, without Forget", person, () => pair("b", person, false));
    await step("the person has their workspace again", person, async () => {
      await back().waitFor({ state: "hidden", timeout: 10_000 });
      await clicks.leave();
      await expect.poll(() => mine().count(), { timeout: 20_000 }).toBe(1);
      await mine().click();
      await person.page.locator('[data-item-path="README.md"]').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
    });
    result.step = "done";
  } catch (error) {
    result.reason = String(error).split("\n").slice(0, 4).join(" ").slice(0, 500);
  } finally {
    if (!over) files.write("done.json", {});
  }
  const computer = await ended;
  files.discard("done.json");
  result.ok = result.step === "done" && computer.ok;
  say(`RESULT ${JSON.stringify(result)}`);
  expect(result).toMatchObject({ ok: true });
  expect(readdirSync(folder).filter(name => name !== "pictures")).toEqual([]);
}, 80 * 60_000);
