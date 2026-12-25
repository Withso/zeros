// One machine's half of the Relay journey: a standalone release of this
// checkout, installed for a disposable home, serving through the staging
// Relay for as long as that Relay's window lasts. The app's half is
// relay-journey-desktop.ts. Everything slow happens before the window opens.
//
//   node --import tsx apps/desktop/electron/remote-hosts/__tests__/relay-journey-host.ts
//     --name <linux|windows> --relay <origin> --preview <slot>/<lease> --handover <private folder>
//     [--wait-minutes 40] [--window-seconds 315] [--clicks [--windows 2] | --agents | --cursor]
//
// With --clicks the computer is enrolled for the person who signs in, their
// device is paired with `zeros host invite`, and every change comes from
// someone clicking in the app. Pairing then takes the first window and the
// work the second, which opens once the first has closed.
//
// With --agents the computer is enrolled the same way, and its repository is
// retired once the device is paired: there is nothing to work on, and the app
// manages its agents (agents-proof.ts). Those are scripts, on a Mac or Linux.
//
// With --cursor it keeps its repository, and the app installs Cursor there and
// works in one workspace (last-clicks.ts). Its downloads stop half way until
// the first one was cancelled, so there is time to cancel it on any network.
//
// With --pull-request <owner/name> --repository <a clone of it> its agent asks
// for pull requests in a copy of that clone, by clicks as well. Relay is asked
// for only once go.json is in the folder (pull-request.browser.test.ts).
// With --organization <id> as well it is that organization's computer, whose
// administrator is the person who signs in.
//
// Progress goes to stderr, one JSON summary to stdout. Neither ever holds an
// invitation, a code, a phrase or a sign-in address.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { spawn } from "node-pty";
import { RemoteGithubProjectSchema } from "@zeros/protocol/remote-github";
import { callHostAdmin } from "../../../src/engine/host/admin-channel";
import { managedOpenCode } from "../../../src/engine/host/__tests__/managed-opencode";
import { createPrivateWindowsProfile } from "../../../src/engine/host/windows-profile";
import { stagingTarget } from "../../../../relay/src/staging-proof";
import { before, CANCELLED, CLEAN, CUES, GRANT, handover, pause, printOf, PULL, REPOSITORY, TYPED, type Answered, type Confirmed, type Invited, type Pasted } from "./relay-journey-handover";
import type { AgentsDone, AgentsReady } from "./agents-proof";
import { installScriptedLogins } from "./scripted-agent-logins";
import { EDITED, offlineOpenCode, promptFor, scriptedOpenCodeModel } from "./scripted-opencode-model";

const checkout = fileURLToPath(new URL("../../../../../", import.meta.url));
const windows = process.platform === "win32";
const seconds = 1000, minutes = 60 * seconds;
/** Kept back from the window to stop the host and free its room while Relay still answers. */
const CLOSING = 25 * seconds;
/** How long a revoked device can still reach the host, to be refused by it. */
const LINGER = 10 * seconds;
/** How long the computer is off, and then how long the person has to disconnect or forget it. */
const AWAY = 15 * seconds, LAST = 25 * seconds;

const { values: options } = parseArgs({ options: {
  name: { type: "string" }, relay: { type: "string" }, preview: { type: "string" }, handover: { type: "string" },
  "wait-minutes": { type: "string", default: "40" }, "window-seconds": { type: "string", default: "315" },
  "pull-request": { type: "string" }, repository: { type: "string" }, organization: { type: "string" },
  clicks: { type: "boolean", default: false }, agents: { type: "boolean", default: false }, cursor: { type: "boolean", default: false }, windows: { type: "string", default: "1" },
} });

/** The person clicks, on their own enrolled computer. */
const project = options["pull-request"], personal = options.clicks || options.agents || options.cursor || !!project;
/** What the person's clicks left. The prints are compared with the app's own. */
interface Clicked { repositoryUntouched: boolean; workspaces: number; committed: boolean; clean: boolean; note: string | null; saved: string | null; setup: boolean; run: boolean }
/** What the pull requests left: the commits of each workspace, and everyone they name. */
interface Published { repositoryUntouched: boolean; commits: number[]; people: string[]; clean: boolean }
interface Disk {
  repository: { untouched: boolean };
  workspaces: { files: Record<string, string>; edited: "original" | "written" | "denied" | "approved" | "other" }[];
}
const report = {
  name: options.name ?? "", platform: process.platform, arch: process.arch, ok: false, step: "arguments",
  reason: undefined as string | undefined, seconds: {} as Record<string, number>, disk: null as Disk | null, clicked: null as Clicked | null, published: null as Published | null, released: undefined as boolean | undefined,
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
      (options.agents && (options.clicks || windows)) || (options.cursor && (options.clicks || options.agents || !!project || windows)) || (project && (options.clicks || options.agents || !options.repository || !RemoteGithubProjectSchema.safeParse(project).success)) || !options.handover || !["1", "2"].includes(options.windows) || !(wait > 0) || !(window > 2 * CLOSING)) throw new Failed("Check the arguments.");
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
  const profile = join(home, "p"), goOn = join(home, "go-on");
  mkdirSync(temp, { mode: 0o700 });
  const inherited = windows ? ["PATH", "SystemRoot", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData",
    "PROCESSOR_ARCHITECTURE", "COMPUTERNAME", "USERNAME", "USERDOMAIN"] : ["PATH", "USER", "LOGNAME"];
  const env: Record<string, string> = {
    ...Object.fromEntries(inherited.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]])),
    ...offlineOpenCode, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp,
    ...(windows && { USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") }),
    // The rehearsal answers for the preview and its sign-in on loopback.
    ...(process.env.ZEROS_JOURNEY_PRELOAD && { NODE_OPTIONS: `--import=${process.env.ZEROS_JOURNEY_PRELOAD}`, ZEROS_JOURNEY_PREVIEW: process.env.ZEROS_JOURNEY_PREVIEW!,
      ...(personal && { ZEROS_JOURNEY_HOSTNAME: options.name! }), ...(process.env.ZEROS_JOURNEY_GITHUB && { ZEROS_JOURNEY_GITHUB: process.env.ZEROS_JOURNEY_GITHUB }) }),
  };
  const run = (file: string, args: string[], timeout: number, cwd = home) => {
    try { return execFileSync(file, args, { cwd, env, timeout, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch { throw new Failed(`A command failed while: ${report.step}.`); }
  };
  const install = join(home, ".local-zeros-dev", "install");
  const node = join(install, windows ? "node.exe" : "node");
  const script = ["--no-global-search-paths", join(install, "zeros.cjs")];
  const cli = (args: string[], timeout = 60 * seconds) => run(node, [...script, ...args], timeout);
  const git = (...args: string[]) => run("git", args, 30 * seconds, repo);

  /** The CLI at a terminal, answering its hidden prompts. */
  const open = new Set<ReturnType<typeof spawn>>();
  function terminal(args: string[], answers: [string, string][]) {
    const child = spawn(node, [...script, ...args], { cwd: home, env, cols: 4000 });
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
      type: (line: string) => child.write(line + "\r"),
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
  let logins: ReturnType<typeof installScriptedLogins> | undefined;
  /** Made up for this run: what the scripted Claude accepts. */
  const typed = randomBytes(12).toString("hex");
  let signedIn = false, enrolled = false, reserved = false, head = "";
  let wrote: string | undefined, answers = 0;
  /** By clicks: what the agent writes here, and nowhere else. */
  const written = randomUUID();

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

  function clicked(): Clicked {
    const [tree, ...others] = trees();
    const text = (file: string) => tree && existsSync(join(tree, file)) ? readFileSync(join(tree, file), "latin1") : null;
    const said = (...args: string[]) => run("git", args, 30 * seconds, tree).trim(), note = text(TYPED.note);
    return {
      repositoryUntouched: disk().repository.untouched, workspaces: others.length + (tree ? 1 : 0),
      committed: !!tree && said("log", "-1", "--format=%s") === "Walk" && said("show", `HEAD:${EDITED}`) === written,
      clean: !!tree && !said("status", "--porcelain", "-uno"),
      note: note && printOf(note), saved: wrote ? printOf(wrote) : null, setup: !!text("setup-ran.txt"), run: !!text("run-ran.txt"),
    };
  }

  function published(): Published {
    const own = (tree: string, ...args: string[]) => run("git", args, 30 * seconds, tree).trim();
    return {
      repositoryUntouched: git("rev-parse", "HEAD").trim() === head && !git("status", "--porcelain").trim(),
      commits: trees().map(tree => Number(own(tree, "rev-list", "--count", `${head}..HEAD`))),
      people: [...new Set(trees().flatMap(tree => own(tree, "log", "--format=%an <%ae>%n%cn <%ce>", `${head}..HEAD`).split("\n")).filter(Boolean))], clean: trees().every(tree => !own(tree, "status", "--porcelain")),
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
    const next = host = terminal(["host", "start", "--relay", origin, ...atProfile, ...(first ? ["--preview", preview!] : []), ...(options.agents || options.cursor ? [] : ["--terminal"])],
      first ? [hostPrompt, loginPrompt] : [hostPrompt]);
    let ended = false;
    void next.exit.then(() => { ended = true; });
    while (!next.text().includes("is online through Relay")) {
      if (next.text().includes("Reserved a Relay room")) reserved = true;
      if (ended) throw new Failed(next.said() ?? "The host stopped.");
      await pause(100, signal);
    }
    reserved = true;
    if (!options.agents && !options.cursor && next.text().includes("terminals are unavailable")) throw new Unable("This machine cannot isolate a workspace terminal.");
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
    if (options.agents) {
      step("install two scripted agents");
      logins = installScriptedLogins({ home, scripts: temp, typed, slow: 2 * seconds });
    } else {
      step("install managed OpenCode and its loopback model");
      cli(["agents", "install", "opencode"], 5 * minutes);
      const shellCommand = (command: string) => windows ? `cmd.exe /d /c "${command}"` : command;
      const writes = (text: string) => ({ command: windows ? shellCommand(`<nul set /p=${text}>${EDITED}`) : `printf %s ${text} > ${EDITED}`, lines: 0 });
      /** What the agent hears goes to the person's side, which waits for it. */
      const asks = (title: string) => ({ command: "", lines: 0, tool: { name: "zeros_open_pull_request", arguments: { title, body: PULL.body } },
        onTool: (content: unknown) => { answers++; files.write(`answer-${answers}.json`, { text: JSON.stringify(content) } satisfies Answered); } });
      model = await scriptedOpenCodeModel({ folder: home, profile, executable: managedOpenCode(home)!.executable }, project ? message =>
        message.includes(PULL.again) ? asks(PULL.second) : message.includes(PULL.empty) ? asks(PULL.nothing) : message.includes(PULL.ask) ? asks(PULL.title)
          : message.includes("Commit all changes.") ? { command: shellCommand("git add -A && git commit -q -m Walk"), lines: 0 }
          : message.includes(promptFor("allow")) ? writes(written) : message.includes(promptFor("revoke")) ? writes(randomUUID()) : { command: "", lines: 1 } : options.clicks || options.cursor ? message =>
        message.includes(promptFor("allow")) ? writes(written)
          : message.includes("Commit all changes.") ? { command: shellCommand("git add -A && git commit -q -m Walk"), lines: 0 } : { command: "", lines: 1 } : undefined);
    }
    // After OpenCode, whose own download isn't to wait.
    if (options.cursor) Object.assign(env, { NODE_OPTIONS: `--import=${fileURLToPath(new URL("fixtures/preview-fetch.mjs", import.meta.url))}`, ZEROS_JOURNEY_HOLD: goOn, ZEROS_JOURNEY_PACE: String(8 * seconds) });
    step("make a repository and a host profile");
    if (project) {
      run("git", ["clone", "-q", "--no-hardlinks", resolve(options.repository!), repo], 2 * minutes);
      // A copy of a clone knows only its own branches, not those of GitHub.
      git("fetch", "-q", resolve(options.repository!), "+refs/remotes/origin/*:refs/remotes/origin/*");
      git("remote", "set-url", "origin", `https://github.com/${project}.git`);
      if (!git("ls-files", EDITED).trim()) throw new Failed(`The clone has no ${EDITED}.`);
    } else {
      mkdirSync(repo);
      git("init", "-b", "main");
    }
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "core.autocrlf", "false");
    if (!project) writeFileSync(join(repo, EDITED), "original");
    if (options.clicks) {
      writeFileSync(join(repo, "work.mjs"), `import { writeFileSync } from "node:fs";
const [, , name] = process.argv;
writeFileSync(name + "-ran.txt", "ran");
console.log(name + " output");
setInterval(() => {}, 1000);
`);
      git("add", "work.mjs");
    }
    if (!project) {
      git("add", EDITED);
      git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");
    }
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
    // The computer's own settings, which its owner edits as a file.
    if (options.clicks) writeFileSync(join(profile, "state", "settings.toml"), `[scripts]\nsetup='${node} work.mjs setup'\nrun='${node} work.mjs run'\n`, { flag: "wx", mode: 0o600 });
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

    if (personal) {
      const { organization } = options;
      step(`enroll the computer for ${organization ? "their organization" : "the person who signed in"}`);
      const command = async (args: string[], answers: [string, string][]) => {
        const asked = terminal(args, answers);
        if (await before(waiting, asked.exit) !== 0) throw new Failed(`A command failed while: ${report.step}.`);
        return asked.text();
      };
      await command(["host", "enroll", ...(organization ? ["--organization", organization] : ["--personal"]), "--name", name!, "--preview", preview!, ...atProfile], [hostPrompt, loginPrompt]);
      enrolled = true;
      cli(["host", "repositories", "approve", REPOSITORY, repo, ...atProfile]);
      cli(["host", "repositories", "github", REPOSITORY, project ?? "acme/web", ...atProfile]);
      if (organization) {
        step("add the project and its administrator");
        const at = ["--preview", preview!, ...atProfile];
        const made = await command(["host", "projects", "create", `Pull requests ${randomBytes(3).toString("hex")}`, ...at], [loginPrompt]);
        const projectId = /Created project ([0-9a-f-]{36})/.exec(made)?.[1], account = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/.exec(await command(["whoami", "--preview", preview!], [loginPrompt]))?.[0];
        if (!projectId || !account) throw new Failed("No project was made.");
        cli(["host", "repositories", "place", REPOSITORY, "--project", projectId, ...atProfile]);
        // An agent runs there only for someone trusted.
        await command(["host", "people", "trust", "on", ...at], [loginPrompt]);
        await command(["host", "people", "set", account, "--project", `${projectId}=${[...GRANT, "commit-local", "push-publish"].join(",")}`, "--trusted", ...at], [loginPrompt]);
      }
    }

    if (project) {
      step("wait for go.json");
      await files.take("go.json", waiting, say);
    }
    step("wait for Relay");
    const poll = () => origin.startsWith("https:") ? 5 * seconds : 1000;
    /** Whether the Worker serves now. An unsigned reservation has no effect: only the serving Worker calls it unauthenticated. */
    async function serves() {
      const reply = await fetch(origin + "/issuer/reserve", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" }, redirect: "error",
        signal: AbortSignal.any([waiting, AbortSignal.timeout(5 * seconds)]) }).catch(() => undefined);
      await reply?.body?.cancel().catch(() => {});
      waiting.throwIfAborted();
      return reply?.status === 401;
    }
    // By clicks the first pairing decides everything after it: a Worker just deployed answers in one place before another.
    const everywhere = personal && origin.startsWith("https:");
    async function relayOpens() {
      for (let answers = 0; answers < (everywhere ? 3 : 2); ) {
        const all = await Promise.all(Array.from({ length: everywhere && answers ? 6 : 1 }, serves));
        answers = all.every(Boolean) ? answers + 1 : 0;
        if (answers === 1) opened = Date.now();
        // A disabled Worker counts every question against its account's day.
        await pause(answers ? (everywhere ? 1500 : 300) : poll(), waiting);
      }
      return opened + window;
    }
    const closes = await relayOpens();
    if (personal) return clicksJourney(closes, relayOpens, async () => {
      for (let silent = 0; silent < 3; await pause(poll(), waiting)) silent = await serves() ? 0 : silent + 1;
    });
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

  async function clicksJourney(first: number, relayOpens: () => Promise<number>, relayCloses: () => Promise<void>) {
    let signal = until(first - CLOSING, "The window closed first.");
    step("start the host through Relay");
    let serving = await serve(true, signal);
    const invite = () => terminal(["host", "invite", ...atProfile], [["Which repositories?", REPOSITORY], ["What may this device do?", [...GRANT, "commit-local", "push-publish"].join(", ")],
      ["Type yes to allow a full terminal", "yes"]]);
    let asked = invite();
    const says = async (wanted: string | RegExp) => {
      let code: number | undefined;
      void asked.exit.then(value => { code = value; });
      for (;; await pause(200, signal)) {
        const line = asked.text().split(/\r?\n/).find(text => typeof wanted === "string" ? text.includes(wanted) : wanted.test(text));
        if (line) return line.trim();
        if (code !== undefined) throw new Failed(asked.said() ?? "The invitation ended.");
      }
    };
    /** Just started, a computer has not heard from Zeros yet and says so. A person runs it again. */
    const invited = async () => {
      for (let tries = 0; ; tries++) {
        try { return await says(/^\{.*\}\s*$/); } catch (error) {
          if (tries === 9 || !asked.said()?.includes("needs to reach Zeros")) throw error;
          say(`invitation tried again (${tries + 1}): Zeros was not reached yet`);
          await pause(2_000, signal);
          asked = invite();
        }
      }
    };
    files.write(`invitation-${name}.json`, { text: await invited(), platform: process.platform, until: first } satisfies Pasted);
    say(`invitation-${name}.json is ready`);
    step("wait for the code");
    const { code } = await files.take<Confirmed>(`code-${name}.json`, signal, say);
    step("approve the device");
    await says("Type the code");
    asked.type(code);
    // An organization's computer asks nothing more: its list of people decides.
    await says(options.agents || options.cursor || options.organization ? "Device approved" : "Allowed a full terminal.");
    if (options.agents) return emptyComputer(signal);
    if (options.cursor) return cursorComputer(signal);
    if (project) {
      step("serve the device");
      await files.take("done.json", signal, say);
      return;
    }
    if (options.windows === "2") {
      step("wait for the first window to close");
      await relayCloses();
      step("wait for the second window");
      signal = until(await relayOpens() + window - CLOSING, "The second window closed first.");
      step("start the host again");
      await stop();
      serving = await serve(false, signal);
    }
    step("serve the device");
    let ended = false, away = false;
    const watch = () => { ended = false; void serving.exit.then(() => { ended = true; }); };
    for (watch(); ; await pause(250, signal)) {
      if (ended) throw new Failed(serving.said() ?? "The host stopped.");
      const tree = trees()[0];
      if (!tree) continue;
      const text = readFileSync(join(tree, EDITED), "utf8");
      if (text && text !== "original" && text !== written) wrote = text;
      if (!away && existsSync(join(tree, TYPED.away))) {
        away = true;
        step("go offline");
        await stop();
        await pause(AWAY, signal);
        step("come back");
        serving = await serve(false, signal);
        watch();
      }
      if (existsSync(join(tree, TYPED.finish))) break;
    }
    step("let the person disconnect or forget it");
    await pause(LAST, signal);
  }

  async function cursorComputer(signal: AbortSignal) {
    step("wait for Cursor's first installation to be cancelled");
    const over = new AbortController(), either = AbortSignal.any([signal, over.signal]);
    void files.take("done.json", either, say).then(() => over.abort(new Failed("The app stopped before that.")), () => {});
    await files.take(CANCELLED, either, say);
    over.abort();
    const versions = join(home, ".zeros-host", "agent-runtimes", "cursor"), left = () => existsSync(versions) ? readdirSync(versions, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length : 0;
    // The app hears of the cancelling before the computer has thrown its files away.
    for (let tries = 0; left(); tries++) {
      if (tries === 40) throw new Failed("The cancelled installation left files behind.");
      await pause(250, signal);
    }
    writeFileSync(goOn, "");
    files.write(CLEAN, {});
    step("wait for the clicks");
    await files.take("done.json", signal, say);
    step("compare what the clicks left");
    const [tree, ...others] = trees(), said = (...args: string[]) => run("git", args, 30 * seconds, tree).trim();
    if (!left()) throw new Failed("Cursor is not there.");
    if (existsSync(join(home, ".cursor", "sdk", "auth.json"))) throw new Failed("Cursor is signed in.");
    if (!tree || others.length || said("log", "-1", "--format=%s") !== "Walk" || said("status", "--porcelain") || !disk().repository.untouched) throw new Failed("The workspace is not as the clicks left it.");
  }

  async function emptyComputer(signal: AbortSignal) {
    step("take its only repository away");
    cli(["host", "repositories", "retire", REPOSITORY, ...atProfile]);
    files.write(`agents-${name}.json`, { typed } satisfies AgentsReady);
    say(`agents-${name}.json is ready`);
    step("wait for the clicks");
    const { events } = await files.take<AgentsDone>(`agents-done-${name}.json`, signal, say);
    step("compare what its agents saw");
    if (!logins!.claudeSignedIn() || logins!.forbidden().length || trees().length) throw new Failed("The computer is not as the clicks left it.");
    for (let tries = 0; logins!.codexEvents().join() !== events.join(); tries++) {
      if (tries === 40) throw new Failed(`Its Codex saw ${logins!.codexEvents().length} events instead of ${events.length}, or in another order.`);
      await pause(250, signal);
    }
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
  if (head && !options.agents && !options.cursor) await attempt("read what is on disk", () => { 
    if (project) report.published = published(); else if (options.clicks) report.clicked = clicked(); else report.disk = disk();
  });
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
  if (enrolled) report.released = await attempt("release the computer", () => finish(["host", "release", "--preview", preview, ...atProfile], [loginPrompt]));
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
  const did = report.clicked;
  if (did && !(did.repositoryUntouched && did.workspaces === 1 && did.committed && did.clean && did.note && did.saved && did.setup && did.run))
    throw new Failed("What is on disk is not what the clicks left.");
  if (project && !(report.published?.repositoryUntouched && report.published.clean && report.published.commits.sort().join() === "0,2"))
    throw new Failed("What is on disk is not what the pull requests left.");
  if (options.agents || options.cursor || project) return finished();
  const [workspace, ...others] = report.disk?.workspaces ?? [];
  if (!did && (!report.disk?.repository.untouched || !workspace || others.length || workspace.edited !== "approved" || workspace.files["denied.txt"] ||
      report.modelRequests !== 2)) throw new Failed("What is on disk is not what the journey left.");
  finished();
}

function finished() {
  report.step = "done";
  report.ok = report.room === "removed" && report.signedOut && report.cleaned && report.released !== false;
}

main().catch((error: unknown) => {
  report.reason = reasonOf(error);
}).finally(() => {
  process.stdout.write(JSON.stringify(report) + "\n", () => process.exit(report.ok ? 0 : 1));
});
