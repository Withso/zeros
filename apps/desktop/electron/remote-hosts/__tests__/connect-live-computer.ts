// A computer's half of the live run of `zeros connect`, on Linux, Windows or
// macOS: a standalone release of this checkout, and one real terminal in
// which a person signs in, adds the computer and answers. The app's half is
// connect-live-app.ts.
//
//   node --import tsx apps/desktop/electron/remote-hosts/__tests__/connect-live-computer.ts
//     --name <linux|windows|mac> --preview <slot>/<lease> --handover <private folder> [--wait-minutes 90]
//
// Linux and Windows use a home of their own. macOS keeps the machine's key in
// the login Keychain, so there it is the account's real home, and the run
// refuses one where Zeros' command was used before.
//
// Progress goes to stderr, one JSON result to stdout. Neither holds a code or
// a sign-in address.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { spawn } from "node-pty";
import { createPrivateWindowsProfile } from "../../../src/engine/host/windows-profile";
import { signIn, toApp, toComputer, type Said, type Told } from "./connect-live-handover";
import { before, handover, pause } from "./relay-journey-handover";

const checkout = fileURLToPath(new URL("../../../../../", import.meta.url));
const windows = process.platform === "win32", mac = process.platform === "darwin";
const seconds = 1000, minutes = 60 * seconds;
const { values: options } = parseArgs({ options: {
  name: { type: "string" }, preview: { type: "string" }, handover: { type: "string" }, "wait-minutes": { type: "string", default: "90" },
} });
const report = { name: options.name ?? "", platform: process.platform, arch: process.arch, ok: false, step: "arguments", reason: undefined as string | undefined,
  ran: 0, declined: 0, unasked: 0, signedOut: false, forgotten: false, cleaned: false };
const say = (line: string) => console.error(`[connect-live ${report.name}] ${line}`);
const step = (name: string) => { report.step = name; say(name); };
class Failed extends Error {}
const reasonOf = (error: unknown) => error instanceof Failed ? error.message : `Unexpected ${(error as Error | null)?.name ?? "failure"} while: ${report.step}.`;
const text = (file: string) => { const raw = readFileSync(file); return (raw[0] === 0xff && raw[1] === 0xfe ? raw.toString("utf16le") : raw.toString("utf8")).replace(/^\ufeff/, "").trim(); };

async function main() {
  const { name, preview } = options, wait = Number(options["wait-minutes"]) * minutes;
  if (!name || !/^[a-z0-9-]{1,32}$/.test(name) || !preview || !/^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/.test(preview) || !options.handover || !(wait > 0)) throw new Failed("Check the arguments.");
  const files = handover(resolve(options.handover)), interrupted = new AbortController(), interrupt = () => interrupted.abort(new Failed("Interrupted."));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, interrupt);
  const by = (ms: number, why: string) => {
    const late = new AbortController();
    setTimeout(() => late.abort(new Failed(why)), ms).unref();
    return AbortSignal.any([interrupted.signal, late.signal]);
  };
  const waiting = by(wait, "The wait ended first.");

  step("prepare");
  const base = realpathSync.native(homedir());
  const work = windows ? join(base, ".zc-" + randomBytes(4).toString("hex")) : mkdtempSync(join(base, ".zc-"));
  if (windows) createPrivateWindowsProfile(work);
  const home = mac ? base : work, release = join(work, "release"), temp = join(work, "t");
  mkdirSync(temp, { mode: 0o700 });
  /** What the command keeps in a home. */
  const kept = [".zeros-cli-dev", ".local-zeros-dev"].map(folder => join(home, folder)), written: string[] = [];
  const used = mac && kept.some(path => lstatSync(path, { throwIfNoEntry: false }));
  const inherited = windows ? ["PATH", "SystemRoot", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData",
    "PROCESSOR_ARCHITECTURE", "COMPUTERNAME", "USERNAME", "USERDOMAIN"] : ["PATH", "USER", "LOGNAME", "SHELL"];
  const env: Record<string, string> = {
    ...Object.fromEntries(inherited.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]])),
    HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp,
    ...(windows && { USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") }),
    // The rehearsal answers for the preview and its sign-in on loopback.
    ...(process.env.ZEROS_JOURNEY_PRELOAD && { NODE_OPTIONS: `--import=${process.env.ZEROS_JOURNEY_PRELOAD}`, ZEROS_JOURNEY_PREVIEW: process.env.ZEROS_JOURNEY_PREVIEW! }),
  };
  const install = join(home, ".local-zeros-dev", "install"), node = join(install, windows ? "node.exe" : "node");
  const run = (file: string, args: string[]) => {
    try { execFileSync(file, args, { cwd: work, env, timeout: 5 * minutes, windowsHide: true, stdio: "ignore" }); } catch { throw new Failed(`A command failed while: ${report.step}.`); }
  };
  const open = new Set<ReturnType<typeof spawn>>();
  /** Zeros' command in a terminal of its own. */
  function terminal(...args: string[]) {
    const child = spawn(node, ["--no-global-search-paths", join(install, "zeros.cjs"), ...args], { cwd: work, env, cols: 4000 });
    open.add(child);
    let log = "", over = false;
    child.onData(chunk => { log += chunk; });
    const exit = new Promise<number>(done => child.onExit(({ exitCode }) => { open.delete(child); over = true; done(exitCode); }));
    const shown = () => stripVTControlCharacters(log);
    return {
      exit, shown, over: () => over, kill: () => { if (open.has(child)) child.kill(); },
      type: (line: string) => child.write(line + "\r"), interrupt: () => child.write("\u0003"),
      /** Waits until the terminal says it after `from`, and gives where that ends. Windows' terminal drops spaces at a line's end. */
      async says(words: string | RegExp, from = 0, ms = minutes): Promise<{ found: RegExpExecArray; end: number }> {
        const late = AbortSignal.timeout(ms);
        const looked = typeof words === "string" ? new RegExp(words.trimEnd().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : words;
        for (;; await pause(100, waiting)) {
          const found = looked.exec(shown().slice(from));
          if (found) return { found, end: from + found.index + found[0].length };
          if (late.aborted) throw new Failed(`It waited for other words while: ${report.step}: ${this.said() ?? "it said nothing"}`);
          if (over) throw new Failed(`zeros ${args[0]} ended while: ${report.step}: ${this.said() ?? "it said nothing"}`);
        }
      },
      /** Its last words, without anything that could name an address, a code or a person. */
      said() { return shown().split(/\r?\n/).map(line => line.trim()).filter(line => line && !/phrase|:\/\/|[{}@]|\bzc-|\b\d{3} ?\d{3}\b|\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/i.test(line)).at(-1)?.slice(0, 200); },
    };
  }
  type Terminal = ReturnType<typeof terminal>;
  const phrase = randomBytes(24).toString("hex");
  const tell = (said: Said) => files.write(toApp(name), said);
  const told = () => files.take<Told>(toComputer(name), waiting, say);
  let signedIn = false, installed = false, serving: Terminal | undefined;

  async function login() {
    step("sign in");
    while (!signedIn) {
      waiting.throwIfAborted();
      const asked = terminal("login", "--preview", preview!), request = signIn(name!);
      let handed = false;
      try {
        let { end } = await asked.says("Choose a CLI unlock phrase");
        asked.type(phrase);
        end = (await asked.says("Confirm the phrase", end)).end;
        asked.type(phrase);
        const { found } = await asked.says(/Open (https:\/\/\S+) on a trusted device and enter ([A-Z0-9]{4}-[A-Z0-9]{4})\./, end);
        files.write(request, { url: found[1], code: found[2] });
        handed = true;
        say(`${request} is ready`);
        signedIn = await before(waiting, asked.exit) === 0;
      } finally { asked.kill(); files.discard(request); }
      if (!signedIn && !handed) throw new Failed("The sign-in could not start.");
    }
  }
  const served = async (at: Terminal, from = 0) => {
    const { found, end } = await at.says(/Serving commands on "([^"\r\n]+)" for its linked Cloud workspaces\./, from, 2 * minutes);
    await at.says("Approve each command here, or in the Zeros app.", end);
    return found[1]!;
  };
  const unlock = async (at: Terminal) => { const { end } = await at.says("CLI unlock phrase"); at.type(phrase); return end; };
  const landed = (file: string, expected: string, there: boolean) => {
    const path = join(home, file);
    written.push(path);
    if (existsSync(path) !== there) throw new Failed(there ? "The command left nothing" : "A command ran that nobody allowed");
    if (there && text(path) !== expected) throw new Failed("The command left something else");
  };

  async function journey() {
    if (used) throw new Failed("Zeros' command was used in this home before. Use an account of its own on this Mac.");
    step("build the standalone release");
    try {
      execFileSync(process.execPath, ["scripts/build-internal-release.mjs", "1", release, "--standalone"], { cwd: checkout, timeout: 5 * minutes, windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
        input: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) });
    } catch { throw new Failed("Build with the official Node 24 distribution and this checkout's installed dependencies."); }
    step("install it");
    const bootstrap = join(checkout, "scripts", "internal-release", windows ? "bootstrap.ps1" : "bootstrap.sh");
    installed = true;
    run(windows ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/sh",
      [...(windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"] : []), bootstrap, release, join(release, "issuer.pub")]);
    await login();
    // The name the app will show is the one this computer says.
    const own = execFileSync(node, ["-p", "require('node:os').hostname()"], { env, encoding: "utf8" }).trim();
    tell({ ready: own });

    let last = await told();
    if (last.do !== "connect") throw new Failed("The app gave up.");
    step("add this computer");
    const [, , code] = last.line.split(" "), at = serving = terminal("connect", code!);
    await unlock(at);
    const compared = await at.says(/Comparison code: (\d{3} ?\d{3}|\S+)/, 0, 2 * minutes);
    await at.says("Type yes if the codes match: ", compared.end);
    tell({ code: compared.found[1]! });
    last = await told();
    if (last.do !== "compared") throw new Failed("The app gave up.");
    at.type(last.same ? "yes" : "no");
    if (!last.same) throw new Failed("The two codes or names differ.");
    let from = (await at.says("Paired with ", compared.end, 3 * minutes)).end, term = at;
    tell({ serving: await served(term, from) });
    from = term.shown().length;

    for (;;) {
      last = await told();
      if (last.do === "stop") throw new Failed("The app gave up.");
      if (last.do === "answer") {
        step(last.with === "yes" ? "allow a command here" : "decline a command here");
        const asked = await term.says(last.command, from, 5 * minutes), question = await term.says("Run it? Type y or yes and press Enter.", asked.end);
        if (!term.shown().slice(from, question.end).includes("Command request from the Cloud workspace")) throw new Failed("It didn't say who asks");
        // Keys typed as the question appears count for nothing. A person reads it first.
        await pause(2 * seconds, waiting);
        term.type(last.with === "yes" ? "y" : "n");
        if (last.with === "yes") {
          from = (await term.says("Finished: completed, exit code 0.", question.end)).end;
          landed(last.file, last.text, true);
          report.ran++;
        } else {
          from = (await term.says("Declined. It was not run.", question.end)).end;
          await pause(2 * seconds, waiting);
          landed(last.file, last.text, false);
          report.declined++;
        }
        tell({ done: true });
      } else if (last.do === "watch") {
        step(`watch the app allow a command (${last.for})`);
        const { found, end } = await term.says(/Run it\? Type y or yes and press Enter\.|Finished: completed, exit code 0\./, from, 5 * minutes), asked = found[0].startsWith("Run it?");
        if (!term.shown().slice(from, end).includes(last.command)) throw new Failed("The terminal shows another command");
        from = end;
        if (asked) {
          tell({ asked: true });
          const approved = await term.says("Approved in the Zeros app. Running: ", from, 3 * minutes);
          from = (await term.says("Finished: completed, exit code 0.", approved.end)).end;
        } else report.unasked++;
        landed(last.file, last.text, true);
        report.ran++;
        tell({ done: true });
      } else if (last.do === "restart") {
        step("end it with Ctrl-C and start it again");
        term.interrupt();
        if (await before(by(30 * seconds, "Ctrl-C didn't end it."), term.exit) !== 0) throw new Failed("Ctrl-C ended it badly");
        serving = term = terminal("connect");
        await unlock(term);
        await served(term);
        from = term.shown().length;
        tell({ done: true });
      } else if (last.do === "removed") {
        step("removed in the app");
        await before(by(2 * minutes, `It went on after it was removed: ${term.said()}`), term.exit);
        say(`it said: ${term.said() ?? "nothing"}`);
        tell({ done: true });
        return;
      }
    }
  }

  let failure: unknown;
  try { await journey(); } catch (error) { failure = error; }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, interrupt);
  const reached = report.step;
  if (failure) {
    say(`stopped at: ${reached}: ${reasonOf(failure)}`);
    try { tell({ failed: reasonOf(failure) }); } catch { /* The folder is gone. */ }
  }
  const attempt = async (what: string, act: () => unknown) => { try { await act(); return true; } catch { say(`could not ${what}`); return false; } };
  const finish = async (args: string[], locked: boolean) => {
    const child = terminal(...args), slow = setTimeout(() => child.kill(), 45 * seconds);
    // Its own wait may be over by now.
    if (locked) { while (!child.over() && !child.shown().includes("CLI unlock phrase")) await pause(100, AbortSignal.timeout(30 * seconds)); child.type(phrase); }
    try { if (await child.exit !== 0) throw new Error(); } finally { clearTimeout(slow); }
  };
  if (serving && !serving.over()) {
    serving.interrupt();
    await Promise.race([serving.exit, pause(20 * seconds, new AbortController().signal)]);
    serving.kill();
  }
  if (installed && existsSync(node)) {
    // Also takes the key out of the login Keychain.
    report.forgotten = await attempt("forget the key", () => finish(["machine", "forget", "--local-only", "--preview", preview], false));
    if (signedIn) report.signedOut = await attempt("sign out", () => finish(["logout", "--preview", preview], true));
  }
  files.discard(signIn(name));
  report.cleaned = await attempt("remove what this run made", () => {
    for (const child of open) child.kill();
    const mine = [work, ...written, ...(mac && !used ? kept : [])].filter(path => lstatSync(path, { throwIfNoEntry: false }));
    if (!windows) for (const path of mine) execFileSync("chmod", ["-R", "u+w", path], { stdio: "ignore" });
    for (const path of mine) rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    if (mine.some(path => lstatSync(path, { throwIfNoEntry: false }))) throw new Error();
  });
  report.step = reached;
  if (failure) throw failure;
  report.step = "done";
  report.ok = report.ran === 5 && report.declined === 1 && report.unasked === 1 && report.forgotten && report.signedOut && report.cleaned;
}

main().catch((error: unknown) => { report.reason = reasonOf(error); }).finally(() => {
  process.stdout.write(JSON.stringify(report) + "\n", () => process.exit(report.ok ? 0 : 1));
});
