// The computer of the isolated person's walk: an installed release of this
// checkout, enrolled for an organization, with a closed space for whoever its
// administrator isolates. The windows are in isolated-person.browser.test.ts,
// on this machine or on another one.
//
//   node --import tsx apps/desktop/electron/remote-hosts/__tests__/isolated-host.ts
//     --relay <origin> --preview <slot>/<lease> --organization <id> --handover <private folder>
//     [--release <a built standalone release>] [--wait-minutes 50] [--window-seconds 720]
//
// Everything is done by the commands and answers a person at this computer has.
// Whom it isolates is chosen in the window. Progress goes to stderr, one JSON
// result to stdout. Neither holds an invitation, a code, a phrase or an address.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { spawn } from "node-pty";
import { stagingTarget } from "../../../../relay/src/staging-proof";
import { Failed } from "./live-shared-desktop";
import { before, handover, pause } from "./relay-journey-handover";

/** What the windows need to know. `planted`: a file of the computer's owner, and what is in it. */
export interface Prepared { planted: { file: string; text: string }; port: number }
export interface IsolatedInvitation { text: string }
/** Processes of this run there now: in closed spaces, and those a terminal started on the computer itself. */
export interface Seen { inSpaces: number; outside: number }

const checkout = fileURLToPath(new URL("../../../../../", import.meta.url)), seconds = 1000, minutes = 60 * seconds;
const { values: options } = parseArgs({ options: {
  relay: { type: "string" }, preview: { type: "string" }, organization: { type: "string" }, handover: { type: "string" }, release: { type: "string" },
  "wait-minutes": { type: "string", default: "50" }, "window-seconds": { type: "string", default: "720" },
} });
const report = { ok: false, step: "", reason: undefined as string | undefined, spaces: "", room: "none", released: false, signedOut: false, cleaned: false };
const say = (line: string) => console.error(`[computer] ${line}`);
const step = (name: string) => { report.step = name; say(name); };
const reasonOf = (error: unknown) => error instanceof Failed ? error.message : `Unexpected ${(error as Error | null)?.name ?? "failure"} while: ${report.step}.`;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

async function main() {
  const { relay, preview, organization } = options;
  if (!relay || !preview || !organization || !UUID.test(organization) || !options.handover || process.platform !== "linux") throw new Failed("Check the arguments. Closed spaces need Linux.");
  const origin = stagingTarget(relay), files = handover(resolve(options.handover)), stopping = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stopping.abort(new Failed("Interrupted.")));
  const within = (ms: number, why: string) => {
    const late = new AbortController();
    setTimeout(() => late.abort(new Failed(why)), ms).unref();
    return AbortSignal.any([stopping.signal, late.signal]);
  };
  const waiting = within(Number(options["wait-minutes"]) * minutes, "The wait ended first.");

  const home = mkdtempSync(join(realpathSync.native(homedir()), ".zi-")), profile = join(home, "p"), repo = join(home, "web"), temp = join(home, "t"), mark = "zi" + randomBytes(6).toString("hex");
  mkdirSync(temp, { mode: 0o700 });
  const env: Record<string, string> = {
    ...Object.fromEntries(["PATH", "USER", "LOGNAME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]])),
    HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp, SHELL: "/bin/bash", ZEROS_WALK: mark,
    ...(process.env.ZEROS_JOURNEY_PRELOAD && { NODE_OPTIONS: `--import=${process.env.ZEROS_JOURNEY_PRELOAD}`, ZEROS_JOURNEY_PREVIEW: process.env.ZEROS_JOURNEY_PREVIEW! }),
  };
  const run = (file: string, args: string[], timeout: number, cwd = home) => {
    try { return execFileSync(file, args, { cwd, env, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { throw new Failed(`A command failed while: ${report.step}. ${String((error as { stderr?: string }).stderr ?? "").split("\n")[0]!.slice(0, 200)}`); }
  };
  const install = join(home, ".local-zeros", "install"), node = join(install, "node"), script = ["--no-global-search-paths", join(install, "zeros.cjs")];
  const cli = (args: string[], timeout = 60 * seconds) => run(node, [...script, ...args], timeout), git = (...args: string[]) => run("git", args, 30 * seconds, repo);
  const open = new Set<ReturnType<typeof spawn>>();
  function terminal(args: string[], answers: [string, string][] = []) {
    const child = spawn(node, [...script, ...args], { cwd: home, env, cols: 4000 });
    open.add(child);
    let log = "", read = 0;
    child.onData(chunk => {
      log += chunk;
      const next = answers[0] && log.indexOf(answers[0][0], read);
      if (next === undefined || next < 0) return;
      read = next + answers[0]![0].length;
      child.write(answers.shift()![1] + "\r");
    });
    const exit = new Promise<number>(done => child.onExit(({ exitCode }) => { open.delete(child); done(exitCode); }));
    return {
      exit, kill: () => { if (open.has(child)) child.kill(); }, type: (line: string) => child.write(line + "\r"), text: () => stripVTControlCharacters(log),
      said() { return this.text().split(/\r?\n/).map(line => line.trim()).filter(line => line && !/phrase|:\/\/|[{}@]|\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/i.test(line)).at(-1)?.slice(0, 200); },
    };
  }
  const phrase = randomBytes(24).toString("hex"), login = randomBytes(24).toString("hex");
  const hostPrompt: [string, string] = ["Host unlock phrase", phrase], loginPrompt: [string, string] = ["CLI unlock phrase", login], atProfile = ["--profile", profile], atPreview = ["--preview", preview];
  async function command(args: string[], answers: [string, string][], limit = 60 * seconds) {
    const ran = terminal(args, [...answers]), slow = setTimeout(() => ran.kill(), limit);
    try { if (await ran.exit !== 0) throw new Failed(`zeros ${args.slice(0, 3).join(" ")} did not finish: ${ran.said() ?? "it said nothing"}`); } finally { clearTimeout(slow); }
    return ran.text();
  }
  /** By what each process of this account was started with and in which group it is, as somebody at the computer could see. */
  const look = (): Seen => {
    const seen = { inSpaces: 0, outside: 0 };
    for (const pid of readdirSync("/proc")) if (/^\d+$/.test(pid)) try {
      if (/zerosspaces/.test(readFileSync(`/proc/${pid}/cgroup`, "utf8"))) seen.inSpaces++;
      else if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(mark)) seen.outside++;
    } catch { /* it ended, or is somebody else's */ }
    return seen;
  };

  let host: ReturnType<typeof terminal> | undefined, signedIn = false, enrolled = false, reserved = false;
  async function journey() {
    const release = options.release ? resolve(options.release) : join(home, "release");
    if (!options.release) {
      step("build the standalone release");
      try {
        execFileSync(process.execPath, ["scripts/build-internal-release.mjs", "1", release, "--standalone"],
          { cwd: checkout, input: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), timeout: 10 * minutes, stdio: ["pipe", "ignore", "ignore"] });
      } catch { throw new Failed("Build with the official Node 24 distribution and this checkout's installed dependencies."); }
    }
    step("install it for this home");
    run("/bin/sh", [join(checkout, "scripts", "internal-release", "bootstrap.sh"), release, join(release, "issuer.pub")], 10 * minutes);
    step("make a repository and a host profile");
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    const port = 4173;
    writeFileSync(join(repo, "README.md"), "original\n");
    mkdirSync(join(repo, ".zeros"));
    writeFileSync(join(repo, ".zeros", "settings.toml"), `[scripts]\nsetup = "echo Setup ran in $PWD"\nrun = "echo Run is up; exec python3 -m http.server ${port} --bind 127.0.0.1"\n`);
    git("add", "-A", "-f");
    git("-c", "user.name=This Computer", "-c", "user.email=computer@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");
    const init = terminal(["host", "init", ...atProfile], [["New host unlock", phrase], ["Confirm host unlock", phrase], ["Store the unlock key", "n"]]);
    if (await before(waiting, init.exit) !== 0) throw new Failed("The host profile could not be made.");
    const status = terminal(["host", "spaces", "status", ...atProfile]);
    report.spaces = (await status.exit) === 0 ? "ready" : status.text().trim().slice(0, 600);
    if (report.spaces !== "ready") throw new Failed("This computer keeps no closed spaces. See `spaces` for what it lacks.");
    const planted = { file: join(home, "owner-notes.txt"), text: randomUUID() };
    writeFileSync(planted.file, planted.text + "\n", { mode: 0o600 });

    step("sign in");
    const name = "sign-in-computer.json";
    for (let handed = false; ; handed = false) {
      const asked = terminal(["login", ...atPreview], [["Choose a CLI unlock phrase", login], ["Confirm the phrase", login]]);
      let code: number | undefined;
      void asked.exit.then(value => { code = value; });
      try {
        while (code === undefined) {
          const device = !handed && /Open (https:\/\/\S+) on a trusted device and enter ([A-Z0-9]{4}-[A-Z0-9]{4})\./.exec(asked.text());
          if (device) { files.write(name, { url: device[1], code: device[2] }); handed = true; say(`${name} is ready`); }
          await pause(200, waiting);
        }
      } finally { asked.kill(); files.discard(name); }
      if (code === 0) break;
      if (!handed) throw new Failed("The sign-in could not start.");
    }
    signedIn = true;
    const account = UUID.exec(await command(["whoami", ...atPreview], [loginPrompt]))?.[0];
    if (!account) throw new Failed("The sign-in names no account.");

    step("enroll the computer");
    await command(["host", "enroll", "--organization", organization!, "--name", "studio-linux", ...atPreview, ...atProfile], [hostPrompt, loginPrompt]);
    enrolled = true;
    const projectId = /Created project ([0-9a-f-]{36})/.exec(await command(["host", "projects", "create", "Walk", ...atPreview, ...atProfile], [loginPrompt]))?.[1];
    if (!projectId) throw new Failed("No project was made.");
    cli(["host", "repositories", "approve", "web", repo, ...atProfile]);
    cli(["host", "repositories", "place", "web", "--project", projectId, ...atProfile]);
    await command(["host", "people", "trust", "on", ...atPreview, ...atProfile], [loginPrompt]);
    await command(["host", "people", "set", account, "--project", `${projectId}=read,edit,create-workspace,commit-local,push-publish,run-agent,terminal`, "--trusted", "--full-terminal", ...atPreview, ...atProfile], [loginPrompt]);

    files.write("prepared.json", { planted, port } satisfies Prepared);
    step("wait for go.json");
    await files.take("go.json", waiting);
    const signal = within(Number(options["window-seconds"]) * seconds, "The window closed first.");
    const until = async (what: () => unknown, why: string) => { while (!what()) { if (serving && !open.size) throw new Failed("The host stopped."); await pause(150, signal); } void why; };
    step("start the host through Relay");
    let serving: ReturnType<typeof terminal> | undefined;
    for (let attempt = 1; ; attempt++) {
      const next = serving = host = terminal(["host", "start", "--relay", origin, ...atProfile, ...atPreview, "--terminal"], [hostPrompt, loginPrompt]);
      let ended = false;
      void next.exit.then(() => { ended = true; });
      while (!ended && !next.text().includes("is online through Relay")) await pause(150, signal);
      reserved ||= next.text().includes("Reserved a Relay room");
      if (!ended) break;
      if (attempt === 4) throw new Failed(next.said() ?? "The host stopped.");
    }
    reserved = true;

    // Each person's device, as somebody at this computer lets it in, and the second person's once more after they were taken off it.
    const pairing = (async () => {
      for (const who of ["a", "b", "b"] as const) {
        const { fullTerminal } = await files.take<{ fullTerminal: boolean }>(`invite-${who}.json`, signal);
        step(`invite ${who}`);
        const invite = terminal(["host", "invite", ...atProfile]), line = () => invite.text().split(/\r?\n/).map(text => text.trim()).find(text => text.startsWith("{") && text.endsWith("}"));
        await until(line, "no invitation");
        files.write(`invitation-${who}.json`, { text: line()! } satisfies IsolatedInvitation);
        const { code } = await files.take<{ code: string }>(`code-${who}.json`, signal);
        await until(() => invite.text().includes("Type the code"), "no question");
        invite.type(code);
        // The administrator's word in the window is one half of a full terminal. The invitation asks the computer's owner for the other, and only then.
        if (fullTerminal) {
          await until(() => invite.text().includes("Type yes to allow a full terminal"), "no question");
          invite.type("yes");
        }
        await before(signal, invite.exit);
        if (!invite.text().includes("Device approved.")) throw new Failed(`The device of ${who} was not approved.`);
        if (invite.text().includes("Allowed a full terminal.") !== fullTerminal) throw new Failed(`The device of ${who} has a full terminal: ${!fullTerminal}.`);
        files.write(`approved-${who}.json`, {});
      }
    })();
    pairing.catch(() => {});
    // The windows ask what runs here, as often as they like, and say when they are done.
    const done = files.take("done.json", signal), looks = (async () => {
      for (;;) { await files.take("look.json", signal); files.write("seen.json", look()); }
    })();
    step("serve the windows");
    await Promise.race([done, looks, pairing.then(() => done), before(signal, serving.exit).then(() => { throw new Failed("The host stopped."); })]);
  }

  let failure: unknown;
  try { await journey(); } catch (error) { failure = error; }
  const reached = report.step;
  if (failure) say(`stopped at: ${reached}: ${reasonOf(failure)}`);
  const attempt = async (name: string, work: () => unknown) => { try { await work(); return true; } catch { say(`could not ${name}`); return false; } };
  if (host) {
    await attempt("stop the host", () => cli(["host", "stop", ...atProfile], 15 * seconds));
    await Promise.race([host.exit, sleep(15 * seconds)]);
    host.kill();
  }
  if (reserved) report.room = await attempt("free the Relay room", () => command(["host", "remove-room", "--relay", origin, ...atProfile, ...atPreview], [hostPrompt, loginPrompt], 30 * seconds)) ? "removed" : "left to expire";
  if (enrolled) report.released = await attempt("release the computer", () => command(["host", "release", ...atPreview, ...atProfile], [loginPrompt]));
  if (signedIn) report.signedOut = await attempt("sign out", () => command(["logout", ...atPreview], [loginPrompt], 30 * seconds));
  for (const name of ["prepared.json", "seen.json", "look.json", "go.json", ...["a", "b"].flatMap(who => [`invite-${who}.json`, `invitation-${who}.json`, `code-${who}.json`, `approved-${who}.json`])]) files.discard(name);
  report.cleaned = await attempt("remove this run's home", () => {
    for (const child of open) child.kill();
    execFileSync("chmod", ["-R", "u+w", home], { stdio: "ignore" });
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }) && look().inSpaces === 0;
  report.step = reached;
  if (failure) throw failure;
  report.step = "done";
  report.ok = report.room === "removed" && report.released && report.signedOut && report.cleaned;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((error: unknown) => { report.reason = reasonOf(error); }).finally(() => {
  process.stdout.write(JSON.stringify(report) + "\n", () => process.exit(report.ok ? 0 : 1));
});
