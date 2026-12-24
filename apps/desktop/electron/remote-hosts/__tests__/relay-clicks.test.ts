// The rehearsal of the installed app's run by clicks against three machines:
// the built standalone release and its CLI at a terminal on each, managed
// OpenCode, the local staging Relay and Zeros' computer routes over a test
// PostgreSQL. The app's window runs in a browser over main's own service.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { githubQuestionText } from "../../../shared/remote-github-confirmation";
import { appWindow } from "./fixtures/app-window";
import { livePreview } from "./fixtures/live-preview";
import { peer } from "./live-shared-peer";
import { picturesOf, turnOnRemote } from "./live-shared-window";
import { localRelay } from "./recovery-fixture";
import { clickJourney } from "./relay-clicks-desktop";
import { handover } from "./relay-journey-handover";

const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), DATABASE = process.env.TEST_DATABASE_URL;
const DELAY = Number(process.env.ZEROS_JOURNEY_DELAY ?? 0), WINDOWS = process.env.ZEROS_JOURNEY_WINDOWS === "1" ? 1 : 2;
const NAMES = (process.env.ZEROS_JOURNEY_HOSTS ?? "mac,linux,windows").split(",");
type Clicked = { note: string; saved: string; committed: boolean; repositoryUntouched: boolean };
type Summary = { name: string; ok: boolean; step: string; reason?: string; room: string; released?: boolean; signedOut: boolean; cleaned: boolean; clicked: Clicked | null };

it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_RELAY_CLICKS === "1" && !!DATABASE)("uses three other machines by clicks", async () => {
  const relay = await localRelay({ minutes: 14, answering: false }), preview = await livePreview(relay.issuer, LEASE, DATABASE!);
  onTestFinished(() => preview.close());
  const root = mkdtempSync(join(realpathSync("/tmp"), "zclicks-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = (name: string) => { const at = join(root, name); mkdirSync(at, { mode: 0o700 }); return at; };
  const output: string[] = [], print = (line: string) => { output.push(line); console.log(line); }, handed: string[] = [];
  const desktop = folder("desktop"), appHome = folder("app"), login = randomBytes(24).toString("hex");

  process.env.ZEROS_JOURNEY_PREVIEW = preview.url;
  await import(PRELOAD);
  expect(await runCliAccount(["login", "--preview", LEASE], { home: appHome, secret: async () => login,
    out: line => { const code = /enter ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]; if (code) preview.approve(code, "a"); } })).toBe(0);
  const questions: string[] = [];
  const main = peer({ home: appHome, lease: LEASE, login, account: preview.people.a.id, relay: relay.origin, ask: async (...question) => { questions.push(githubQuestionText(...question).message); return true; } });
  onTestFinished(() => main.close());
  const { page, operated } = await appWindow({ main, preview, lease: LEASE, personal: randomUUID() });
  await turnOnRemote(page);

  let moving = true;
  onTestFinished(() => { moving = false; });
  const carry = async (from: string, to: string, name: string) => {
    const file = join(from, name);
    while (moving && !existsSync(file)) await sleep(50);
    if (!moving) return;
    await sleep(DELAY * 1000);
    const text = readFileSync(file, "utf8");
    handed.push(...[...text.matchAll(/\\?"(?:secret|code)\\?":\\?"([^"\\]+)/g)].map(found => found[1]!));
    rmSync(file);
    handover(to).write(name, JSON.parse(text));
  };
  const machines = NAMES.map(name => {
    const mine = folder(name), child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "relay-journey-host.ts"), "--clicks", "--windows", String(WINDOWS), ...(WINDOWS === 1 ? ["--window-seconds", "720"] : []), "--name", name,
      "--relay", relay.origin, "--preview", LEASE, "--handover", mine, "--wait-minutes", "15"], {
      cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: folder(`home-${name}`), ZEROS_JOURNEY_PRELOAD: PRELOAD, ZEROS_JOURNEY_PREVIEW: preview.url } });
    onTestFinished(() => { child.kill("SIGKILL"); });
    let printed = "";
    createInterface({ input: child.stderr }).on("line", print);
    child.stdout.on("data", chunk => { printed += String(chunk); });
    void carry(mine, desktop, `invitation-${name}.json`);
    void carry(desktop, mine, `code-${name}.json`);
    void (async () => {
      const file = join(mine, `sign-in-${name}.json`);
      while (moving && !existsSync(file)) await sleep(50);
      if (moving) preview.approve((JSON.parse(readFileSync(file, "utf8")) as { code: string }).code, "a");
    })();
    return { name, mine, said: (line: string) => output.some(text => text.startsWith(`[relay-journey ${name}]`) && text.includes(line)),
      ended: new Promise<Summary>(done => child.once("close", () => { print(printed.trim()); done(JSON.parse(printed) as Summary); })) };
  });
  const all = (line: string) => expect.poll(() => machines.every(machine => machine.said(line) || machine.said("stopped at")), { timeout: 10 * 60_000 }).toBe(true);
  const running = clickJourney(page, NAMES, { handover: desktop, waitMs: 15 * 60_000, windows: WINDOWS, say: line => print(`[app] ${line}`), picture: picturesOf(page, resolve(".context/tmp/relay-clicks")),
    questions: { asked: async () => questions, allow: () => {} } });
  await all("wait for Relay");
  await relay.start();
  const first = Date.now();
  let paired = 0, second = first;
  if (WINDOWS === 2) {
    await expect.poll(() => output.some(line => line.startsWith("[app] paired")), { timeout: 10 * 60_000 }).toBe(true);
    paired = Date.now() - first;
    await relay.stop();
    await all("wait for the second window");
    await relay.start();
    second = Date.now();
  }
  const { hosts } = await running;
  print(`[rehearsal] ${DELAY}s per handover: paired after ${(paired / 1000).toFixed(1)}s, worked for ${((Date.now() - second) / 1000).toFixed(1)}s`);
  const summaries = await Promise.all(machines.map(machine => machine.ended));

  expect(hosts.map(({ name, ok, step, reason }) => ({ name, ok, step, reason }))).toEqual(NAMES.map(name => ({ name, ok: true, step: "done", reason: undefined })));
  for (const [index, summary] of summaries.entries())
    expect(summary).toMatchObject({ ok: true, step: "done", room: "removed", released: true, signedOut: true, cleaned: true, clicked: { note: hosts[index]!.note, saved: hosts[index]!.saved } });
  // Each push asks GitHub through a fetch first, and this preview refuses it there.
  expect(operated.filter(operation => /^git\.(fetch|push)$/.test(operation))).toEqual(NAMES.map(() => "git.fetch"));
  expect(preview.asked.filter(({ path }) => path === "/v1/remote-hosts/github-access")).toHaveLength(NAMES.length);
  for (const item of handed) expect(output.join("\n").includes(item), "a private value was printed").toBe(false);
  for (const { mine } of machines) expect(readdirSync(mine)).toEqual([]);
  expect(readdirSync(desktop)).toEqual([]);
}, 30 * 60_000);
