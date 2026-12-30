import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { terminalChanges, terminalQuery, terminalView, type TerminalQuery } from "../../../../shared/remote-terminal-contract";
import { accountShell } from "../account-shell";
import { HostTerminals, type HostTerminalScope, type IsolatedPty, type ShellCommand } from "../terminals";
import { linuxWorkspaceShell } from "../linux-workspace-shell";
import { macWorkspaceShell } from "../mac-workspace-shell";

const size = { cols: 80, rows: 24 }, HOUR = 60 * 60_000;
const scope = (): HostTerminalScope => ({ controllerId: randomUUID(), grantEpoch: 1, workspaceId: randomUUID(), bindingGeneration: 1 });

class Shell implements IsolatedPty {
  written: string[] = []; size: number[] = []; killed = 0; terminated = 0; rested: (number | undefined)[] = [];
  private hear: (data: string) => void = () => {};
  private exit: (code?: number | null) => void = () => {};
  constructor(readonly command?: ShellCommand, private readonly signals = true) { if (!signals) this.terminate = undefined; }
  terminate? = () => { this.terminated++; };
  rest(before?: number) { this.rested.push(before); }
  write(data: string) { this.written.push(data); }
  resize(cols: number, rows: number) { this.size = [cols, rows]; }
  kill() { this.killed++; this.exit(null); }
  onData(hear: (data: string) => void) { this.hear = hear; }
  onExit(hear: (code?: number | null) => void) { this.exit = hear; }
  start() { this.hear(`Welcome\r\n\x1b]7717;${this.command!.token};start4711\x07`); }
  print(data: string) { this.hear(data); }
  end(code: number) { this.hear(`\x1b]7717;${this.command!.token};${code}\x07$ `); }
  leave(code: number) { this.exit(code); }
}

function setup({ signals = true } = {}) {
  const shells: Shell[] = [], pool = new HostTerminals((_directory, _size, _authorized, command) => { const shell = new Shell(command, signals); shells.push(shell); return shell; });
  onTestFinished(() => pool.stop());
  const user = scope();
  pool.connectionChanged(user.controllerId, true);
  const open = (owner = user, allowed = () => true) => pool.open(owner, "checkout", size, allowed);
  const run = async (command = "echo hi", owner = user, allowed = () => true) => ({ ...await pool.open(owner, "checkout", size, allowed, { command }), shell: shells.at(-1)! });
  const read = (query: object, owner = user) => terminalView.parse(pool.list(owner, terminalQuery.parse(query) as TerminalQuery));
  const printed = (terminalId: string, after = 0, owner = user) => read({ terminalId, after, command: true }, owner);
  return { pool, shells, user, open, run, read, printed };
}

it("takes a command, shows and stops it by the contract, and refuses what no shell can run", () => {
  const create = terminalChanges.PTY_CREATE, terminalId = randomUUID();
  expect(create.parse(size)).toEqual(size);
  expect(create.parse({ ...size, command: "ls\npwd" })).toEqual({ ...size, command: "ls\npwd" });
  expect(create.parse({ ...size, terminalId })).toEqual({ ...size, terminalId });
  for (const wrong of [{ ...size, command: " \n" }, { ...size, command: "a\0b" }, { ...size, command: "x".repeat(8193) }, { ...size, command: "ls", terminalId }, { command: "ls" }])
    expect(create.safeParse(wrong).success).toBe(false);
  expect(terminalChanges.PTY_KILL.safeParse({ terminalId, stop: false }).success).toBe(false);
});

it("lists no terminal that runs a command, and pages only what the command printed", async () => {
  const { pool, user, open, run, read, printed } = setup();
  const plain = await open(), { terminalId, shell } = await run("echo hi\necho there");
  expect(shell.command).toMatchObject({ text: "echo hi\necho there" });
  shell.start(); shell.print("hi\r\n");
  expect(read({})).toEqual({ terminals: [plain] });
  expect(printed(terminalId)).toEqual({ terminalId, output: "hi\r\n", next: 4, gap: false });
  shell.print("there\r\n"); shell.end(3);
  expect(printed(terminalId, 4)).toEqual({ terminalId, output: "there\r\n", next: 11, gap: false, ended: { exitCode: 3 } });
  // A view that comes back starts over and gets all of it.
  expect(printed(terminalId)).toMatchObject({ output: "hi\r\nthere\r\n", ended: { exitCode: 3 } });
  expect(read({ terminalId })).toMatchObject({ output: "Welcome\r\nhi\r\nthere\r\n$ " });
  expect(() => printed(plain.terminalId)).toThrow("terminal-unavailable");
  expect(() => printed(terminalId, 0, { ...user, controllerId: randomUUID() })).toThrow("terminal-unavailable");
  expect(() => pool.list({ ...user, bindingGeneration: 2 }, { terminalId, command: true })).toThrow("terminal-unavailable");
});

it("is a terminal like any other once it is shown", async () => {
  const { pool, user, run, read, printed } = setup(), { terminalId, shell } = await run();
  shell.start();
  expect(pool.show(user, { terminalId, cols: 120, rows: 40 })).toEqual({ terminalId });
  expect(shell.size).toEqual([120, 40]);
  expect(read({})).toEqual({ terminals: [{ terminalId }] });
  shell.print("hi\r\n"); shell.end(0);
  expect(printed(terminalId)).toMatchObject({ output: "hi\r\n", ended: { exitCode: 0 } });
  pool.control(user, { operation: "PTY_WRITE", params: { terminalId, data: "ls\r" } });
  expect(shell.written).toEqual(["ls\r"]);
  shell.leave(0);
  expect(read({})).toEqual({ terminals: [] });
  expect(() => pool.show(user, { terminalId: randomUUID(), ...size })).toThrow("terminal-unavailable");
});

it("stops the command alone, by a key where nothing can signal its shell, and ends it when that doesn't help", async () => {
  for (const signals of [true, false]) {
    const { pool, user, run, printed } = setup({ signals }), one = await run(), two = await run();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      for (const { terminalId, shell } of [one, two]) { shell.start(); pool.control(user, { operation: "PTY_KILL", params: { terminalId, stop: true } }); }
      vi.advanceTimersByTime(100);
      expect(one.shell.written).toEqual(signals ? ["\x03"] : ["\x1a", "\x03"]);
      expect(one.shell.terminated).toBe(signals ? 1 : 0);
      one.shell.end(130);
      vi.advanceTimersByTime(3_000);
    } finally { vi.useRealTimers(); }
    // Asked until it hears it. The one that ended without a word of the stop has what it left ended from outside.
    expect(two.shell.written.slice(0, 2)).toEqual(signals ? ["\x03"] : ["\x1a", "\x03"]);
    if (signals) expect(two.shell.terminated).toBeGreaterThan(2);
    else expect(new Set(two.shell.written.slice(2))).toEqual(new Set(["\x1a"]));
    expect([one.shell.rested, two.shell.rested]).toEqual([[4711], []]);
    expect([one.shell.killed, two.shell.killed]).toEqual([0, 1]);
    expect(printed(one.terminalId)).toMatchObject({ ended: { exitCode: 130, stopped: true } });
    expect(printed(two.terminalId)).toEqual({ terminalId: two.terminalId, output: "", next: 0, gap: false, ended: { exitCode: null, stopped: true }, closed: true });
  }
});

it("keeps what a command printed whose shell is gone until it is closed", async () => {
  const { pool, user, run, printed } = setup(), { terminalId, shell } = await run("exec true");
  shell.start(); shell.print("replaced\r\n"); shell.leave(4);
  expect(printed(terminalId)).toMatchObject({ output: "replaced\r\n", ended: { exitCode: 4 }, closed: true });
  expect(() => pool.show(user, { terminalId, ...size })).toThrow("terminal-unavailable");
  expect(pool.activeForUpdate).toBe(false);
  pool.control(user, { operation: "PTY_KILL", params: { terminalId } });
  expect(shell.killed).toBe(0);
  expect(() => printed(terminalId)).toThrow("terminal-unavailable");
});

it("never takes the place of a terminal, also while its command runs", async () => {
  const { pool, user, open, run } = setup(), first = await run(), runs = [first];
  first.shell.start();
  for (let i = 0; i < 4; i++) runs.push(await run("pnpm dev"));
  await Promise.all([open(), open(), open(), open()]);
  await expect(open()).rejects.toMatchObject({ code: "workspace-terminal-limit" });
  // The person's four terminals don't keep a command from running either. Work still counts for an update.
  runs.push(await run());
  expect(pool.updateCount).toBe(10);
  first.shell.end(0);
  expect(pool.updateCount).toBe(9);
  // Shown, it would be the fifth.
  for (const { terminalId } of runs) expect(() => pool.show(user, { terminalId, ...size })).toThrow(expect.objectContaining({ code: "workspace-terminal-limit" }));
  expect(pool.list(user, {})).toHaveProperty("terminals.length", 4);
  // They have a limit of their own.
  while (runs.length < 17) runs.push(await run());
  await expect(run()).rejects.toMatchObject({ code: "workspace-run-limit", message: "Sixteen commands are running in this workspace. Stop one and try again." });
  for (const { shell } of runs) { shell.start(); shell.end(0); }
  await run();
});

it("counts the day from the last look at a run, not from the last connection", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "performance"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { pool, user, run, printed } = setup(), forgotten = await run("pnpm dev"), watched = await run("pnpm dev");
  for (const { shell } of [forgotten, watched]) shell.start();
  for (let hours = 0; hours < 30; hours += 2) {
    pool.connectionChanged(user.controllerId, false);
    await vi.advanceTimersByTimeAsync(HOUR);
    pool.connectionChanged(user.controllerId, true);
    await vi.advanceTimersByTimeAsync(HOUR);
    if (hours === 0) printed(forgotten.terminalId);
    printed(watched.terminalId);
    if (hours < 22) expect(forgotten.shell.terminated).toBe(0);
  }
  expect([forgotten.shell.killed, watched.shell.killed]).toEqual([1, 0]);
  expect(printed(forgotten.terminalId)).toMatchObject({ ended: { exitCode: null, stopped: "unattended" } });
});

it("never runs a command that is stopped before its shell got to it", async () => {
  const { pool, user, run, printed } = setup(), { terminalId, shell } = await run();
  shell.print("Update now? ");
  pool.control(user, { operation: "PTY_KILL", params: { terminalId, stop: true } });
  expect(shell).toMatchObject({ killed: 1, terminated: 0, written: [] });
  expect(printed(terminalId)).toMatchObject({ output: "", ended: { exitCode: null, stopped: true }, closed: true });
});

it("ends the shells of old runs before newer ones and says nobody was there for a day", async () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  onTestFinished(() => { clock.mockRestore(); });
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { pool, user, run, printed } = setup(), done: Awaited<ReturnType<typeof run>>[] = [];
  for (let i = 0; i < 9; i++) { now++; const one = await run(); one.shell.start(); one.shell.print("kept"); one.shell.end(0); done.push(one); }
  expect(done.map(({ shell }) => shell.killed)).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(printed(done[0]!.terminalId)).toMatchObject({ output: "kept", ended: { exitCode: 0 }, closed: true });
  const left = await run(), stays = await run("sleep", { ...user, controllerId: randomUUID() });
  pool.connectionChanged(user.controllerId, false);
  for (const { shell } of [left, stays]) shell.start();
  now += 23 * HOUR; vi.advanceTimersByTime(5 * 60_000);
  expect(left.shell.terminated).toBe(0);
  now += 2 * HOUR; vi.advanceTimersByTime(5 * 60_000);
  expect([left.shell.terminated, stays.shell.terminated]).toEqual([1, 1]);
  vi.advanceTimersByTime(3_050);
  pool.connectionChanged(user.controllerId, true);
  expect(printed(left.terminalId)).toMatchObject({ ended: { exitCode: null, stopped: "unattended" } });
  expect(() => printed(done[8]!.terminalId)).toThrow("terminal-unavailable");
});

it("ends at once with the right to it, also one that no list shows", async () => {
  let allowed = true;
  const { pool, user, run, printed } = setup(), one = await run("sleep 100", user, () => allowed), done = await run("true", user, () => allowed);
  one.shell.start(); done.shell.start(); done.shell.end(0);
  allowed = false;
  pool.recheck();
  expect([one.shell.killed, done.shell.killed]).toEqual([1, 1]);
  expect(() => printed(one.terminalId)).toThrow("terminal-unavailable");
});

const until = async (what: () => boolean) => { await expect.poll(what, { timeout: 8_000, interval: 20 }).toBe(true); };
const windows = process.platform === "win32";

it.skipIf(windows)("runs in the account's real shell and ends everything it started", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "zeros-host-command-")));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  vi.stubEnv("SHELL", "/bin/bash"); vi.stubEnv("HOME", folder);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const pool = new HostTerminals(accountShell(null)), user = scope();
  onTestFinished(() => pool.stop());
  const run = async (command: string) => {
    const { terminalId } = await pool.open(user, folder, size, () => true, { command });
    return { terminalId, view: () => pool.list(user, { terminalId, command: true }) as { output: string; ended?: object; closed?: true } };
  };
  const plain = await run("printf 'one\\n'\ncd /\nfalse");
  await until(() => !!plain.view().ended);
  expect(plain.view()).toMatchObject({ output: "one\r\n", ended: { exitCode: 1 } });
  pool.show(user, { terminalId: plain.terminalId, ...size });
  pool.control(user, { operation: "PTY_WRITE", params: { terminalId: plain.terminalId, data: "echo at $PWD.\r" } });
  await until(() => (pool.list(user, { terminalId: plain.terminalId }) as { output: string }).output.includes("at /.\r"));
  const left = await run("exec sh -c 'exit 7'");
  await until(() => !!left.view().ended);
  expect(left.view()).toMatchObject({ ended: { exitCode: 7 }, closed: true });
  // Bash keeps a hangup for later while a file of its own waits.
  writeFileSync(join(folder, ".bash_profile"), "sleep 1\n");
  const early = await run("echo ran >ran.txt; sleep 9");
  await new Promise(resolve => setTimeout(resolve, 300));
  pool.control(user, { operation: "PTY_KILL", params: { terminalId: early.terminalId, stop: true } });
  await until(() => !!early.view().ended);
  expect(early.view()).toMatchObject({ output: "", ended: { exitCode: null, stopped: true }, closed: true });
  rmSync(join(folder, ".bash_profile"));
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(existsSync(join(folder, "ran.txt"))).toBe(false);
  const deaf = await run("trap '' HUP INT TERM\n(echo up; exec sleep 300) &\necho pid $!\nwait");
  await until(() => /pid \d+[\s\S]*up|up[\s\S]*pid \d+/.test(deaf.view().output));
  const child = Number(/pid (\d+)/.exec(deaf.view().output)![1]);
  pool.control(user, { operation: "PTY_KILL", params: { terminalId: deaf.terminalId } });
  await until(() => { try { process.kill(child, 0); return false; } catch { return true; } });
}, 30_000);

const shells = ["bash", "zsh", "fish"].flatMap(name => [...(process.env.PATH ?? "").split(delimiter), "/bin", "/usr/bin"].map(folder => join(folder, name)).find(existsSync) ?? []);
it.skipIf(process.platform !== "linux").each(shells)("leaves nothing running when the shell of a run leaves: %s", async shell => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "zeros-host-command-")));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  vi.stubEnv("SHELL", shell); vi.stubEnv("HOME", folder);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const pool = new HostTerminals(accountShell(null)), user = scope();
  onTestFinished(() => pool.stop());
  // Not one that only its shell has yet to take note of.
  const alive = (id: number) => { try { return !/\) Z /.test(readFileSync(`/proc/${id}/stat`, "latin1")); } catch { return false; } };
  const server = async (rest: string) => {
    const { terminalId } = await pool.open(user, folder, size, () => true, { command: `sh -c 'trap "" HUP; echo $$ >server; exec sleep 300' &\nsh -c 'while [ ! -s server ]; do sleep 0.1; done'\n${rest}` });
    const view = () => pool.list(user, { terminalId, command: true }) as { output: string; ended?: object; closed?: true };
    await until(() => !!view().ended);
    const id = Number(readFileSync(join(folder, "server"), "utf8"));
    rmSync(join(folder, "server"));
    onTestFinished(() => { if (alive(id)) process.kill(id, "SIGKILL"); });
    return { terminalId, view, id };
  };
  const left = await server("exec sh -c 'exit 4'");
  expect(left.view()).toMatchObject({ ended: { exitCode: 4 }, closed: true });
  await until(() => !alive(left.id));
  // Over by itself just as it is stopped.
  const { terminalId } = await pool.open(user, folder, size, () => true, { command: `sh -c 'echo $$ >server; exec sleep 300' &\nsh -c 'echo $$ >front; while [ ! -s server ] || [ ! -e go ]; do sleep 0.05; done'` });
  const view = () => pool.list(user, { terminalId, command: true }) as { output: string; ended?: object; closed?: true };
  await until(() => ["server", "front"].every(name => existsSync(join(folder, name)) && !!readFileSync(join(folder, name), "utf8")));
  const front = Number(readFileSync(join(folder, "front"), "utf8"));
  writeFileSync(join(folder, "go"), "");
  // The end is said, and not read yet.
  for (const waits = Date.now() + 5_000; alive(front) && Date.now() < waits;);
  for (const waits = Date.now() + 300; Date.now() < waits;);
  pool.control(user, { operation: "PTY_KILL", params: { terminalId, stop: true } });
  await until(() => !!view().ended);
  expect(view()).toMatchObject({ ended: { exitCode: 0, stopped: true } });
  await until(() => !alive(Number(readFileSync(join(folder, "server"), "utf8"))));
  expect(view().closed).toBeUndefined();
  rmSync(join(folder, "server"));
  // Over, and in the person's hands: like any other terminal from then on.
  const own = await server("true");
  pool.show(user, { terminalId: own.terminalId, ...size });
  expect(alive(own.id)).toBe(true);
  if (!shell.endsWith("bash")) return;
  pool.control(user, { operation: "PTY_WRITE", params: { terminalId: own.terminalId, data: "exit\r" } });
  await until(() => { try { return !!own.view().closed; } catch { return true; } });
  expect(alive(own.id)).toBe(true);
}, 20_000);

/** Stands in for Bubblewrap, whose programs nothing outside can signal: it runs what follows its own options, here. */
function separated(folder: string) {
  if (process.platform === "darwin") return macWorkspaceShell();
  const bwrap = join(folder, "bwrap");
  writeFileSync(bwrap, `#!/bin/bash\nif [ "$1" = --help ]; then echo '   --disable-userns'; exit; fi\nwhile [ "$1" != /usr/bin/python3 ]; do shift; done\nexec "$@"\n`);
  chmodSync(bwrap, 0o755);
  return linuxWorkspaceShell(bwrap);
}

it.skipIf(windows || process.getuid?.() === 0)("passes the command into the separated shell and stops all of it there", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "zeros-separated-"))), work = realpathSync(mkdtempSync(join(tmpdir(), "zeros-checkout-")));
  onTestFinished(() => { for (const path of [folder, work]) rmSync(path, { recursive: true, force: true }); });
  writeFileSync(join(work, ".git"), "");
  const pool = new HostTerminals(separated(folder)), user = scope();
  onTestFinished(() => pool.stop());
  const open = async (command: string) => {
    const { terminalId } = await pool.open(user, work, size, () => true, { command });
    return { terminalId, view: () => pool.list(user, { terminalId, command: true }) as { output: string; ended?: object } };
  };
  const quotes = await open(`printf '%s\\n' "it's" 'a "b"' \\$HOME '$(x)'\nexit 5`);
  await until(() => !!quotes.view().ended);
  expect(quotes.view()).toMatchObject({ output: "it's\r\na \"b\"\r\n$HOME\r\n$(x)\r\n", ended: { exitCode: 5 } });
  const servers = await open("sh -c 'echo one $$; exec sleep 300' & sh -c 'echo two $$; exec sleep 300' & wait");
  await until(() => /one \d+\s/.test(servers.view().output) && /two \d+\s/.test(servers.view().output));
  pool.control(user, { operation: "PTY_KILL", params: { terminalId: servers.terminalId, stop: true } });
  await until(() => !!servers.view().ended);
  expect(servers.view()).toMatchObject({ ended: { stopped: true } });
  await until(() => [...servers.view().output.matchAll(/(?:one|two) (\d+)/g)].every(([, id]) => { try { process.kill(Number(id), 0); return false; } catch { return true; } }));
  // A program that takes Ctrl+C for itself and ends well must not let the next line run.
  const kept = await open(`/bin/bash -c 'trap "exit 0" INT; echo up; while :; do sleep 0.1; done'\necho next`);
  await until(() => kept.view().output.includes("up"));
  pool.control(user, { operation: "PTY_KILL", params: { terminalId: kept.terminalId, stop: true } });
  await until(() => !!kept.view().ended);
  expect(kept.view()).toMatchObject({ ended: { exitCode: 130, stopped: true } });
  expect(kept.view().output).not.toContain("next");
}, 30_000);
