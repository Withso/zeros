// One machine's half of the Relay journey: a standalone release of this
// checkout, installed for a disposable home, serving through the staging
// Relay for as long as that Relay's window lasts. The app's half is
// relay-journey-desktop.ts. Everything slow happens before the window opens.
//
//   node --import tsx apps/desktop/electron/remote-hosts/__tests__/relay-journey-host.ts
//     --name <linux|windows> --relay <origin> --preview <slot>/<lease> --handover <private folder>
//     [--wait-minutes 40] [--window-seconds 315]
//
// Progress goes to stderr, one JSON summary to stdout. Neither ever holds an
// invitation, a code, a phrase or a sign-in address.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { spawn } from "node-pty";
import { callHostAdmin } from "../../../src/engine/host/admin-channel";
import { managedOpenCode } from "../../../src/engine/host/agent-cli";
import { createPrivateWindowsProfile } from "../../../src/engine/host/windows-profile";
import { stagingTarget } from "../../../../relay/src/staging-proof";
import { before, CUES, GRANT, handover, pause, REPOSITORY, type Confirmed, type Invited } from "./relay-journey-handover";
import { EDITED, offlineOpenCode, scriptedOpenCodeModel } from "./scripted-opencode-model";

const checkout = fileURLToPath(new URL("../../../../../", import.meta.url));
const windows = process.platform === "win32";
const seconds = 1000, minutes = 60 * seconds;
/** Kept back from the window to stop the host and free its room while Relay still answers. */
const CLOSING = 25 * seconds;
/** How long a revoked device can still reach the host, to be refused by it. */
const LINGER = 10 * seconds;

const { values: options } = parseArgs({ options: {
  name: { type: "string" }, relay: { type: "string" }, preview: { type: "string" }, handover: { type: "string" },
  "wait-minutes": { type: "string", default: "40" }, "window-seconds": { type: "string", default: "315" },
} });

interface Disk {
  repository: { untouched: boolean };
  workspaces: { files: Record<string, string>; edited: "original" | "written" | "denied" | "approved" | "other" }[];
}
const report = {
  name: options.name ?? "", platform: process.platform, arch: process.arch, ok: false, step: "arguments",
  reason: undefined as string | undefined, seconds: {} as Record<string, number>, disk: null as Disk | null,
  modelRequests: 0, room: "none" as "none" | "removed" | "left to expire", signedOut: false, cleaned: false,
};
const started = Date.now();
let opened = 0;
const say = (line: string) => console.error(`[relay-journey ${report.name}] ${line}`);
function step(name: string) {
  report.step = name;
  if (opened) report.seconds[name] = Math.round((Date.now() - opened) / 100) / 10;
  say(`${name}${opened ? ` (${report.seconds[name]}s into the window)` : ""}`);
}
class Failed extends Error {}
/** Trying again would change nothing. */
class Unable extends Failed {}
/** Only this script's own words: another error's could name an address, a path or a record. */
const reasonOf = (error: unknown) => error instanceof Failed ? error.message : `Unexpected ${(error as Error | null)?.name ?? "failure"} while: ${report.step}.`;

async function main() {
  const { name, relay, preview } = options;
  const wait = Number(options["wait-minutes"]) * minutes, window = Number(options["window-seconds"]) * seconds;
  if (!name || !/^[a-z0-9-]{1,32}$/.test(name) || !relay || !preview || !/^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/.test(preview) ||
      !options.handover || !(wait > 0) || !(window > 2 * CLOSING)) throw new Failed("Check the arguments.");
  const origin = stagingTarget(relay);
  const files = handover(resolve(options.handover));
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort(new Failed("Interrupted."));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, interrupt);
  const until = (at: number, why: string) => {
    const late = new AbortController();
    setTimeout(() => late.abort(new Failed(why)), Math.max(0, at - Date.now())).unref();
    return AbortSignal.any([interrupted.signal, late.signal]);
  };
  const waiting = until(started + wait, "The wait ended first.");

  step("prepare");
  const base = realpathSync.native(homedir());
  const home = windows ? join(base, ".zj-" + randomBytes(4).toString("hex")) : mkdtempSync(join(base, ".zj-"));
  if (windows) createPrivateWindowsProfile(home);
  const temp = join(home, "t"), repo = join(home, "repo"), release = join(home, "release");
  const profile = join(home, "p");
  mkdirSync(temp, { mode: 0o700 });
  const inherited = windows ? ["PATH", "SystemRoot", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData",
    "PROCESSOR_ARCHITECTURE", "COMPUTERNAME", "USERNAME", "USERDOMAIN"] : ["PATH", "USER", "LOGNAME"];
  const env: Record<string, string> = {
    ...Object.fromEntries(inherited.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]])),
    ...offlineOpenCode, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp,
    ...(windows && { USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") }),
    // The rehearsal answers for the preview and its sign-in on loopback.
    ...(process.env.ZEROS_JOURNEY_PRELOAD && { NODE_OPTIONS: `--import=${process.env.ZEROS_JOURNEY_PRELOAD}`, ZEROS_JOURNEY_PREVIEW: process.env.ZEROS_JOURNEY_PREVIEW! }),
  };
  const run = (file: string, args: string[], timeout: number, cwd = home) => {
    try { return execFileSync(file, args, { cwd, env, timeout, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch { throw new Failed(`A command failed while: ${report.step}.`); }
  };
  const install = join(home, ".local-zeros", "install");
  const node = join(install, windows ? "node.exe" : "node");
  const script = ["--no-global-search-paths", join(install, "zeros.cjs")];
  const cli = (args: string[], timeout = 60 * seconds) => run(node, [...script, ...args], timeout);
  const git = (...args: string[]) => run("git", args, 30 * seconds, repo);

  /** The CLI at a terminal, answering its hidden prompts. */
  const open = new Set<ReturnType<typeof spawn>>();
  function terminal(args: string[], answers: [string, string][]) {
    const child = spawn(node, [...script, ...args], { cwd: home, env, cols: 400 });
    open.add(child);
    let log = "", at = 0;
    child.onData(chunk => {
      log += chunk;
      const next = answers[0] && log.indexOf(answers[0][0], at);
      if (next === undefined || next < 0) return;
      at = next + answers[0]![0].length;
      child.write(answers.shift()![1] + "\r");
    });
    const exit = new Promise<number>(done => child.onExit(({ exitCode }) => { open.delete(child); done(exitCode); }));
    return {
      exit, kill: () => { if (open.has(child)) child.kill(); },
      // Escape sequences of a Windows console would split what is looked for.
      text: () => stripVTControlCharacters(log),
      /** The host's own last words, without anything that could name an address, a code or a record. */
      said() {
        return this.text().split(/\r?\n/).map(line => line.trim())
          .filter(line => line && !/phrase|:\/\/|[{}]|\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/i.test(line)).at(-1)?.slice(0, 200);
      },
    };
  }
  const phrase = randomBytes(24).toString("hex"), login = randomBytes(24).toString("hex");
  const hostPrompt: [string, string] = ["Host unlock phrase", phrase], loginPrompt: [string, string] = ["CLI unlock phrase", login];
  const atProfile = ["--profile", profile];

  let model: Awaited<ReturnType<typeof scriptedOpenCodeModel>> | undefined;
  let host: ReturnType<typeof terminal> | undefined;
  let signedIn = false, reserved = false, head = "";
  let wrote: string | undefined;

  const trees = () => git("worktree", "list", "--porcelain").split(/\r?\n/).filter(line => line.startsWith("worktree "))
    .map(line => realpathSync.native(line.slice(9))).filter(tree => tree !== realpathSync.native(repo));
  function disk(): Disk {
    const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
    return {
      repository: { untouched: git("rev-parse", "HEAD").trim() === head && !git("status", "--porcelain").trim() && readFileSync(join(repo, EDITED), "utf8") === "original" },
      workspaces: trees().map(tree => {
        const changed = run("git", ["status", "--porcelain", "-uall", "-z"], 30 * seconds, tree).split("\0").filter(Boolean).map(line => line.slice(3));
        const text = readFileSync(join(tree, EDITED), "utf8");
        return {
          files: Object.fromEntries(changed.sort().map(file => [file, existsSync(join(tree, file)) ? sha(join(tree, file)) : "deleted"])),
          edited: text === "original" ? "original" : text === model?.resultOf(1) ? "denied" : text === model?.resultOf(2) ? "approved"
            : text === wrote ? "written" : "other",
        };
      }),
    };
  }

  /** Starts the host again when it could not come online: a Worker just deployed does not answer everywhere at once. */
  async function serve(first: boolean, signal: AbortSignal) {
    for (let attempt = 1; ; attempt++) {
      try { return await before(signal, start(first, signal)); } catch (error) {
        signal.throwIfAborted();
        if (attempt === 4 || error instanceof Unable) throw error;
        say(`not online yet: ${reasonOf(error)}`);
        await stop();
        await pause(1000, signal);
      }
    }
  }
  async function start(first: boolean, signal: AbortSignal) {
    const next = host = terminal(["host", "start", "--relay", origin, ...atProfile, ...(first ? ["--preview", preview!] : []), "--terminal"],
      first ? [hostPrompt, loginPrompt] : [hostPrompt]);
    let ended = false;
    void next.exit.then(() => { ended = true; });
    while (!next.text().includes("is online through Relay")) {
      if (next.text().includes("Reserved a Relay room")) reserved = true;
      if (ended) throw new Failed(next.said() ?? "The host stopped.");
      await pause(100, signal);
    }
    reserved = true;
    if (next.text().includes("terminals are unavailable")) throw new Unable("This machine cannot isolate a workspace terminal.");
    return next;
  }
  async function stop() {
    if (!host) return;
    const { exit, kill } = host;
    host = undefined;
    try { cli(["host", "stop", ...atProfile], 15 * seconds); } catch { kill(); }
    const slow = setTimeout(kill, 12 * seconds);
    await Promise.race([exit, sleep(15 * seconds)]);
    clearTimeout(slow);
  }
  const admin = async (request: Parameters<typeof callHostAdmin>[1]) => {
    const reply = await callHostAdmin(profile, request);
    if (!reply.ok) throw new Failed(`The host refused ${request.op}.`);
    return reply as unknown as Record<string, unknown>;
  };

  async function journey() {
    step("build the standalone release");
    const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    try {
      execFileSync(process.execPath, ["scripts/build-internal-release.mjs", "1", release, "--standalone"],
        { cwd: checkout, input: key, timeout: 5 * minutes, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    } catch { throw new Failed("Build with the official Node 24 distribution and this checkout's installed dependencies."); }
    step("install it for this home");
    const bootstrap = join(checkout, "scripts", "internal-release", windows ? "bootstrap.ps1" : "bootstrap.sh");
    const shell = windows ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/sh";
    run(shell, [...(windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"] : []), bootstrap, release, join(release, "issuer.pub")], 5 * minutes);
    step("install managed OpenCode and its loopback model");
    cli(["agents", "install", "opencode"], 5 * minutes);
    model = await scriptedOpenCodeModel({ folder: home, profile, executable: managedOpenCode(home)!.executable });
    step("make a repository and a host profile");
    mkdirSync(repo);
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(repo, EDITED), "original");
    git("add", EDITED);
    git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");
    head = git("rev-parse", "HEAD").trim();
    const init = terminal(["host", "init", ...atProfile], [["New host unlock", phrase], ["Confirm host unlock", phrase], ["Store the unlock key", "n"]]);
    if (await before(waiting, init.exit) !== 0) throw new Failed("The host profile could not be made.");
    const bubblewrap = process.env.ZEROS_TEST_BWRAP;
    if (bubblewrap) {
      const executable = join(home, "bwrap");
      copyFileSync(bubblewrap, executable);
      chmodSync(executable, 0o755);
      cli(["host", "bubblewrap", "set", ...atProfile, "--executable", executable, "--sha256", createHash("sha256").update(readFileSync(executable)).digest("hex")]);
    }
    step("wait for the sign-in");
    const request = `sign-in-${name}.json`;
    while (!signedIn) {
      waiting.throwIfAborted();
      const asked = terminal(["login", "--preview", preview!], [["Choose a CLI unlock phrase", login], ["Confirm the phrase", login]]);
      let handed = false, code: number | undefined;
      void asked.exit.then(value => { code = value; });
      try {
        while (code === undefined) {
          const device = !handed && /Open (https:\/\/\S+) on a trusted device and enter ([A-Z0-9]{4}-[A-Z0-9]{4})\./.exec(asked.text());
          if (device) {
            files.write(request, { url: device[1], code: device[2] });
            handed = true;
            say(`${request} is ready`);
          }
          await pause(200, waiting);
        }
      } finally {
        asked.kill();
        files.discard(request);
      }
      signedIn = code === 0;
      if (!signedIn && !handed) throw new Failed("The sign-in could not start.");
    }

    step("wait for Relay");
    for (let answers = 0; answers < 2; ) {
      // An unsigned reservation has no effect. Only the serving Worker calls it unauthenticated.
      const reply = await fetch(origin + "/issuer/reserve", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" }, redirect: "error",
        signal: AbortSignal.any([waiting, AbortSignal.timeout(5 * seconds)]) }).catch(() => undefined);
      await reply?.body?.cancel().catch(() => {});
      waiting.throwIfAborted();
      answers = reply?.status === 401 ? answers + 1 : 0;
      if (answers === 1) opened = Date.now();
      // A disabled Worker counts every question against its account's day.
      await pause(answers ? 300 : origin.startsWith("https:") ? 5 * seconds : 1000, waiting);
    }
    const closes = opened + window;
    const signal = until(closes - CLOSING, "The window closed first.");
    step("start the host through Relay");
    let serving = await serve(true, signal);
    await admin({ op: "repositories.approve", repositoryId: REPOSITORY, root: repo });
    const { invitation } = await admin({ op: "relay.invite" }) as unknown as Invited;
    files.write(`invitation-${name}.json`, { invitation, platform: process.platform, until: closes } satisfies Invited);
    say(`invitation-${name}.json is ready`);
    step("wait for the code");
    const { code } = await files.take<Confirmed>(`code-${name}.json`, signal, say);
    step("approve the device");
    let controllerId: string;
    for (;;) {
      signal.throwIfAborted();
      const offer = (await admin({ op: "relay.review" })).offer as { confirmed?: boolean; pairingId: string } | null;
      if (offer?.confirmed) {
        await admin({ op: "relay.approve", pairingId: offer.pairingId, code, repositories: { [REPOSITORY]: GRANT } });
        const { grants } = await admin({ op: "grants.list" }) as unknown as { grants: { controllerId: string; revokedAt?: number }[] };
        controllerId = grants.find(grant => grant.revokedAt === undefined)!.controllerId;
        break;
      }
      await pause(300, signal);
    }

    step("serve the device");
    const cued = async (cue: string) => {
      let ended = false;
      void serving.exit.then(() => { ended = true; });
      for (let tree: string | undefined; ; await pause(250, signal)) {
        if (ended) throw new Failed(serving.said() ?? "The host stopped.");
        tree ??= trees()[0];
        if (!tree) continue;
        if (existsSync(join(tree, cue))) break;
        const text = readFileSync(join(tree, EDITED), "utf8");
        if (text !== "original" && text !== model!.resultOf(1) && text !== model!.resultOf(2)) wrote = text;
      }
      // Its own reply leaves first.
      await pause(1000, signal);
    };
    await cued(CUES.restart);
    step("restart the host");
    await stop();
    serving = await serve(false, signal);
    step("serve the device again");
    await cued(CUES.revoke);
    step("revoke the device");
    cli(["disconnect", controllerId, ...atProfile]);
    await pause(LINGER, signal);
  }

  let failure: unknown;
  try { await journey(); } catch (error) { failure = error; }
  // A second interruption ends it at once.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, interrupt);
  if (failure) say(`stopped at: ${report.step}: ${reasonOf(failure)}`);
  const reached = report.step;
  const attempt = async (name: string, work: () => unknown) => {
    try { await work(); return true; } catch { say(`could not ${name}`); return false; }
  };
  await attempt("stop the host", stop);
  if (opened) report.seconds["host stopped"] = Math.round((Date.now() - opened) / 100) / 10;
  if (head) await attempt("read what is on disk", () => { report.disk = disk(); });
  report.modelRequests = model?.seen.context.length ?? 0;
  const finish = async (args: string[], answers: [string, string][]) => {
    const child = terminal(args, answers);
    const slow = setTimeout(() => child.kill(), 30 * seconds);
    try { if (await child.exit !== 0) throw new Error(); } finally { clearTimeout(slow); }
  };
  if (reserved) {
    report.room = await attempt("free the Relay room; it ends with the window", () =>
      finish(["host", "remove-room", "--relay", origin, ...atProfile, "--preview", preview], [hostPrompt, loginPrompt])) ? "removed" : "left to expire";
    report.seconds["room freed"] = Math.round((Date.now() - opened) / 100) / 10;
  }
  if (signedIn) report.signedOut = await attempt("sign out", () => finish(["logout", "--preview", preview], [loginPrompt]));
  files.discard(`invitation-${name}.json`);
  report.cleaned = await attempt("remove this run's home", () => {
    for (const child of open) child.kill();
    model?.close();
    if (!windows) execFileSync("chmod", ["-R", "u+w", home], { stdio: "ignore" });
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    if (lstatSync(home, { throwIfNoEntry: false })) throw new Error();
  });
  report.step = reached;
  if (failure) throw failure;
  const [workspace, ...others] = report.disk?.workspaces ?? [];
  if (!report.disk?.repository.untouched || !workspace || others.length || workspace.edited !== "approved" || workspace.files["denied.txt"] ||
      report.modelRequests !== 2) throw new Failed("What is on disk is not what the journey left.");
  report.step = "done";
  report.ok = report.room === "removed" && report.signedOut && report.cleaned;
}

main().catch((error: unknown) => {
  report.reason = reasonOf(error);
}).finally(() => {
  process.stdout.write(JSON.stringify(report) + "\n", () => process.exit(report.ok ? 0 : 1));
});
