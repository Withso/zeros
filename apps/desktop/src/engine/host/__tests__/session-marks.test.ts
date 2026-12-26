import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readProcesses } from "../../agents/adapters/shared/processes";
import { fixedGitLogin, withoutOwnGitLogin } from "../../agents/git-login";
import { HOST_IDLE_SESSION_MS, HostAgentSessions, type HostSessionGateway, type HostSessionOpen } from "../agent-sessions";
import { hostProfileLayout } from "../profile";
import { SESSION_MARK, sessionShellFiles, SessionMarks, type MarkSystem } from "../session-marks";
import { cleanUpHostProcesses, provisioned, REPO_ROOT, spawnHostProcess } from "./host-process-fixtures";

const RUNTIME = { provider: "claude", source: "installed", executable: "/opt/agents/claude", sha256: "a".repeat(64), version: "2.1.341" } as const;
const here = process.platform !== "win32";
let root: string, ours: number[];
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-marks-"))); ours = []; });
afterEach(() => {
  vi.useRealTimers();
  for (const id of ours) try { process.kill(id, "SIGKILL"); } catch { /* It ended. */ }
  rmSync(root, { recursive: true, force: true });
});

const alive = async (...ids: number[]) => { const processes = await readProcesses(); return ids.map(id => processes.has(id)); };
async function numbers(file: string, count = 1): Promise<number[]> {
  const found = await vi.waitFor(() => {
    const ids = readFileSync(file, "utf8").trim().split("\n").map(Number);
    if (ids.length < count || !ids.every(Boolean)) throw new Error("not yet");
    return ids;
  }, 10_000);
  ours.push(...found);
  return found;
}
/** Runs a shell command the way an agent's tool does: in a group of its own, with the session's variables. */
async function run(variables: Record<string, string>, command: string, count = 1): Promise<number[]> {
  const file = join(root, randomUUID()), env = { ...process.env, ...variables };
  spawn(variables.SHELL ?? SHELL, ["-c", command.replaceAll("OUT", file)], { env, detached: true, stdio: "ignore" }).unref();
  return numbers(file, count);
}
/** One that reads its start files, by which a Mac's sessions are known. */
const SHELL = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
const LEFT = "nohup sleep 300 >/dev/null 2>&1 & echo $! > OUT";

describe.runIf(here)("what an agent's commands leave running", () => {
  /** Real programs under a gateway whose agent runs the prompt as a shell command. */
  function host(marks = new SessionMarks(randomUUID(), join(root, "runtime"))) {
    const opened = new Map<string, HostSessionOpen>(), left = new Map<string, number>(), ended: string[] = [];
    const gateway = {
      async newSession(_agent: string, opts: HostSessionOpen) { const sessionId = randomUUID(); opened.set(sessionId, opts); opts.onExecutionCreated?.(sessionId); return { sessionId }; },
      async prompt(_agent: string, sessionId: string, prompt: Array<{ text: string }>) {
        if (prompt[0]!.text) left.set(prompt[0]!.text, (await run(opened.get(sessionId)!.env, LEFT))[0]!);
        return { stopReason: "end_turn" };
      },
      async endSession(_agent: string, sessionId: string) { ended.push(sessionId); },
      async cancel() {}, async dispose() {},
    } as unknown as HostSessionGateway;
    let done = 0;
    const sessions = new HostAgentSessions(() => gateway, () => RUNTIME, event => { if (event.kind === "done") done++; }, () => {},
      root, undefined, undefined, () => {}, undefined, undefined, marks);
    /** The command's own number, once its turn is over. */
    const turn = async (name: string, at: { chatId?: string; workspace?: string; may?: () => boolean } = {}) => {
      const before = done;
      expect(sessions.start({ chatId: at.chatId ?? randomUUID(), turnId: randomUUID(), provider: "claude", cwd: root, nativeWorkspaceId: at.workspace ?? "w", prompt: name, authorize: at.may ?? (() => true) })).toBe(true);
      await vi.waitFor(() => { if (done === before) throw new Error("running"); }, 10_000);
      return left.get(name)!;
    };
    return { sessions, marks, turn, ended };
  }

  it("goes on when the session ends idle, and ends once its person may not run it any more", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const { sessions, turn, ended } = host();
    let may = true;
    const first = await turn("first", { may: () => may }), other = await turn("another chat's"), [person] = await run({}, LEFT);
    await vi.advanceTimersByTimeAsync(HOST_IDLE_SESSION_MS + 1_000);
    await vi.waitFor(() => expect(ended).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    sessions.recheck();
    expect(await alive(first, other, person!)).toEqual([true, true, true]);
    may = false;
    sessions.recheck();
    await vi.waitFor(async () => expect(await alive(first, other, person!)).toEqual([false, true, true]), 10_000);
  });

  it("ends with an open session whose person may not run it any more", async () => {
    const { sessions, turn } = host();
    let may = true;
    const first = await turn("first", { may: () => may }), other = await turn("another chat's");
    may = false;
    sessions.recheck();
    await vi.waitFor(async () => expect(await alive(first, other)).toEqual([false, true]), 10_000);
  });

  it("keeps an update by itself waiting while it runs, for at most 12 hours after the chat's last message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    const { sessions, turn, ended } = host(), chatId = randomUUID(), hour = 60 * 60_000;
    expect(await sessions.leftRunning()).toBe(false);
    const left = await turn("left", { chatId });
    // Until its session has ended, nothing tells an agent's own programs from what it left.
    expect(await sessions.leftRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(HOST_IDLE_SESSION_MS + 1_000);
    await vi.waitFor(() => expect(ended).toHaveLength(1));
    expect(await sessions.leftRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(11 * hour);
    await turn("", { chatId });
    await vi.advanceTimersByTimeAsync(11 * hour);
    await vi.waitFor(() => expect(ended).toHaveLength(2));
    expect(await sessions.leftRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(hour);
    expect([await sessions.leftRunning(), await alive(left)]).toEqual([false, [true]]);
    await turn("again", { chatId });
    await vi.advanceTimersByTimeAsync(HOST_IDLE_SESSION_MS + 1_000);
    await vi.waitFor(() => expect(ended).toHaveLength(3));
    expect(await sessions.leftRunning()).toBe(true);
    for (const id of ours) process.kill(id, "SIGKILL");
    await vi.waitFor(async () => expect(await sessions.leftRunning()).toBe(false), 10_000);
  });

  it("keeps it waiting three nights in a row and no longer, however often somebody writes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    const { sessions, turn } = host(), chatId = randomUUID(), hour = 60 * 60_000, nights: boolean[] = [];
    const night = async () => { await turn("server", { chatId }); await vi.advanceTimersByTimeAsync(4 * hour); nights.push(await sessions.leftRunning()); await vi.advanceTimersByTimeAsync(20 * hour); };
    for (let n = 0; n < 4; n++) await night();
    expect(nights).toEqual([true, true, true, false]);
    // Once nothing is left, the next one counts from the start.
    for (const id of ours) try { process.kill(id, "SIGKILL"); } catch { /* It ended. */ }
    await vi.waitFor(async () => expect(await sessions.leftRunning()).toBe(false), 10_000);
    await night();
    expect(nights.at(-1)).toBe(true);
  }, 30_000);

  it("ends with its workspace, before anything there is removed", async () => {
    const { sessions, turn } = host();
    const mine = await turn("mine", { workspace: "removed" }), other = await turn("other", { workspace: "stays" });
    await sessions.endIn("removed");
    expect(await alive(mine, other)).toEqual([false, true]);
  });

  it("ends with the host, also what an earlier session of the chat left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const { sessions, turn, ended } = host(), chatId = randomUUID();
    const earlier = await turn("earlier", { chatId });
    await vi.advanceTimersByTimeAsync(HOST_IDLE_SESSION_MS + 1_000);
    await vi.waitFor(() => expect(ended).toHaveLength(1));
    const later = await turn("later", { chatId }), [person] = await run({}, LEFT);
    expect(await alive(earlier, later)).toEqual([true, true]);
    await sessions.stop();
    expect(await alive(earlier, later, person!)).toEqual([false, false, true]);
  });

  it("is looked for only when something ends, and forgotten once nothing is left", async () => {
    const marks = new SessionMarks(randomUUID(), join(root, "runtime")), look = vi.spyOn(marks, "runs"), end = vi.spyOn(marks, "end");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const { sessions, turn, ended } = host(marks);
    let may = true;
    await turn("", { may: () => may });
    for (let n = 0; n < 5; n++) sessions.recheck();
    expect(look).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HOST_IDLE_SESSION_MS + 1_000);
    await vi.waitFor(() => expect(ended).toHaveLength(1));
    await look.mock.results[0]!.value;
    await vi.advanceTimersByTimeAsync(1_000);
    may = false;
    sessions.recheck();
    expect([look.mock.calls.length, end.mock.calls.length]).toEqual([1, 0]);
  });
});

describe.runIf(here)("a session's mark", () => {
  /** Each profile has a folder of its own. */
  const marks = (profile: string = randomUUID()) => new SessionMarks(profile, join(root, profile));

  it("is found again after a hard end of the host, and only its own profile's", async () => {
    const profile = randomUUID(), before = marks(profile), foreign = marks();
    const [left] = await run(before.variables(before.create()), LEFT), [other] = await run(foreign.variables(foreign.create()), LEFT);
    await marks(profile).end();
    expect(await alive(left!, other!)).toEqual([false, true]);
  });

  it("says nothing about whose it is", () => {
    const profile = randomUUID(), one = marks(profile).create(), two = marks(profile).create();
    expect(one).toMatch(/^[0-9a-f]{32}\.[0-9a-f]{32}$/);
    expect(one).not.toBe(two);
    expect(one).not.toContain(profile.slice(0, 8));
  });

  it("opens nothing to a program that takes another's: it only ends with that session, or still with its own", async () => {
    const all = marks(), mine = all.create(), other = all.create();
    const [taker] = await run({ ...all.variables(mine), TAKEN: other }, `${SESSION_MARK}=$TAKEN nohup sleep 300 >/dev/null 2>&1 & echo $! > OUT`);
    const [rightful] = await run(all.variables(mine), LEFT);
    await all.end(other);
    // On a Mac the file that its shell holds open still says whose it is.
    expect(await alive(taker!, rightful!)).toEqual([process.platform === "darwin", true]);
    await all.end(mine);
    expect(await alive(taker!, rightful!)).toEqual([false, false]);
  });

  it("takes along what a marked program started without it", async () => {
    const all = marks(), mark = all.create();
    const script = join(root, "server.cjs");
    writeFileSync(script, `const { spawn } = require("node:child_process");
      const ids = [false, true].map(detached => spawn("/bin/sleep", ["300"], { env: {}, stdio: "ignore", detached }).pid);
      require("node:fs").writeFileSync(process.argv[2], [process.pid, ...ids].join("\\n") + "\\n");
      setInterval(() => {}, 1000);`);
    const started = await run(all.variables(mark), `nohup "${process.execPath}" "${script}" OUT >/dev/null 2>&1 &`, 3);
    await all.end(mark);
    expect(await alive(...started)).toEqual([false, false, false]);
  });

  it("takes along the whole group of one that shows it", async () => {
    const all = marks(), mark = all.create();
    const left = await run(all.variables(mark), "env -i sleep 300 >/dev/null 2>&1 & echo $! > OUT; nohup sleep 300 >/dev/null 2>&1 & echo $! >> OUT", 2);
    await all.end(mark);
    expect(await alive(...left)).toEqual([false, false]);
  });

  it.each([
    ["nor what leads to it", (host: string) => `${host}; sleep 300`, true],
    ["also in the group of a command that ends", (host: string) => `/bin/sh -c '${host} &'; sleep 300`, false],
  ])("never ends a host that an agent started or what runs in it, %s", async (_, command, leads) => {
    const all = marks(), folder = join(root, "app");
    mkdirSync(folder);
    writeFileSync(join(folder, "zeros.cjs"), `const { spawn } = require("node:child_process");
      delete process.env.${SESSION_MARK};
      const child = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
      require("node:fs").appendFileSync(process.argv[4], [process.pid, child.pid].join("\\n") + "\\n");
      setInterval(() => {}, 1000);`);
    const [shell, beside, host, child] = await run(all.variables(all.create()),
      `echo $$ > OUT; sleep 300 & echo $! >> OUT; ${command(`"${process.execPath}" "${join(folder, "zeros.cjs")}" host start OUT`)}`, 4);
    await all.end();
    expect(await alive(shell!, host!, child!, beside!)).toEqual([leads, true, true, false]);
  });

  it.each([false, true])("leaves alone what a process manager of the person's own runs, though an agent gave it the program, also where programs can hide: %s", async hide => {
    // As pm2 does it: the manager was there before, starts the program with the variables of whoever asked, and again when it ends.
    const marks = new SessionMarks(randomUUID(), join(root, "runtime"), hide && process.platform === "linux" ? hiding : undefined), mark = marks.create(), file = join(root, "managed"), script = join(root, "manager.cjs");
    writeFileSync(script, `const { spawn } = require("node:child_process"), { appendFileSync } = require("node:fs");
      const start = () => { const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { detached: true, stdio: "ignore", env: { ...process.env, ${SESSION_MARK}: ${JSON.stringify(mark)} } }); appendFileSync(${JSON.stringify(file)}, child.pid + "\\n"); child.on("exit", start); };
      start();`);
    const [manager] = await run({}, `nohup "${process.execPath}" "${script}" >/dev/null 2>&1 & echo $! > OUT`), [app] = await numbers(file), [left] = await run({ SHELL: "/bin/bash", ...marks.variables(mark) }, LEFT);
    await marks.end();
    expect([await alive(app!, left!, manager!), readFileSync(file, "utf8").trim().split("\n").length]).toEqual([[true, false, true], 1]);
    await marks.end(mark);
    expect(await alive(app!)).toEqual([true]);
    // Without its manager it is what the agent left running.
    process.kill(manager!, "SIGKILL");
    await vi.waitFor(async () => expect(await alive(manager!)).toEqual([false]), 10_000);
    await marks.end(mark);
    expect(await alive(app!)).toEqual([false]);
  });

  it("never ends the process that looks, nor what leads to it", async () => {
    const profile = randomUUID(), script = join(root, "look.ts");
    writeFileSync(script, `import { writeFileSync } from "node:fs";
      import { endEarlierCommands } from ${JSON.stringify(join(import.meta.dirname, "..", "session-marks.ts"))};
      void endEarlierCommands(${JSON.stringify(profile)}, ${JSON.stringify(join(root, profile))}).then(() => {
        writeFileSync(process.argv[2]!, [process.ppid, process.pid, process.env.${SESSION_MARK} === undefined ? 1 : 0].join("\\n"));
        setInterval(() => {}, 1000);
      });`);
    const own = marks(profile), variables = own.variables(own.create()), [left] = await run(variables, LEFT);
    const file = join(root, "looked");
    spawn("/bin/sh", ["-c", `"${process.execPath}" --import tsx "${script}" "${file}"; :`], { env: { ...process.env, ...variables }, cwd: import.meta.dirname, detached: true, stdio: "ignore" }).unref();
    const [shell, looker, clean] = await numbers(file, 3);
    ours.splice(ours.indexOf(clean!), 1);
    expect(clean).toBe(1);
    expect(await alive(shell!, looker!, left!)).toEqual([true, true, false]);
  });
});

describe.runIf(here)("a real host", () => {
  afterEach(cleanUpHostProcesses);

  it("ends at its start what agents left under one that was ended hard, also when an agent starts it", async () => {
    const { profile, identity } = provisioned(), marks = new SessionMarks(identity.profileId, hostProfileLayout(profile).runtimeDir);
    const start = `"${process.execPath}" --import tsx "${join(REPO_ROOT, "apps", "desktop", "src", "cli.ts")}" host start --profile "${profile}"; :`;
    const serve = () => {
      return spawnHostProcess([SHELL, "-c", start], line => line.startsWith("Zeros host is running"), { env: { ...process.env, ...marks.variables(marks.create()) } });
    };
    const leave = async () => (await run(marks.variables(marks.create()), LEFT))[0]!;
    const before = await leave(), first = await serve();
    expect(await alive(before, first.child.pid!)).toEqual([false, true]);
    // The agents of the host that runs keep theirs when another one tries to start.
    const during = await leave();
    await expect(serve()).rejects.toThrow("before it was ready");
    expect(await alive(during)).toEqual([true]);
    const [host] = [...await readProcesses()].find(([, row]) => row.parent === first.child.pid)!;
    process.kill(host, "SIGKILL");
    await first.exited;
    expect(await alive(during)).toEqual([true]);
    const second = await serve();
    expect(await alive(during, second.child.pid!)).toEqual([false, true]);
  }, 60_000);
});

/** A Mac hides the variables of its own programs. On Linux, in its place: of everything but Node. */
const hiding: MarkSystem = {
  shells: true,
  async look(files, profile) {
    const processes = await readProcesses("command"), found = new Map<number, string>(), shown = new Set<number>();
    for (const [id, { command }] of processes) try {
      if (/^\S*node /.test(command!)) shown.add(id);
      const mark = shown.has(id) && new RegExp(`(?:^|\\0)${SESSION_MARK}=([^\\0]*)`).exec(readFileSync(`/proc/${id}/environ`, "latin1"))?.[1];
      if (mark) found.set(id, mark);
      for (const fd of readdirSync(`/proc/${id}/fd`)) { const file = readlinkSync(`/proc/${id}/fd/${fd}`); if (files.includes(file)) found.set(id, `${profile}.${basename(file)}`); }
    } catch { /* Not ours, or it ended. */ }
    return { processes, marks: found, shown };
  },
};
const shells = ["/bin/bash", existsSync("/bin/zsh") ? "/bin/zsh" : "/usr/bin/zsh"].filter(shell => existsSync(shell));
describe.runIf(here).each(shells)("where programs hide their variables, in %s", shell => {
  const under = () => new SessionMarks(randomUUID(), join(root, "runtime with 'quotes'"), process.platform === "darwin" ? undefined : hiding);
  beforeEach(() => { for (const name of ["ZDOTDIR", "BASH_ENV", "SHLVL"]) vi.stubEnv(name, undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });
  /** What a shell started with these variables says. */
  const said = (variables: Record<string, string>, command: string, ...args: string[]) => spawnSync(shell, [...args, "-c", command],
    { env: { PATH: process.env.PATH, HOME: root, ...variables }, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" }).stdout.trim().split("\n");

  it("is known by the file that a session's shell holds open", async () => {
    const all = under(), mark = all.create(), other = all.create();
    const ways = "nohup sleep 300 >/dev/null 2>&1 & echo $! > OUT; env -i sleep 300 >/dev/null 2>&1 & echo $! >> OUT; perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sleep 300 >/dev/null 2>&1 & echo $! >> OUT";
    const mine = await run({ SHELL: shell, ...all.variables(mark) }, ways, 3), rest = await run({ SHELL: shell, ...all.variables(other) }, ways, 3);
    await all.end(mark);
    expect(await alive(...mine, ...rest)).toEqual([false, false, false, true, true, true]);
    expect(await all.runs(other)).toBe(true);
    await all.end();
    expect(await alive(...rest)).toEqual([false, false, false]);
    expect(existsSync(join(root, "runtime with 'quotes'", "agent-shells"))).toBe(false);
  });

  it.each([["a command", []], ["a login shell", ["-l"]]])("reads what the person's shell would read, and leaves nothing of its own: %s", (_, args) => {
    const zsh = shell.endsWith("zsh"), folder = join(root, "dot files"), all = under();
    mkdirSync(folder);
    for (const [at, where] of [[root, "home"], [folder, "folder"]] as const) for (const file of [".zshenv", ".zprofile", ".zshrc", ".bash_profile", ".bashrc", "env.sh"]) writeFileSync(join(at, file), `echo "${where} ${file}"\n`);
    const names = "env | grep -E '^(ZDOTDIR|BASH_ENV|SHLVL|ZEROS_AGENT_)' | grep -v '^ZEROS_AGENT_SESSION=' | sort; echo end";
    for (const own of [{}, { ZDOTDIR: folder, BASH_ENV: join(folder, "env.sh") }] as Record<string, string>[]) {
      for (const [name, value] of Object.entries(own)) vi.stubEnv(name, value);
      const plain = said(own, names, ...args);
      expect(said(all.variables(all.create()), names, ...args)).toEqual(plain);
      if (zsh) expect(plain[0]).toBe("ZDOTDIR" in own ? "folder .zshenv" : "home .zshenv");
    }
  });

  // bash takes a connection as its input for a remote shell while it is the first one, and then reads this file alone.
  it.runIf(shell.endsWith("bash"))("is known also when a program gives the shell a connection as its input, and reads what it read before", async () => {
    writeFileSync(join(root, ".bashrc"), 'echo "home .bashrc"; [ -n "$PS1" ] || return; echo never\n');
    const all = under(), mark = all.create(), file = join(root, "left");
    const heard = async (variables: Record<string, string>, command: string) => {
      const child = spawn(shell, ["-c", command], { env: { PATH: process.env.PATH, HOME: root, ...variables }, stdio: ["pipe", "pipe", "inherit"] });
      let text = "";
      child.stdout.on("data", chunk => { text += chunk; });
      await new Promise(resolve => child.on("close", resolve));
      return text.trim().split("\n");
    };
    const command = `echo "level $SHLVL"; env | grep '^ZEROS_AGENT_' | grep -v '^ZEROS_AGENT_SESSION='; "${shell}" -c 'echo "within $SHLVL"'`;
    const plain = await heard({}, command);
    expect(plain[0]).toBe("home .bashrc");
    expect(await heard(all.variables(mark), command)).toEqual(plain);
    await heard(all.variables(mark), `env -i sleep 300 >/dev/null 2>&1 & echo $! > "${file}"`);
    const [left] = await numbers(file);
    await all.end(mark);
    expect(await alive(left!)).toEqual([false]);
  });

  it("starts an agent for another person without the account's start files", async () => {
    let env: Record<string, string> | undefined, done = false;
    const gateway = { async newSession(_: string, opened: HostSessionOpen) { env = opened.env; return { sessionId: "one" }; }, async prompt() { return { stopReason: "end_turn" }; }, async endSession() {}, async dispose() {} };
    const sessions = new HostAgentSessions(() => gateway as unknown as HostSessionGateway, () => RUNTIME, event => { done ||= event.kind === "done"; }, () => {},
      root, undefined, undefined, () => {}, undefined, undefined, under());
    for (const file of [".zshenv", "env.sh"]) writeFileSync(join(root, file), "echo person\n");
    vi.stubEnv("BASH_ENV", join(root, "env.sh"));
    sessions.start({ chatId: randomUUID(), turnId: randomUUID(), provider: "claude", cwd: root, nativeWorkspaceId: "w", prompt: "go", authorize: () => true, gitActor: { name: "Mei", email: "mei@example.invalid" } as never });
    await vi.waitFor(() => expect(done).toBe(true), 10_000);
    expect(said(env!, "echo end")).toEqual(["end"]);
    expect(fixedGitLogin(env)).not.toBeNull();
    await sessions.stop();
  });

  it.each([["a command", []], ["a login shell", ["-l"]]])("keeps the person's start files away where the session does, and stays known as such a session: %s", (_, args) => {
    const all = under(), kept = withoutOwnGitLogin();
    for (const file of [".zshenv", "env.sh"]) writeFileSync(join(root, file), `echo "person ${file}"\n`);
    vi.stubEnv("BASH_ENV", join(root, "env.sh"));
    expect(said(all.variables(all.create()), "echo end", ...args)).toEqual([`person ${shell.endsWith("zsh") ? ".zshenv" : "env.sh"}`, "end"]);
    const session = { ...kept, ...all.variables(all.create(), true, kept) };
    expect(said(session, "echo end", ...args)).toEqual(["end"]);
    expect(fixedGitLogin(session)).toEqual({ ...kept, ZDOTDIR: session.ZDOTDIR, BASH_ENV: session.BASH_ENV });
  });

  it("reads its files in a folder that an agent's sandbox may show on a Mac", () => {
    const { ZDOTDIR, BASH_ENV, ZEROS_AGENT_SHELL_FILE } = under().variables(under().create()), runtime = join(root, "runtime with 'quotes'");
    const [folder] = sessionShellFiles(runtime, "darwin");
    expect([ZDOTDIR, dirname(BASH_ENV!), dirname(ZEROS_AGENT_SHELL_FILE!)]).toEqual([folder, folder, folder]);
    expect(sessionShellFiles(runtime, "linux")).toEqual([]);
  });

  it("prepares a session's shells again as before when it is asked a second time", async () => {
    const all = under(), mark = all.create(), variables = all.variables(mark);
    expect(all.variables(mark)).toEqual(variables);
    const [left] = await run({ SHELL: shell, ...all.variables(mark) }, "nohup sleep 300 >/dev/null 2>&1 & echo $! > OUT");
    await all.end(mark);
    expect(await alive(left!)).toEqual([false]);
  });

  it("still starts the shell when its file can't be opened", () => {
    const all = under();
    expect(said({ ...all.variables(all.create()), ZEROS_AGENT_SHELL_FILE: "/proc/none/file" }, "echo started")).toEqual(["started"]);
  });

  it("finds what a script runs that itself shows nothing", async () => {
    const all = under(), mark = all.create();
    // Of an agent that opens no file: only its variables tell.
    const left = await run({ SHELL: shell, ...all.variables(mark, false) },
      `nohup /bin/sh -c '"${process.execPath}" -e "setInterval(() => {}, 1000)" & echo $! >> OUT; wait' >/dev/null 2>&1 & echo $! >> OUT`, 2);
    await all.end(mark);
    expect(await alive(...left)).toEqual([false, false]);
  });

  it.each(["PORT=3001", "PATH=/opt/tools:$PATH"])("finds it too when that script sets a variable of its own: %s", async set => {
    const all = under(), mark = all.create();
    // As in `cd app && PORT=3001 npm run dev &`: the shell that waits hides its variables, and its command line has one.
    const left = await run({ SHELL: shell, ...all.variables(mark, false) },
      `nohup /bin/sh -c 'cd / && ${set} "${process.execPath}" -e "setInterval(() => {}, 1000)" & echo $! >> OUT; wait' >/dev/null 2>&1 & echo $! >> OUT`, 2);
    await all.end(mark);
    expect(await alive(...left)).toEqual([false, false]);
  });

  it("does not find one that a program started apart and then left behind", async () => {
    const all = under(), mark = all.create(), script = join(root, "apart.cjs");
    writeFileSync(script, `const child = require("node:child_process").spawn("/bin/sleep", ["300"], { detached: true, stdio: "ignore" });
      child.unref(); require("node:fs").writeFileSync(process.argv[2], child.pid + "\\n");`);
    const [apart] = await run({ SHELL: shell, ...all.variables(mark) }, `"${process.execPath}" "${script}" OUT`);
    await all.end(mark);
    expect(await alive(apart!)).toEqual([true]);
  });
});
