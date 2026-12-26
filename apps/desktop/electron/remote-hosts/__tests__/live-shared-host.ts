// The shared computer of the live two-person run: a standalone release of
// this checkout, enrolled for an organization by its owner (a), with an
// ordinary member (b) and an outsider (c) as signed-in devices beside it.
// The owner's own window is live-shared-desktop.ts, on another machine.
//
//   node --import tsx apps/desktop/electron/remote-hosts/__tests__/live-shared-host.ts
//     --relay <origin> --preview <slot>/<lease> --organization <id> --handover <private folder>
//     [--wait-minutes 60] [--window-seconds 540]
//
// Everything is done by the commands and answers a person at this computer
// has: only its own accounts, repository and model are the test's. It reads
// host.db to check results and never writes it. Progress goes to stderr, one
// JSON result to stdout. Neither holds an invitation, a code, a phrase, a
// sign-in address or an email.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import Database from "better-sqlite3";
import { spawn } from "node-pty";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import { managedOpenCode } from "../../../src/engine/host/__tests__/managed-opencode";
import { HostDirectoryStore } from "../../../src/engine/host/directory-store";
import { hostProfileLayout, hostStateDbFile } from "../../../src/engine/host/profile";
import { stagingTarget } from "../../../../relay/src/staging-proof";
import { hostEnvironment } from "./fixtures/host-environment";
import { before, handover, pause as pauseFor, type Confirmed } from "./relay-journey-handover";
import { answered, clock, Failed, hostIn, pair, refusal } from "./live-shared-desktop";
import { CUES, EVERYTHING, HOST_STEPS, type OwnerInvited } from "./live-shared-handover";
import { peer } from "./live-shared-peer";
import { EDITED, offlineOpenCode, promptFor, scriptedOpenCodeModel } from "./scripted-opencode-model";

const checkout = fileURLToPath(new URL("../../../../../", import.meta.url));
const seconds = 1000, minutes = 60 * seconds, CLOSING = 30 * seconds;
const { values: options } = parseArgs({ options: {
  relay: { type: "string" }, preview: { type: "string" }, organization: { type: "string" }, handover: { type: "string" },
  "wait-minutes": { type: "string", default: "60" }, "window-seconds": { type: "string", default: "540" },
} });

const report = {
  ok: false, step: "arguments" as string, reason: undefined as string | undefined, seconds: {} as Record<string, number>,
  checks: {} as Record<string, boolean>, planted: [] as string[], removedWords: "", modelRequests: 0,
  room: "none" as "none" | "removed" | "left to expire", released: false, signedOut: 0, cleaned: false,
};
const started = Date.now();
let opened = 0;
const since = (at: number) => Math.round((Date.now() - at) / 100) / 10;
const say = (line: string) => console.error(`[live-shared] ${line}`);
function step(name: (typeof HOST_STEPS)[number]) {
  report.step = name;
  if (opened) report.seconds[name] = since(opened);
  say(`${name}${opened ? ` (${report.seconds[name]}s into the window)` : ""}`);
}
function check(name: string, ok: unknown, otherwise = `Not as expected: ${name}`) {
  report.checks[name] = !!ok;
  if (!ok) throw new Failed(otherwise);
}
/** Only this script's own words: another error's could name an address, a path or a record. */
const reasonOf = (error: unknown) => error instanceof Failed ? error.message : `Unexpected ${(error as Error | null)?.name ?? "failure"} while: ${report.step}.`;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

async function main() {
  const { relay, preview, organization } = options;
  const wait = Number(options["wait-minutes"]) * minutes, window = Number(options["window-seconds"]) * seconds;
  if (!relay || !preview || !/^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/.test(preview) || !organization || !UUID.test(organization) ||
      !options.handover || !(wait > 0) || !(window > 2 * CLOSING) || process.platform === "win32") throw new Failed("Check the arguments.");
  const origin = stagingTarget(relay), files = handover(resolve(options.handover));
  const interrupted = new AbortController(), interrupt = () => interrupted.abort(new Failed("Interrupted."));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, interrupt);
  const by = (at: number, why: string) => {
    const late = new AbortController();
    setTimeout(() => late.abort(new Failed(why)), Math.max(0, at - Date.now())).unref();
    return AbortSignal.any([interrupted.signal, late.signal]);
  };
  const waiting = by(started + wait, "The wait ended first.");

  const planted = "planted-" + randomBytes(6).toString("hex"), repositoryId = `${planted}-repo`;
  const home = mkdtempSync(join(realpathSync.native(homedir()), ".zl-"));
  const profile = join(home, "p"), repo = join(home, repositoryId), release = join(home, "release"), temp = join(home, "t");
  report.planted = [planted];
  mkdirSync(temp, { mode: 0o700 });
  const environment = (at: string): Record<string, string> => ({
    ...hostEnvironment(),
    ...offlineOpenCode, HOME: at, TMPDIR: temp, TMP: temp, TEMP: temp,
    // The rehearsal answers for the preview and its sign-in on loopback.
    ...(process.env.ZEROS_JOURNEY_PRELOAD && { NODE_OPTIONS: `--import=${process.env.ZEROS_JOURNEY_PRELOAD}`, ZEROS_JOURNEY_PREVIEW: process.env.ZEROS_JOURNEY_PREVIEW! }),
  });
  const run = (file: string, args: string[], timeout: number, cwd = home) => {
    try { return execFileSync(file, args, { cwd, env: environment(home), timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
    catch { throw new Failed(`A command failed while: ${report.step}.`); }
  };
  const install = join(home, ".local-zeros-dev", "install"), node = join(install, "node");
  const script = ["--no-global-search-paths", join(install, "zeros.cjs")];
  const cli = (args: string[], timeout = 60 * seconds) => run(node, [...script, ...args], timeout);
  const git = (...args: string[]) => run("git", args, 30 * seconds, repo);

  /** The CLI at a terminal, answering its hidden prompts. */
  const open = new Set<ReturnType<typeof spawn>>();
  function terminal(args: string[], answers: [string, string][], at = home) {
    const child = spawn(node, [...script, ...args], { cwd: home, env: environment(at), cols: 400 });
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
      exit, kill: () => { if (open.has(child)) child.kill(); }, type: (line: string) => child.write(line + "\r"),
      text: () => stripVTControlCharacters(log),
      /** Its own last words, without anything that could name an address, a code or a record. */
      said() {
        return this.text().split(/\r?\n/).map(line => line.trim())
          .filter(line => line && !/phrase|:\/\/|[{}@]|\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/i.test(line)).at(-1)?.slice(0, 200);
      },
    };
  }
  const phrase = randomBytes(24).toString("hex"), login = randomBytes(24).toString("hex");
  const hostPrompt: [string, string] = ["Host unlock phrase", phrase], loginPrompt: [string, string] = ["CLI unlock phrase", login];
  const atProfile = ["--profile", profile], atPreview = ["--preview", preview];
  /** One command a person types here, to its end. */
  async function command(args: string[], answers: [string, string][], limit = 60 * seconds, at = home): Promise<string> {
    const ran = terminal(args, answers, at), slow = setTimeout(() => ran.kill(), limit);
    try { if (await ran.exit !== 0) throw new Failed(`zeros ${args.slice(0, 3).join(" ")} did not finish: ${ran.said() ?? "it said nothing"}`); }
    finally { clearTimeout(slow); }
    return ran.text();
  }

  const people = { a: { home, account: "" }, b: { home: join(home, "b"), account: "" }, c: { home: join(home, "c"), account: "" } };
  type Who = keyof typeof people;
  const signedIn = new Set<Who>(), devices: ReturnType<typeof peer>[] = [];
  let model: Awaited<ReturnType<typeof scriptedOpenCodeModel>> | undefined, host: ReturnType<typeof terminal> | undefined;
  let reserved = false, enrolled = false;

  async function signIn(who: Who) {
    step(`sign in ${who}`);
    const request = `sign-in-${who}.json`, at = people[who].home;
    for (;;) {
      waiting.throwIfAborted();
      const asked = terminal(["login", ...atPreview], [["Choose a CLI unlock phrase", login], ["Confirm the phrase", login]], at);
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
          await pauseFor(200, waiting);
        }
      } finally { asked.kill(); files.discard(request); }
      if (code === 0) break;
      if (!handed) throw new Failed("The sign-in could not start.");
    }
    signedIn.add(who);
    const account = UUID.exec(await command(["whoami", ...atPreview], [loginPrompt], 60 * seconds, at))?.[0];
    if (!account) throw new Failed("The sign-in names no account.");
    people[who].account = account;
  }

  /** Read only, to compare what the host holds with what each person was told. */
  const stored = <T>(read: (db: Database.Database) => T): T => {
    const db = new Database(hostStateDbFile(hostProfileLayout(profile)), { readonly: true, fileMustExist: true });
    try { return read(db); } finally { db.close(); }
  };
  const member = (who: Who) => stored(db => new HostDirectoryStore(db).read()?.directory?.members.find(row => row.accountId === people[who].account));
  // Only a computer that keeps closed spaces takes somebody with a terminal who isn't trusted.
  let spaces = false;
  const personSet = (who: Who, projectId: string, trusted: boolean) => command(["host", "people", "set", people[who].account,
    "--project", `${projectId}=${EVERYTHING.filter(name => trusted || spaces || name !== "terminal").join(",")}`, ...(trusted ? ["--trusted"] : []), ...atPreview, ...atProfile], [loginPrompt]);

  /** Starts the host again when it could not come online: a Worker just deployed does not answer everywhere at once. */
  async function serve(signal: AbortSignal) {
    for (let attempt = 1; ; attempt++) try {
      const next = host = terminal(["host", "start", "--relay", origin, ...atProfile, ...atPreview, "--terminal",
        "--repository", `${repositoryId}=${repo}`, "--grant", EVERYTHING.join(",")], [hostPrompt, loginPrompt]);
      let ended = false;
      void next.exit.then(() => { ended = true; });
      while (!next.text().includes("is online through Relay")) {
        if (next.text().includes("Reserved a Relay room")) reserved = true;
        if (ended) throw new Failed(next.said() ?? "The host stopped.");
        await pauseFor(100, signal);
      }
      reserved = true;
      return next;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt === 4) throw error;
      say(`not online yet: ${reasonOf(error)}`);
      await stop();
      await pauseFor(1000, signal);
    }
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

  async function journey() {
    step("build the standalone release");
    const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    try {
      execFileSync(process.execPath, ["scripts/build-internal-release.mjs", "1", release, "--standalone"],
        { cwd: checkout, input: key, timeout: 5 * minutes, stdio: ["pipe", "ignore", "ignore"] });
    } catch { throw new Failed("Build with the official Node 24 distribution and this checkout's installed dependencies."); }
    step("install it for this home");
    run("/bin/sh", [join(checkout, "scripts", "internal-release", "bootstrap.sh"), release, join(release, "issuer.pub")], 5 * minutes);
    step("install managed OpenCode and its loopback model");
    cli(["agents", "install", "opencode"], 5 * minutes);
    model = await scriptedOpenCodeModel({ folder: home, profile, executable: managedOpenCode(home)!.executable });
    step("make a repository and a host profile");
    mkdirSync(repo);
    git("init", "-b", "main");
    // A machine's own name must never be the one a person's commit carries.
    git("config", "user.name", "This Computer");
    git("config", "user.email", "computer@example.invalid");
    writeFileSync(join(repo, EDITED), "original");
    git("add", EDITED);
    git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed");
    const init = terminal(["host", "init", ...atProfile], [["New host unlock", phrase], ["Confirm host unlock", phrase], ["Store the unlock key", "n"]]);
    if (await before(waiting, init.exit) !== 0) throw new Failed("The host profile could not be made.");
    const bubblewrap = process.env.ZEROS_TEST_BWRAP;
    if (bubblewrap) {
      const executable = join(home, "bwrap");
      copyFileSync(bubblewrap, executable);
      chmodSync(executable, 0o755);
      cli(["host", "bubblewrap", "set", ...atProfile, "--executable", executable, "--sha256", createHash("sha256").update(readFileSync(executable)).digest("hex")]);
    }
    for (const who of ["b", "c"] as const) mkdirSync(people[who].home, { mode: 0o700 });
    for (const who of ["a", "b", "c"] as const) await signIn(who);

    step("enroll the computer");
    await command(["host", "enroll", "--organization", organization!, "--name", "Shared computer", ...atPreview, ...atProfile], [hostPrompt, loginPrompt]);
    enrolled = true;
    step("make a project and place the repository");
    const projectId = /Created project ([0-9a-f-]{36})/.exec(await command(["host", "projects", "create", `Live run ${randomBytes(3).toString("hex")}`, ...atPreview, ...atProfile], [loginPrompt]))?.[1];
    if (!projectId) throw new Failed("No project was made.");
    cli(["host", "repositories", "approve", repositoryId, repo, `example/${planted}`, ...atProfile]);
    cli(["host", "repositories", "place", repositoryId, "--project", projectId, ...atProfile]);
    step("add the owner and the member");
    await command(["host", "people", "trust", "on", ...atPreview, ...atProfile], [loginPrompt]);
    await personSet("a", projectId, true);
    spaces = await terminal(["host", "spaces", "status", ...atProfile], []).exit === 0;
    say(`this computer keeps ${spaces ? "" : "no "}closed spaces`);
    await personSet("b", projectId, false);

    step("wait for Relay");
    const live = origin.startsWith("https:"), asked = live ? 6 : 1;
    // A Worker just deployed answers in one place before another, and a host refused halfway keeps a room it can't use.
    for (let rounds = 0; rounds < (live ? 3 : 2); ) {
      // An unsigned reservation has no effect. Only the serving Worker calls it unauthenticated.
      const statuses = await Promise.all(Array.from({ length: rounds ? asked : 1 }, async () => {
        const reply = await fetch(origin + "/issuer/reserve", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" }, redirect: "error",
          signal: AbortSignal.any([waiting, AbortSignal.timeout(5 * seconds)]) }).catch(() => undefined);
        await reply?.body?.cancel().catch(() => {});
        return reply?.status;
      }));
      waiting.throwIfAborted();
      rounds = statuses.every(status => status === 401) ? rounds + 1 : 0;
      if (rounds === 1) opened = Date.now();
      // A disabled Worker counts every question against its account's day.
      await pauseFor(live ? (rounds ? 1500 : 5 * seconds) : (rounds ? 300 : 1000), waiting);
    }
    const closes = opened + window, signal = by(closes - CLOSING, "The window closed first.");
    await before(signal, shared(projectId, closes, signal));
  }

  async function shared(projectId: string, closes: number, signal: AbortSignal) {
    const { until } = clock(signal);
    step("start the host through Relay");
    const serving = await serve(signal);
    let used = 0;
    /** The next invitation the host printed for one device. */
    const invitation = () => until(() => {
      const lines = serving.text().slice(used).split(/\r?\n/), found = lines.find(line => line.trim().startsWith("{") && line.trim().endsWith("}"));
      if (!found) return null;
      used = serving.text().indexOf(found, used) + found.length;
      return JSON.parse(found) as OwnerInvited["invitation"];
    }, 30 * seconds, "The host printed no invitation.");
    /** The code typed at this computer, as the person at it would. */
    const type = async (name: string | null, code: string) => {
      const from = used;
      await until(() => serving.text().slice(from).includes(name === null ? "Pairing request from " : `Pairing request from "${name}"`) && serving.text().slice(from).includes("Type the 6-character code"), 60 * seconds, `The host never asked about ${name ?? "the app"}.`);
      serving.type(code);
      await until(() => /Approved device |Pairing refused/.test(serving.text().slice(from)), 20 * seconds, "The host did not answer the code.");
      if (!serving.text().slice(from).includes("Approved device ")) throw new Failed(`The host refused ${name ?? "the app"}.`);
      await sleep(300);
      if (serving.text().slice(from).includes("Allow a full terminal?")) serving.type("");
    };
    const joined = async (who: "b" | "c", name: string) => {
      const device = peer({ home: people[who].home, lease: preview!, login, account: people[who].account, relay: origin });
      devices.push(device);
      const asked = await invitation();
      let typed: Promise<void> | undefined;
      await pair(device, { invitation: asked, name, signal, approvedWithin: 60 * seconds, confirmed(code) { typed = type(name, code); typed.catch(() => {}); } });
      await typed;
      return { device, host: hostIn(device, asked.hostId, signal) };
    };

    step("pair the member");
    const guest = await joined("b", "Member");
    await guest.host.connected();
    check("the member's device lists itself", member("b")?.devices.length === 1);

    step("refuse the outsider");
    const outsider = await joined("c", "Outsider");
    const refusedAs = await outsider.host.refusedAs();
    check("the outsider is refused, though paired", refusedAs === "device-not-listed", `The outsider was told: ${refusedAs}`);
    check("the outsider can't read a list", !(await outsider.host.read("workspace.list")).ok);
    const machines = await outsider.device.request("GET", "/v1/remote-hosts/machines");
    check("Zeros shows the outsider no computer", machines.status === 200 && (machines.data as { machines: unknown[] }).machines.length === 0);
    check("the outsider is not among its people", !member("c"));

    step("invite the owner");
    const { host: mine } = guest;
    const { workspaceId: own } = answered<{ workspaceId: string }>(await mine.operate("workspace.create", null, {}, repositoryId), "No workspace");
    files.write("invitation-a.json", { invitation: await invitation(), planted, repositoryId, until: closes, member: { accountId: people.b.account, workspaceId: own } } satisfies OwnerInvited);
    say("invitation-a.json is ready");
    // The member works on while the invitation travels.
    answered(await mine.operate("checkout.create", own, { path: "private.txt", text: `${planted} member` }), "private.txt was not written");
    const limited = [refusal(await mine.operate("chats.upsert", own, { chat: { chatId: randomUUID(), title: `${planted} member's chat`, agentId: "opencode" } })),
      refusal(await mine.operate("PTY_CREATE", own, { cols: 80, rows: 24 }))];
    const agentRefusal = spaces ? "isolation-unavailable" : "capability-not-granted";
    check("a limited member is refused an agent", limited[0] === agentRefusal, `The agent answered ${limited[0]}`);
    check(spaces ? "a limited member has a terminal where the computer keeps closed spaces" : "a limited member is refused a terminal",
      limited[1] === (spaces ? "allowed" : "capability-not-granted"), `The terminal answered ${limited[1]}`);

    step("wait for the code");
    const { code } = await files.take<Confirmed>("code-a.json", signal, say);
    step("approve the owner");
    await type(null, code);

    step("keep workspaces apart");
    const theirs = await until(() => stored(db => db.prepare("SELECT workspace_id FROM remote_workspace_access WHERE owner_account = ?").pluck().get(people.a.account) as string | undefined),
      90 * seconds, "The owner made no workspace.");
    check("the owner's device lists itself", member("a")?.devices.length === 1);
    check("the member sees only their own workspace", (await mine.listed()).join() === own);
    const guessed = await mine.read("workspace.get", theirs), missing = await mine.read("workspace.get", randomUUID());
    check("a guessed workspace is like one that doesn't exist", !guessed.ok && JSON.stringify(guessed) === JSON.stringify(missing));
    const tree = await until(() => git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice(9))
      .find(path => existsSync(join(path, "private.txt")) && readFileSync(join(path, "private.txt"), "utf8").endsWith(" private")), 30 * seconds, "The owner's checkout is not there.");
    const cued = (name: string, ms: number) => until(() => existsSync(join(tree, name)), ms, `The owner never wrote ${name}.`);

    step("share");
    await cued(CUES.sharing, 60 * seconds);
    const from = Date.now();
    await until(async () => (await mine.listed()).includes(theirs), 30 * seconds, "The member never saw the shared workspace.");
    report.seconds["member saw the shared workspace after"] = since(from);
    check("the member sees the shared workspace within seconds", Date.now() - from < 10 * seconds);

    step("see the owner's turn");
    const inShared = () => mine.events().filter(event => "chatId" in event && "workspaceId" in event && event.workspaceId === theirs);
    const asking = await until(() => inShared().find(event => event.kind === "message" && event.state === "running" && event.sender.accountId === people.a.account), 90 * seconds, "The owner's turn never began.");
    const chatId = "chatId" in asking ? asking.chatId : "";
    const early = refusal(await mine.operate("AGENT_PROMPT", theirs, { chatId, prompt: promptFor("deny") }));
    check("a limited member can't write to the agent in a shared chat", early === agentRefusal, `The shared chat answered ${early}`);
    step("trust the member");
    await personSet("b", projectId, true);
    await until(() => member("b")?.trusted, 30 * seconds, "The host never heard of the trust.");
    await until(async () => (await mine.access(theirs)).may.agents, 15 * seconds, "The member may still run no agent.");
    step("queue behind the owner's turn");
    // It asks before it does anything, so the owner's turn is still running.
    await until(() => (model?.seen.context.length ?? 0) > 0, 60 * seconds, "The owner's agent never asked its model.");
    const sent = await mine.operate("AGENT_PROMPT", theirs, { chatId, prompt: promptFor("allow") });
    check("the member's message waits behind the owner's turn", answered<{ state: string }>(sent, "The member's message was refused").state === "queued");
    const turn = await until(() => inShared().find(event => event.kind === "message" && event.state === "running" && event.sender.accountId === people.b.account), 3 * minutes, "The member's message never ran.");
    const turnId = turn.kind === "message" ? turn.turnId : null;
    const ask = await until(() => inShared().find(event => event.kind === "permission" && event.turnId === turnId), 60 * seconds, "The member's agent did not ask.");
    if (ask.kind !== "permission") throw new Failed("No question.");
    answered(await guest.device.invoke("remote_hosts_answer", { hostId: mine.hostId, answer: { destination: { hostId: mine.hostId, workspaceId: theirs },
      requestId: ask.requestId, resolverEpoch: ask.resolverEpoch, turnId, kind: "permission" }, response: { decision: "allow" } }), "The answer was refused");
    await until(() => inShared().find(event => event.kind === "done" && event.turnId === turnId), 60 * seconds, "The member's turn did not end.");
    check("the member's agent did what they allowed", readFileSync(join(tree, EDITED), "utf8") === model!.resultOf(model!.seen.context.length));

    step("commit as each person");
    const log = () => run("git", ["log", "--format=%an%x00%ae%x00%cn%x00%ce"], 30 * seconds, tree).trim().split("\n").map(line => line.split("\0"));
    await until(() => log().length === 2, 60 * seconds, "The owner never committed.");
    await mine.commit(theirs, "member.txt", `${planted} member\n`, `${planted} member's change`);
    const [second, first] = log();
    for (const [name, who, commit] of [["owner", "a", first], ["member", "b", second]] as const) {
      const person = member(who)?.git;
      check(`the ${name}'s commit carries their GitHub name and noreply address`, person && /^\d+\+[^@]+@users\.noreply\.github\.com$/.test(person.email) &&
        commit?.join() === [person.name, person.email, person.name, person.email].join(), person ? undefined : `Zeros names no GitHub account for the ${name}.`);
    }
    check("the two commits have different authors", first![1] !== second![1]);

    step("wait for the push");
    await cued(CUES.pushed, 5 * minutes);

    step("remove the member");
    answered(await mine.operate("AGENT_PROMPT", theirs, { chatId, prompt: promptFor("revoke") }), "The member's last message was refused");
    const ending = await until(() => inShared().find(event => event.kind === "permission" && event.turnId !== turnId && event.turnId !== asking.turnId), 60 * seconds, "The member's last turn did not ask.");
    await command(["host", "people", "remove", people.b.account, ...atPreview, ...atProfile], [loginPrompt]);
    const gone = Date.now();
    const told = await until(async () => { const reply = refusal(await mine.read("workspace.list")); return reply !== "allowed" && reply; }, 30 * seconds, "The member still sees workspaces.");
    report.seconds["member was cut off after"] = since(gone);
    check("the member is cut off within seconds", Date.now() - gone < 10 * seconds);
    check("the member's app says their account lost access", told === "not-a-member", `The member's app was told: ${told}`);
    report.removedWords = REMOTE_AUTHORITY_REFUSALS["not-a-member"];
    const shared = refusal(await mine.read("workspace.get", theirs));
    // The app forgets a computer's workspaces once told so, and then refuses by itself.
    check("the shared workspace is refused too", shared === "not-a-member" || shared === "unknown-workspace", `The shared workspace answered ${shared}`);
    check("nothing can be answered after that", !(await guest.device.invoke<{ ok: boolean }>("remote_hosts_answer", { hostId: mine.hostId, answer: { destination: { hostId: mine.hostId, workspaceId: theirs },
      requestId: ending.kind === "permission" ? ending.requestId : "", resolverEpoch: ending.kind === "permission" ? ending.resolverEpoch : 0, turnId: "turnId" in ending ? ending.turnId : "", kind: "permission" }, response: { decision: "allow" } })).ok);
    step("wait for the owner");
    await cued(CUES.finished, 90 * seconds);
    check("the removed member's agent wrote nothing", readFileSync(join(tree, EDITED), "utf8") !== model!.resultOf(model!.seen.context.length));
    check("the first checkout is untouched", !git("status", "--porcelain").trim() && readFileSync(join(repo, EDITED), "utf8") === "original");
  }

  let failure: unknown;
  try { await journey(); } catch (error) { failure = error; }
  // A second interruption ends it at once.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, interrupt);
  const reached = report.step;
  if (failure) say(`stopped at: ${reached}: ${reasonOf(failure)}`);
  const attempt = async (name: string, work: () => unknown) => {
    try { await work(); return true; } catch { say(`could not ${name}`); return false; }
  };
  report.modelRequests = model?.seen.context.length ?? 0;
  for (const device of devices) await attempt("close a device", () => device.close());
  await attempt("stop the host", stop);
  if (opened) report.seconds["host stopped"] = since(opened);
  if (reserved) report.room = await attempt("free the Relay room; it ends with the window", () =>
    command(["host", "remove-room", "--relay", origin, ...atProfile, ...atPreview], [hostPrompt, loginPrompt], 30 * seconds)) ? "removed" : "left to expire";
  if (opened) report.seconds["room freed"] = since(opened);
  if (enrolled) report.released = await attempt("release the computer", () => command(["host", "release", ...atPreview, ...atProfile], [loginPrompt]));
  for (const who of signedIn) if (await attempt(`sign ${who} out`, () => command(["logout", ...atPreview], [loginPrompt], 30 * seconds, people[who].home))) report.signedOut++;
  files.discard("invitation-a.json");
  report.cleaned = await attempt("remove this run's home", () => {
    for (const child of open) child.kill();
    model?.close();
    execFileSync("chmod", ["-R", "u+w", home], { stdio: "ignore" });
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  });
  report.step = reached;
  if (failure) throw failure;
  step("done");
  report.ok = report.room === "removed" && report.released && report.signedOut === 3 && report.cleaned;
}

main().catch((error: unknown) => { report.reason = reasonOf(error); }).finally(() => {
  process.stdout.write(JSON.stringify(report) + "\n", () => process.exit(report.ok ? 0 : 1));
});
