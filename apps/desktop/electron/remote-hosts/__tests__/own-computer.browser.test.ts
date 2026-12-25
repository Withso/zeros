// One's own computer added to the app without a line to paste, by clicks in the app's real window and answers at
// `zeros setup`. Setup, the host, the local Relay, Zeros' computer routes over a test PostgreSQL and main's own service
// are real. The sign-in is imitated, and this file does what the system's service manager would.
//
//   ZEROS_TEST_OWN_COMPUTER=<folder for the pictures> TEST_DATABASE_URL=… npx vitest run apps/desktop/electron/remote-hosts/__tests__/own-computer.browser.test.ts
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { runRelayHost } from "../../../src/engine/host/relay-host";
import { SERVICE_CONFIG_FILE } from "../../../src/engine/host/service-marker";
import { runSetup } from "../../../src/engine/host/setup";
import { appWindow } from "./fixtures/app-window";
import { livePreview } from "./fixtures/live-preview";
import { peer } from "./live-shared-peer";
import { picturesOf, turnOnRemote } from "./live-shared-window";
import { machineClicks } from "./machine-clicks";
import { localRelay } from "./recovery-fixture";

const { ZEROS_TEST_OWN_COMPUTER: PICTURES, TEST_DATABASE_URL: DATABASE } = process.env;
const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), PROGRAM = resolve(__dirname, "../../../src/internal-host-entry.ts");
const CODE = /enter ([A-Z0-9]{4}-[A-Z0-9]{4})/;

it.runIf(!!PICTURES && !!DATABASE && process.platform === "linux")("adds the person's own computer by a press on Add, a code there and one Yes", async () => {
  const relay = await localRelay(), preview = await livePreview(relay.issuer, LEASE, DATABASE!);
  onTestFinished(() => preview.close());
  // The host's own process reads both.
  Object.assign(process.env, { ZEROS_JOURNEY_PREVIEW: preview.url, NODE_OPTIONS: `--import=${PRELOAD}` });
  onTestFinished(() => { delete process.env.ZEROS_JOURNEY_PREVIEW; delete process.env.NODE_OPTIONS; });
  await import(PRELOAD);
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zown-")), home = join(dir, "home"), repo = join(dir, "web"), root = join(dir, "profile");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "seed");

  // ── At the computer ──
  const launch = { file: PROGRAM, execArgv: ["--import", "tsx"] }, store = { platform: "linux" as const, exists: () => false };
  const serving = new AbortController();
  let served: Promise<number> | undefined;
  onTestFinished(async () => { serving.abort(); await served; });
  /** One run of setup, and what the person types when it asks for the code. */
  function setup() {
    // The line itself is kept apart: what a failed check prints must not hold it.
    const said: string[] = [], lines: string[] = [];
    let type!: (code: string) => void;
    const typed = new Promise<string>(done => { type = done; });
    const ended = runSetup(["--relay", relay.origin, "--preview", LEASE, "--profile", root], {
      home, cwd: repo, platform: "linux", launcher: null, store,
      out: line => { (line.startsWith("{") ? lines : said).push(line); const code = CODE.exec(line)?.[1]; if (code) preview.approve(code, "a"); },
      ask: async question => {
        said.push(question);
        return question.startsWith("What should") ? "studio" : question.startsWith("Which repository") ? repo : question.startsWith("Connect another") ? "y" : question.startsWith("Type the code") ? typed : "";
      },
      relay: (args, deps) => runRelayHost(args, { ...deps, launch }), alone: () => true, agents: async () => [], fromNpm: () => false,
      service: async ([action], _deps) => {
        if (action !== "enable") return 0;
        writeFileSync(join(root, SERVICE_CONFIG_FILE), "{}", { mode: 0o600 });
        served = runRelayHost(["--relay", relay.origin, "--profile", root, "--preview", LEASE, "--terminal", "--stored-unlock"], {
          out: () => {}, err: () => {}, signal: serving.signal, launch, unlockStore: store, storedKeys: true, account: { home, store }, lines: { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) },
        });
        return 0;
      },
    });
    const says = (words: string, ms = 60_000) => expect.poll(() => said.join("\n"), { timeout: ms }).toContain(words);
    return { said, lines, says, ended, type: (code: string) => type(code) };
  }

  // ── The app on two of the person's Macs ──
  const mac = async (name: string) => {
    const appHome = join(dir, name), login = randomBytes(24).toString("hex"), account = preview.people.a.id;
    mkdirSync(appHome, { mode: 0o700 });
    expect(await runCliAccount(["login", "--preview", LEASE], { home: appHome, secret: async () => login, out: line => { const code = CODE.exec(line)?.[1]; if (code) preview.approve(code, "a"); } })).toBe(0);
    const main = peer({ home: appHome, lease: LEASE, login, account, relay: relay.origin, ask: async () => false });
    onTestFinished(() => main.close());
    const { page } = await appWindow({ main, preview, lease: LEASE });
    page.setDefaultTimeout(20_000);
    await turnOnRemote(page);
    // So that the pictures come in both.
    await page.getByRole("button", { name: "Settings", exact: true }).last().click();
    await page.getByText("Appearance", { exact: true }).first().click();
    await page.getByRole("radiogroup", { name: "Mode" }).getByRole("radio", { name: "System" }).click();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    const clicks = machineClicks(page), picture = picturesOf(page, join(resolve(PICTURES!), name));
    const both = async (what: string) => { for (const colorScheme of ["light", "dark"] as const) { await page.emulateMedia({ colorScheme }); await sleep(300); await picture(`${what} ${colorScheme}`); } };
    return { main, page, clicks, both, dialog: page.getByRole("dialog"), shown: async () => (await page.getByRole("dialog").locator(".font-mono").innerText()).replace(/\s/g, "") };
  };

  const first = setup();
  await first.says("It works once, for ten minutes.", 90_000);
  expect(first.said.join("\n")).toContain("press Add beside studio");
  const one = await mac("one");
  await one.clicks.openMachines();
  await one.clicks.unadded("studio").waitFor();
  await one.both("row");
  await one.clicks.addOwn("studio");
  await one.dialog.getByText("It asks for the code before this Mac gets access.").waitFor({ timeout: 30_000 });
  await one.both("code");
  await first.says("Type the code from the Mac");
  first.type(await one.shown());
  await one.dialog.getByText("Does studio say “Connected”?").waitFor({ timeout: 30_000 });
  await first.says("Connected.");
  await first.says("Now press Yes on your Mac.");
  await one.both("question");
  // Until the Yes, this Mac has no access there.
  const mine = (await one.main.request("GET", "/v1/remote-hosts/machines")).data as { machines: { devices: string[] }[] };
  expect(mine.machines.map(machine => machine.devices.length)).toEqual([0]);
  await one.dialog.getByRole("button", { name: "Yes", exact: true }).click();
  await one.clicks.added(30_000);
  await one.clicks.reads("studio", "Online", 30_000);
  await one.both("added");
  expect(await first.ended).toBe(0);
  expect(first.said).toContain("Done.");

  // Another Mac, where Add comes before setup, and then a No.
  const two = await mac("two");
  await two.clicks.openMachines();
  // Zeros still remembers the first run for a moment.
  await sleep(41_000);
  await two.clicks.addOwn("studio");
  await two.dialog.getByText("zeros setup", { exact: true }).waitFor();
  await two.both("run setup");
  const others = process.listeners("SIGINT"), second = setup();
  await two.dialog.getByText("It asks for the code before this Mac gets access.").waitFor({ timeout: 60_000 });
  await second.says("Type the code from the Mac");
  second.type(await two.shown());
  await two.dialog.getByRole("button", { name: "No", exact: true }).click({ timeout: 30_000 });
  await two.dialog.getByRole("alert").getByText("studio wasn’t added. Try again, or paste its line under Add machine.").waitFor();
  await two.both("not added");
  await two.dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await two.clicks.unadded("studio").waitFor();
  // Ctrl+C at that terminal: not for this test's own programs.
  for (const listener of process.listeners("SIGINT")) if (!others.includes(listener)) listener("SIGINT");
  expect(await second.ended).toBe(1);
  expect(second.said.slice(-2)).toEqual(["Your Mac didn't say Yes, so it isn't connected.", "Not finished. Run zeros setup again to go on."]);

  // What Zeros holds of it: neither a code, nor a device's name, nor an invitation.
  const held = (await preview.rows()).join("\n");
  const secrets = [...first.lines, ...second.lines].map(line => (JSON.parse(line) as { invitation: { secret: string } }).invitation.secret);
  expect([secrets.length, secrets.some(secret => held.includes(secret))]).toEqual([2, false]);
  expect(/sealed|deviceName/.test(held)).toBe(false);
}, 6 * 60_000);
