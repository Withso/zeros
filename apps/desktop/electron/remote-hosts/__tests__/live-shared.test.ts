// The rehearsal of the live two-person run on one machine: the installed
// release and its CLI, managed OpenCode, the local staging Relay, Zeros' own
// computer routes over a test PostgreSQL, and the app's main service in place
// of its window. Only the device sign-in is imitated. A courier carries each
// handover, as slowly as a person would.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { githubQuestionText } from "../../../shared/remote-github-confirmation";
import { appWindow } from "./fixtures/app-window";
import { livePreview } from "./fixtures/live-preview";
import { ownerJourney, type OwnerResult, type Questions } from "./live-shared-desktop";
import { handsAt, picturesOf, turnOnRemote } from "./live-shared-window";
import { peer } from "./live-shared-peer";
import { localRelay } from "./recovery-fixture";
import { handover } from "./relay-journey-handover";

const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs");
const DATABASE = process.env.TEST_DATABASE_URL;
const DELAY = Number(process.env.ZEROS_JOURNEY_DELAY ?? 0);
type Options = { window?: number; delay?: number; withhold?: boolean; clicks?: boolean };
type Result = { ok: boolean; step: string; reason?: string; seconds: Record<string, number>; checks: Record<string, boolean>; planted: string[]; room: string; released: boolean; signedOut: number; cleaned: boolean };

async function rehearse({ window: seconds, delay = DELAY, withhold = false, clicks = false }: Options = {}) {
  const relay = await localRelay({ minutes: 15, answering: false });
  const preview = await livePreview(relay.issuer, LEASE, DATABASE!);
  onTestFinished(() => preview.close());
  const root = mkdtempSync(join(realpathSync("/tmp"), "zlive-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = (name: string) => { const at = join(root, name); mkdirSync(at, { mode: 0o700 }); return at; };
  const home = folder("home"), computer = folder("computer"), desktop = folder("desktop"), ownerHome = folder("owner");
  const output: string[] = [], print = (line: string) => { output.push(line); console.log(line); };

  // The owner's window: main's service with the owner's own second sign-in.
  process.env.ZEROS_JOURNEY_PREVIEW = preview.url;
  await import(PRELOAD);
  const login = randomBytes(24).toString("hex");
  expect(await runCliAccount(["login", "--preview", LEASE], { home: ownerHome, secret: async () => login,
    out: line => { const code = /enter ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]; if (code) preview.approve(code, "a"); } })).toBe(0);
  const asked: ReturnType<Questions["asked"]> = [];
  let choice: "Allow" | "Cancel" = "Cancel";
  const owner = peer({ home: ownerHome, lease: LEASE, login, account: preview.people.a.id, relay: relay.origin,
    ask: async (...question) => { asked.push(githubQuestionText(...question)); return choice === "Allow"; } });
  onTestFinished(() => owner.close());

  const { page } = clicks ? await appWindow({ main: owner, preview, lease: LEASE }) : { page: undefined };
  if (page) await turnOnRemote(page);

  const child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "live-shared-host.ts"), "--relay", relay.origin, "--preview", LEASE,
    "--organization", preview.organization, "--handover", computer, "--wait-minutes", "10", ...(seconds ? ["--window-seconds", String(seconds)] : [])], {
    cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, NODE_OPTIONS: `--import=${PRELOAD}`, ZEROS_JOURNEY_PRELOAD: PRELOAD, ZEROS_JOURNEY_PREVIEW: preview.url },
  });
  onTestFinished(() => { child.kill("SIGKILL"); });
  let printed = "";
  createInterface({ input: child.stderr }).on("line", print);
  child.stdout.on("data", chunk => { printed += String(chunk); });
  const ended = new Promise<Result>(done => child.once("close", () => { print(printed.trim()); done(JSON.parse(printed) as Result); }));

  const handed: string[] = [];
  let moving = true;
  onTestFinished(() => { moving = false; });
  const carry = async (from: string, to: string, name: string) => {
    const file = join(from, name);
    while (moving && !existsSync(file)) await sleep(50);
    if (!moving) return;
    await sleep(delay * 1000);
    const text = readFileSync(file, "utf8");
    handed.push(...[...text.matchAll(/"(?:secret|code|url)":"([^"]+)"/g)].map(found => found[1]!));
    rmSync(file);
    handover(to).write(name, JSON.parse(text));
  };
  if (!withhold) void carry(computer, desktop, "invitation-a.json");
  void carry(desktop, computer, "code-a.json");
  for (const who of ["a", "b", "c"] as const) void (async () => {
    const file = join(computer, `sign-in-${who}.json`);
    while (moving && !existsSync(file)) await sleep(50);
    if (!moving) return;
    const { code, url } = JSON.parse(readFileSync(file, "utf8")) as { code: string; url: string };
    handed.push(code, url);
    preview.approve(code, who);
  })();
  await expect.poll(() => output.some(line => line.endsWith("wait for Relay")) || child.exitCode !== null, { timeout: 8 * 60_000 }).toBe(true);
  await sleep(1000);
  await relay.start();
  const opened = Date.now();
  const [window, host] = await Promise.all([ownerJourney(owner, { handover: desktop, waitMs: 60_000 + delay * 1000,
    questions: { answer: next => { choice = next; }, asked: () => asked }, ...(page && { hands: handsAt(page, picturesOf(page, resolve(".context/tmp/live-window"))) }), say: line => print(`[window] ${line}`) }), ended]);
  print(`[rehearsal] ${delay}s per handover: ${((Date.now() - opened) / 1000).toFixed(1)}s from Relay's first answer to its room freed`);
  /** Nothing printed holds a handover or an email, nothing is left, and Zeros never saw this run's names. */
  const checkClean = async () => {
    const all = output.join("\n");
    for (const item of [...handed, ...Object.values(preview.people).map(person => person.email)]) expect(all.includes(item), "a private value was printed").toBe(false);
    for (const at of [computer, desktop]) expect(readdirSync(at)).toEqual([]);
    expect(readdirSync(home).filter(name => name.startsWith(".zl-"))).toEqual([]);
    const planted = host.planted[0]!;
    expect((await preview.rows()).filter(row => row.includes(planted))).toEqual([]);
    // Zeros hears the repository's GitHub name, to look for its pull request and to check access.
    expect(preview.asked.filter(({ path, body }) => (path + body).replaceAll(`example/${planted}`, "").includes(planted)).map(({ path }) => path)).toEqual([]);
  };
  return { window, host, preview, checkClean, output };
}

describe.runIf(process.platform === "linux" && process.env.ZEROS_TEST_LIVE_SHARED === "1" && !!DATABASE)("the live two-person run, rehearsed", () => {
  it("takes two signed-in people through one shared computer, from Relay's first answer to its room freed", async () => {
    const { window, host, preview, checkClean } = await rehearse();
    const all = (result: { checks: Record<string, boolean> }) => Object.values(result.checks).every(Boolean);
    expect(host).toMatchObject({ ok: true, step: "done", room: "removed", released: true, signedOut: 3, cleaned: true });
    expect(window).toMatchObject({ ok: true, step: "done" } satisfies Partial<OwnerResult>);
    expect([all(host), all(window)]).toEqual([true, true]);
    expect(window.questions).toHaveLength(2);
    expect(window.questions[0]).toMatchObject({ message: "Use GitHub on Shared computer?", buttons: ["Allow", "Cancel"] });
    expect(preview.asked.filter(({ path }) => path === "/v1/remote-hosts/github-access")).toHaveLength(1);
    await checkClean();
  }, 20 * 60_000);

  it("shows the owner the member's message in their window, where they stop, resume and push by clicks", async () => {
    const { window, host, preview, checkClean } = await rehearse({ clicks: true });
    expect(host).toMatchObject({ ok: true, step: "done" });
    expect(window).toMatchObject({ ok: true, step: "done" });
    expect(window.window).toMatchObject({ "the member's waiting message": "done", "press Stop": "done", "the pause": "done", "press Resume": "done", "press Push": "done", "why the push stopped": "done" });
    expect(window.questions).toHaveLength(2);
    expect(preview.asked.filter(({ path }) => path === "/v1/remote-hosts/github-access")).toHaveLength(1);
    await checkClean();
  }, 20 * 60_000);

  it("ends by itself when the owner never pairs", async () => {
    const { window, host, checkClean } = await rehearse({ window: 80, withhold: true });
    expect(window).toMatchObject({ ok: false, step: "wait for the invitation", reason: "No invitation arrived." });
    expect(host).toMatchObject({ ok: false, step: "wait for the code", reason: "The window closed first.", room: "removed", released: true, signedOut: 3, cleaned: true });
    await checkClean();
  }, 10 * 60_000);

  it("stops both sides when the window closes partway", async () => {
    const { window, host, checkClean } = await rehearse({ window: 64, delay: 11 });
    expect(window).toMatchObject({ ok: false, reason: "The window closed first." });
    expect(["wait for the invitation", "pair", "wait for approval"]).not.toContain(window.step);
    expect(host).toMatchObject({ ok: false, reason: "The window closed first.", room: "removed", released: true, signedOut: 3, cleaned: true });
    await checkClean();
  }, 10 * 60_000);
});
