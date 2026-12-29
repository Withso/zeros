import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { HostTerminals, type HostTerminalScope, type IsolatedPty } from "../terminals";
import { HOST_SIGN_IN_LIFETIME_MS } from "../agent-sign-in";
import { linuxWorkspaceShell } from "../linux-workspace-shell";
import { terminalChanges, terminalView } from "../../../../shared/remote-terminal-contract";

const terminalChange = (params: unknown) => ({ operation: "PTY_WRITE" as const, params: terminalChanges.PTY_WRITE.parse(params) });

function scope(): HostTerminalScope {
  return { controllerId: randomUUID(), grantEpoch: 1, workspaceId: randomUUID(), bindingGeneration: 1 };
}

function shells(spawned = vi.fn()) {
  const pool = new HostTerminals(() => {
    spawned();
    let exit!: () => void;
    return { write() {}, resize() {}, onData() {}, onExit(cb) { exit = cb; }, kill() { exit(); } };
  });
  onTestFinished(() => pool.stop());
  return pool;
}

it("keeps a workspace shell past half an hour but observes a sign-in deadline", async () => {
  vi.useFakeTimers();
  try {
    const pool = shells(), user = scope(), size = { cols: 80, rows: 24 };
    const shell = await pool.open(user, "checkout", size, () => true);
    const login = await pool.open(user, "login", size, () => true, { lifetimeMs: HOST_SIGN_IN_LIFETIME_MS });
    vi.advanceTimersByTime(599_999);
    expect(pool.has(login.terminalId)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(pool.has(login.terminalId)).toBe(false);
    vi.advanceTimersByTime(3_600_000);
    expect(pool.list(user, {})).toEqual({ terminals: [shell] });
    expect(pool.activeForUpdate).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("refuses a fifth shell before spawning and keeps the four readable by older apps", async () => {
  const spawn = vi.fn(), pool = shells(spawn), user = scope();
  const open = () => pool.open(user, "checkout", { cols: 80, rows: 24 }, () => true);
  const terminals = await Promise.all(Array.from({ length: 4 }, open));
  await expect(open()).rejects.toMatchObject({ code: "workspace-terminal-limit" });
  expect(spawn).toHaveBeenCalledTimes(4);
  expect(terminalView.parse(pool.list(user, {}))).toEqual({ terminals });
  pool.control(user, { operation: "PTY_KILL", params: terminals[0]! });
  expect(await open()).toHaveProperty("terminalId");
});

it("allows a fifth workspace and counts all devices toward 32 until a shell exits", async () => {
  const pool = shells(), user = scope(), other = { ...user, controllerId: randomUUID() };
  const open = (owner: HostTerminalScope) => pool.open(owner, "checkout", { cols: 80, rows: 24 }, () => true);
  const first = await open(user);
  await Promise.all(Array.from({ length: 30 }, () => open({ ...user, workspaceId: randomUUID() })));
  const last = await open(other);
  expect(pool.list(other, {})).toEqual({ terminals: [last] });
  await expect(open(other)).rejects.toMatchObject({ code: "host-terminal-limit" });
  pool.control(user, { operation: "PTY_KILL", params: first });
  expect(await open(other)).toHaveProperty("terminalId");
});

const DAY = 24 * 60 * 60_000;

async function away() {
  // Step across days between the monitor's checks without running hundreds of thousands of ticks.
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  onTestFinished(() => { clock.mockRestore(); });
  let print!: (data: string) => void;
  const user = scope(), pool = new HostTerminals(() => {
    let exit!: () => void;
    return { write() {}, resize() {}, onData(cb) { print = cb; }, onExit(cb) { exit = cb; }, kill() { exit(); } };
  });
  onTestFinished(() => pool.stop());
  const connected = (online: boolean) => pool.connectionChanged(user.controllerId, online);
  connected(true);
  const shell = await pool.open(user, "checkout", { cols: 80, rows: 24 }, () => true);
  const later = (ms: number) => { now += ms; pool.recheck(); };
  later(14 * DAY);
  expect(pool.has(shell.terminalId)).toBe(true);
  connected(false);
  return { pool, user, shell, connected, print, later };
}

it("keeps the shell and output overnight and through weeks connected without viewing it", async () => {
  const { pool, user, shell, connected, print, later } = await away();
  later(DAY / 2);
  print("built");
  connected(true);
  later(14 * DAY);
  expect(pool.list(user, shell)).toMatchObject({ output: "built" });
});

it("reclaims a shell after seven days away even if it prints and another device connects", async () => {
  const { pool, shell, print, later } = await away();
  later(7 * DAY - 1);
  print("still running");
  pool.connectionChanged(randomUUID(), true);
  expect(pool.has(shell.terminalId)).toBe(true);
  later(1);
  expect(pool.activeForUpdate).toBe(false);
});

it("counts from the latest disconnect even when the return was between two checks", async () => {
  const { pool, shell, connected, later } = await away();
  later(6 * DAY);
  connected(true);
  connected(false);
  later(7 * DAY - 1);
  expect(pool.has(shell.terminalId)).toBe(true);
  later(1);
  expect(pool.activeForUpdate).toBe(false);
});

it("isolates output and control by controller, grant and binding and stops on lost authority", async () => {
  let emit!: (output: string) => void;
  let ended!: () => void;
  const pty: IsolatedPty = {
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(() => ended()),
    onData: callback => { emit = callback; }, onExit: callback => { ended = callback; },
  };
  const pool = new HostTerminals(() => pty);
  onTestFinished(() => pool.stop());
  let allowed = true;
  const owner = scope();
  const { terminalId } = await pool.open(owner, "checkout", { cols: 80, rows: 24 }, () => allowed);
  emit("secret");
  expect(pool.list(owner, { terminalId })).toMatchObject({ output: "secret", next: 6, gap: false });
  for (const other of [scope(), { ...owner, bindingGeneration: 2 }, { ...owner, grantEpoch: 2 },
    { ...owner, controllerId: randomUUID() }, { ...owner, workspaceId: randomUUID() }]) {
    expect(pool.list(other, {})).toEqual({ terminals: [] });
    expect(() => pool.list(other, { terminalId })).toThrow();
    expect(() => pool.control(other, { operation: "PTY_WRITE", params: { terminalId, data: "no" } })).toThrow();
    expect(() => pool.control(other, { operation: "PTY_KILL", params: { terminalId } })).toThrow();
  }
  expect(pty.write).not.toHaveBeenCalled();
  expect(pty.kill).not.toHaveBeenCalled();
  emit("a".repeat(300_000));
  expect(pool.list(owner, { terminalId, after: 6 })).toMatchObject({ gap: true });
  allowed = false;
  emit("withheld");
  expect(pty.kill).toHaveBeenCalledTimes(1);
  expect(pool.list(owner, {})).toEqual({ terminals: [] });
});

it("forgets what was printed before a clear, but not the line being typed, the modes, or what came after", async () => {
  let emit!: (output: string) => void;
  const pty: IsolatedPty = { write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: callback => { emit = callback; }, onExit: () => {} };
  const pool = new HostTerminals(() => pty);
  onTestFinished(() => pool.stop().catch(() => {}));
  const owner = scope();
  const { terminalId } = await pool.open(owner, "checkout", { cols: 80, rows: 24 }, () => true);
  const next = () => pool.list(owner, { terminalId }).next!;
  const clear = (to: number) => pool.control(owner, terminalChange({ terminalId, clear: to }));
  const kept = () => pool.list(owner, { terminalId }).output;

  emit("secret\r\n\x1b[?2004h\x1b[?25l~/web\r\n$ git \x1b[3");
  const shown = next();
  emit("1mst\x1b[0m");
  expect(clear(shown)).toEqual({ terminalId });
  expect(kept()).toBe("\x1b[?2004h\x1b[?25l$ git \x1b[31mst\x1b[0m");
  expect(pool.list(owner, { terminalId, after: shown })).toEqual({ terminalId, output: "1mst\x1b[0m", next: next(), gap: false });
  expect(pty.write).not.toHaveBeenCalled();
  expect(() => clear(next() + 1)).toThrow();
  expect(() => pool.control(scope(), terminalChange({ terminalId, clear: 0 }))).toThrow();

  // A full-screen program still shows, without what is behind it.
  emit("\r\n\x1b[?1049h\x1b[Hpage one\r\npage two");
  clear(next());
  expect(kept()).toBe("\x1b[?2004h\x1b[?25l\x1b[?1049h\x1b[Hpage one\r\npage two");
  emit("\x1b[?1049l\r\n");
  clear(next());
  expect(kept()).not.toContain("page");
  // A clear that arrives after newer output already pushed the old out.
  const old = next();
  emit("z".repeat(300_000));
  clear(old);
  expect(pool.list(owner, { terminalId, after: old }).output).toMatch(/^z+$/);
});

it("counts a shell as using its folder until its process exits, after it was closed too", async () => {
  let ended!: () => void;
  const pty: IsolatedPty = { write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: () => {}, onExit: callback => { ended = callback; } };
  const pool = new HostTerminals(() => pty);
  onTestFinished(() => pool.stop().catch(() => {}));
  const owner = scope();
  const { terminalId } = await pool.open(owner, "checkout", { cols: 80, rows: 24 }, () => true);
  expect(pool.activeForUpdate).toBe(true);
  expect(pool.usesDirectory("checkout")).toBe(true);
  expect(pool.usesDirectory("other")).toBe(false);
  pool.control(owner, { operation: "PTY_KILL", params: { terminalId } });
  expect(pty.kill).toHaveBeenCalled();
  expect(pool.list(owner, {})).toEqual({ terminals: [] });
  expect(pool.activeForUpdate).toBe(true);
  expect(pool.usesDirectory("checkout")).toBe(true);
  ended();
  expect(pool.usesDirectory("checkout")).toBe(false);
  expect(pool.activeForUpdate).toBe(false);
});

const binary = process.env.ZEROS_TEST_BWRAP;
it.skipIf(!binary || process.platform !== "linux")("runs a real interactive Linux shell with only the granted checkout writable", async () => {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "zt-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, "checkout");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(root);
  writeFileSync(join(root, ".git"), "gitdir: private");
  writeFileSync(join(folder, "outside"), "sentinel");
  const pool = new HostTerminals(linuxWorkspaceShell(binary!));
  onTestFinished(() => pool.stop());
  const owner = scope();
  let active = true;
  const { terminalId } = await pool.open(owner, root, { cols: 80, rows: 24 }, () => active);
  const write = (data: string) => pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data } });
  const output = () => pool.list(owner, { terminalId }).output;
  await expect.poll(output).toMatch(/^This terminal is limited to this workspace, without Git and the network\.\r\n[^\n]*bash-/);
  write(`test ! -r '${folder}/outside' && test ! -s .git && test -z "$SSH_AUTH_SOCK" && test ! -e /proc/1 && echo $((5*11)) > hello\r`);
  await expect.poll(() => { try { return readFileSync(join(root, "hello"), "utf8"); } catch { return ""; } }).toBe("55\n");
  pool.control(owner, { operation: "PTY_RESIZE", params: { terminalId, cols: 115, rows: 36 } });
  await expect.poll(() => { write("stty size\r"); return output(); }).toContain("36 115");
  write("sleep 60\r");
  await expect.poll(output).toContain("sleep 60");
  write("\x03");
  write("echo $((151*17))\r");
  await expect.poll(output).toContain("2567");
  active = false;
  await expect.poll(() => pool.list(owner, {})).toEqual({ terminals: [] });
  await pool.stop();
  expect(readFileSync(join(folder, "outside"), "utf8")).toBe("sentinel");
  expect(readFileSync(join(root, ".git"), "utf8")).toBe("gitdir: private");
}, 15_000);

it.skipIf(!binary || process.platform !== "linux")("runs agent commands without a human PTY, host credentials or fallback and cancels on revoked access", async () => {
  const { linuxWorkspaceCommand } = await import("../linux-workspace-shell");
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agent-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".git"), "gitdir: private");
  const run = linuxWorkspaceCommand(binary!);
  const stop = new AbortController();
  const ok = () => true;
  expect(await run(root, 'test -c .git && test ! -s .git && test -z "$SSH_AUTH_SOCK" && echo $((3+4)) > result && cat result', stop.signal, ok))
    .toEqual({ exitCode: 0, output: "7\n" });
  await expect(run(root, "echo forbidden > result", stop.signal, () => false)).rejects.toThrow();
  expect(readFileSync(join(root, "result"), "utf8")).toBe("7\n");
  let allowed = true;
  const pending = run(root, "echo started > result; sleep 30; echo late > result", stop.signal, () => allowed);
  await expect.poll(() => readFileSync(join(root, "result"), "utf8")).toBe("started\n");
  allowed = false;
  await expect(pending).rejects.toThrow();
  expect(readFileSync(join(root, "result"), "utf8")).toBe("started\n");
  stop.abort();
  await expect(run(root, "exit 0", stop.signal, ok)).rejects.toThrow();
}, 15_000);

// A distribution's Bubblewrap without --disable-userns, such as Ubuntu 22.04's 0.6.1.
const stock = process.env.ZEROS_TEST_OLD_BWRAP;
const nested = `import ctypes, os, threading
libc = ctypes.CDLL(None, use_errno=True)
def attempt(call):
    result = call()
    if result == 0:
        os._exit(0)
    return "ok" if result > 0 else str(ctypes.get_errno())
clone = {"x86_64": 56, "aarch64": 220}[os.uname().machine]
def descriptor():
    try:
        os.fstat(3)
        return "open"
    except OSError:
        return "closed"
thread = threading.Thread(target=lambda: None)
thread.start()
thread.join()
print(attempt(lambda: libc.unshare(0x10000000)), attempt(lambda: libc.syscall(clone, 0x10000000 | 17, 0, 0, 0, 0)),
      attempt(lambda: libc.syscall(435, 0, 0)), attempt(lambda: libc.syscall(clone, 17, 0, 0, 0, 0)),
      descriptor())`;

it.skipIf(!stock || process.platform !== "linux")("runs a shell and an agent command on a Bubblewrap without --disable-userns, refusing nested user namespaces", async () => {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "zs-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, "checkout");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(root);
  writeFileSync(join(root, ".git"), "gitdir: private");
  writeFileSync(join(root, "nested.py"), nested);
  writeFileSync(join(folder, "outside"), "sentinel");
  const expected = "1 1 38 ok closed\n";

  const pool = new HostTerminals(linuxWorkspaceShell(stock!));
  onTestFinished(() => pool.stop());
  const owner = scope();
  const { terminalId } = await pool.open(owner, root, { cols: 80, rows: 24 }, () => true);
  const write = (data: string) => pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data } });
  await expect.poll(() => pool.list(owner, { terminalId }).output).toContain("bash-");
  write(`test ! -r '${folder}/outside' && test ! -s .git && test ! -e /proc/1 && python3 -I -S nested.py > shell\r`);
  await expect.poll(() => { try { return readFileSync(join(root, "shell"), "utf8"); } catch { return ""; } }).toBe(expected);
  await pool.stop();

  const { linuxWorkspaceCommand } = await import("../linux-workspace-shell");
  expect(await linuxWorkspaceCommand(stock!)(root, "python3 -I -S nested.py", new AbortController().signal, () => true))
    .toEqual({ exitCode: 0, output: expected });
  expect(readFileSync(join(folder, "outside"), "utf8")).toBe("sentinel");
  expect(readFileSync(join(root, ".git"), "utf8")).toBe("gitdir: private");
}, 20_000);

it.skipIf(!(binary || stock) || process.platform !== "linux")("ends the terminal once its shell exits", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "zs-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".git"), "gitdir: private");
  for (const bwrap of [binary, stock]) {
    if (!bwrap) continue;
    const pool = new HostTerminals(linuxWorkspaceShell(bwrap));
    onTestFinished(() => pool.stop());
    const owner = scope();
    const { terminalId } = await pool.open(owner, root, { cols: 80, rows: 24 }, () => true);
    pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data: "exit\r" } });
    await expect.poll(() => pool.activeForUpdate, { timeout: 5_000 }).toBe(false);
    expect(pool.list(owner, {})).toEqual({ terminals: [] });
  }
}, 15_000);

it("does not hand out a terminal before isolation succeeds or if it closes during launch", async () => {
  let exited!: () => void;
  let fail!: () => void;
  const launched = new Promise<void>((_, reject) => { fail = () => reject(new Error("not isolated")); });
  const pty: IsolatedPty = {
    ready: launched, write: vi.fn(), resize: vi.fn(), kill: vi.fn(() => exited()),
    onData: vi.fn(), onExit: callback => { exited = callback; },
  };
  const pool = new HostTerminals(() => pty);
  onTestFinished(() => pool.stop());
  const owner = scope();
  const pending = pool.open(owner, "checkout", { cols: 80, rows: 24 }, () => true);
  expect(pool.list(owner, {})).toEqual({ terminals: [] });
  fail();
  await expect(pending).rejects.toThrow();
  expect(pty.kill).toHaveBeenCalled();
  expect(pool.list(owner, {})).toEqual({ terminals: [] });
});

const MINUTE = 60_000;
function idleShells() {
  vi.useFakeTimers();
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const shells: { print(text: string): void; idle: ReturnType<typeof vi.fn<() => Promise<boolean>>>; exit(): void; kill: ReturnType<typeof vi.fn<() => void>> }[] = [];
  const pool = new HostTerminals(() => {
    const shell: typeof shells[number] = { print() {}, idle: vi.fn(async () => true), exit() {}, kill: vi.fn(() => shell.exit()) };
    shells.push(shell);
    return { write() {}, resize() {}, onData(cb) { shell.print = cb; }, onExit(cb) { shell.exit = cb; }, kill: shell.kill, idle: shell.idle };
  });
  onTestFinished(async () => { clock.mockRestore(); vi.useRealTimers(); await pool.stop(); });
  const user = { ...scope(), accountId: "first" };
  const open = (who = user, allowed = () => true) => pool.open(who, "checkout", { cols: 80, rows: 24 }, allowed);
  const later = async (ms: number) => { now += ms; await vi.advanceTimersByTimeAsync(1000); };
  return { pool, shells, user, open, later };
}

it("excludes a quiet shell from updates after ten minutes, resets on input and output and closes after four idle hours", async () => {
  const { pool, shells, user, open, later } = idleShells();
  const shell = await open();
  await later(10 * MINUTE - 1);
  expect(pool.activeForUpdate).toBe(true);
  await later(1);
  expect(pool.activeForUpdate).toBe(false);
  pool.control(user, terminalChange({ ...shell, data: "partial" }));
  expect(pool.activeForUpdate).toBe(true);
  await later(10 * MINUTE);
  expect(pool.activeForUpdate).toBe(false);
  shells[0]!.print("ready");
  expect(pool.activeForUpdate).toBe(true);
  await later(240 * MINUTE - 1);
  expect(pool.has(shell.terminalId)).toBe(true);
  pool.control(user, { operation: "PTY_RESIZE", params: { ...shell, cols: 85, rows: 25 } });
  expect(pool.list(user, shell)).toMatchObject({ output: "ready" });
  await later(1);
  expect(pool.list(user, {})).toEqual({ terminals: [] });
  expect(pool.has(shell.terminalId)).toBe(false);
  expect(pool.usesDirectory("checkout")).toBe(false);
  for (const after of [0, 5, 5]) {
    const page = terminalView.parse(pool.list(user, { ...shell, after }));
    expect(page).toMatchObject({ output: "\r\n\x1b[2mZeros closed this idle terminal.\x1b[0m\r\n" });
    if ("next" in page) expect(() => pool.list(user, { ...shell, after: page.next })).toThrow();
  }
  expect(() => pool.list({ ...user, grantEpoch: 2 }, shell)).toThrow();
  expect(() => pool.list({ ...user, controllerId: randomUUID() }, shell)).toThrow();
  expect(() => pool.control(user, terminalChange({ ...shell, data: "x" }))).toThrow();
});

it("keeps silent work and unreadable shells busy, and discards a check overtaken by typing", async () => {
  const { pool, shells, user, open, later } = idleShells();
  const shell = await open();
  shells[0]!.idle.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error());
  await later(241 * MINUTE);
  await later(241 * MINUTE);
  expect(pool.activeForUpdate).toBe(true);
  let finish!: (idle: boolean) => void;
  shells[0]!.idle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await later(241 * MINUTE);
  pool.control(user, terminalChange({ ...shell, data: "x" }));
  finish(true);
  await later(1);
  expect(pool.has(shell.terminalId)).toBe(true);
  expect(pool.activeForUpdate).toBe(true);
});

it("reclaims the oldest quiet shell in this workspace once and waits for confirmed exit", async () => {
  const { pool, shells, user, open, later } = idleShells();
  const ids = await Promise.all(Array.from({ length: 4 }, () => open()));
  shells[0]!.idle.mockResolvedValue(false);
  await later(1);
  shells[1]!.print("newer");
  await later(10 * MINUTE - 1);
  shells[2]!.kill.mockImplementationOnce(() => {});
  const fifth = open();
  await later(0);
  expect(shells[2]!.kill).toHaveBeenCalledTimes(1);
  expect(shells).toHaveLength(4);
  await expect(open()).rejects.toMatchObject({ code: "workspace-terminal-limit" });
  shells[2]!.exit();
  await expect(fifth).resolves.toHaveProperty("terminalId");
  expect(pool.list(user, {})).toMatchObject({ terminals: [ids[0], ids[1], ids[3], expect.anything()] });
});

it("lets another person reclaim a shell while the first person waits for exit", async () => {
  const { pool, shells, user, open, later } = idleShells();
  const other = { ...user, accountId: "second", controllerId: randomUUID() };
  for (const who of [user, other]) await Promise.all(Array.from({ length: 4 }, () => open(who)));
  await later(10 * MINUTE);
  shells[0]!.kill.mockImplementationOnce(() => {});
  const first = open();
  await later(0);
  try {
    expect(shells[0]!.kill).toHaveBeenCalledOnce();
    await expect(open(other)).resolves.toHaveProperty("terminalId");
    expect(pool.list(other, {})).toMatchObject({ terminals: Array(4).fill(expect.anything()) });
  } finally {
    shells[0]!.exit();
    await first;
  }
});

it("keeps each freed host slot for its own simultaneous opener at 32", async () => {
  const { user, open, later, shells } = idleShells();
  const other = { ...user, accountId: "second", controllerId: randomUUID() };
  for (let i = 0; i < 32; i++) await open({ ...(i % 2 ? user : other), workspaceId: randomUUID() });
  await later(10 * MINUTE);
  await Promise.all([open(), open(other)]);
  expect(shells.filter(s => s.kill.mock.calls.length)).toHaveLength(2);
});

it("retains the last 32 idle closures separately for each person across devices", async () => {
  const { pool, user, open, later } = idleShells();
  const other = { ...user, accountId: "second", controllerId: randomUUID() };
  const first = await open();
  const theirs = await open(other);
  await later(240 * MINUTE);
  for (let i = 0; i < 31; i++) await open({ ...user, controllerId: randomUUID() });
  await later(240 * MINUTE);
  expect(pool.list(user, first)).toHaveProperty("output");
  await open();
  await later(240 * MINUTE);
  expect(() => pool.list(user, first)).toThrow();
  expect(pool.list(other, theirs)).toHaveProperty("output");
});

it("at 32 only makes room from the same person's terminals, across workspaces and devices", async () => {
  const { pool, user, open, later } = idleShells();
  const other = { ...user, accountId: "second", controllerId: randomUUID() };
  const theirs = await open(other);
  const mine = await open();
  for (let i = 0; i < 30; ++i) await open({ ...other, workspaceId: randomUUID() });
  await later(10 * MINUTE);
  await expect(open({ ...user, accountId: "third", controllerId: randomUUID() })).rejects.toMatchObject({ code: "host-terminal-limit" });
  await open({ ...user, controllerId: randomUUID() });
  expect(pool.has(theirs.terminalId)).toBe(true);
  expect(pool.has(mine.terminalId)).toBe(false);
});

it.skipIf(process.platform !== "linux")("recognises the full shell and protects its silent foreground and background jobs", async () => {
  const { accountShell } = await import("../account-shell");
  const home = mkdtempSync(join(tmpdir(), "idle-shell-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("SHELL", "/bin/bash");
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  const shell = accountShell(null)(home, { cols: 80, rows: 24 }, () => true);
  onTestFinished(() => shell.kill("SIGKILL"));
  let output = "";
  shell.onData(chunk => { output += chunk; });
  expect(shell.idle).toBeDefined();
  await expect.poll(() => shell.idle!()).toBe(true);
  shell.write("echo $((3*7)); sleep 60\r");
  await expect.poll(() => output).toContain("21\r\n");
  expect(await shell.idle!()).toBe(false);
  shell.write("\x03");
  await expect.poll(() => shell.idle!()).toBe(true);
  shell.write("sleep 60 & echo $((5*7))\r");
  await expect.poll(() => output).toContain("35\r\n");
  expect(await shell.idle!()).toBe(false);
  shell.write("kill $!; wait\r");
  await expect.poll(() => shell.idle!()).toBe(true);
}, 15_000);

it.skipIf(!binary || process.platform !== "linux")("recognises only the inner restricted shell and keeps its background work", async () => {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "idle-limited-"));
  writeFileSync(join(folder, ".git"), "gitdir: private");
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const pty = linuxWorkspaceShell(binary!)(folder, { cols: 80, rows: 24 }, () => true);
  onTestFinished(() => pty.kill("SIGKILL"));
  let printed = "";
  pty.onData(chunk => { printed += chunk; });
  await pty.ready;
  await expect.poll(() => pty.idle!()).toBe(true);
  pty.write("sleep 60 & echo $((2*9))\r");
  await expect.poll(() => printed).toContain("18\r\n");
  expect(await pty.idle!()).toBe(false);
}, 10_000);

it("does not evict a second terminal if space opened while checking the oldest", async () => {
  const { pool, user, open, shells, later } = idleShells();
  const ids = await Promise.all(Array.from({ length: 4 }, () => open()));
  await later(10 * MINUTE);
  let finish!: (idle: boolean) => void;
  shells[0]!.idle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const fifth = open();
  pool.control(user, { operation: "PTY_KILL", params: ids[3]! });
  finish(true);
  await fifth;
  expect(pool.has(ids[0]!.terminalId)).toBe(true);
});

it("does not evict a shell that printed while another candidate was being inspected", async () => {
  const { pool, open, shells, later } = idleShells();
  const ids = await Promise.all(Array.from({ length: 4 }, () => open()));
  await later(10 * MINUTE);
  let finish!: (idle: boolean) => void;
  shells[1]!.idle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const fifth = open();
  await later(0);
  shells[0]!.print("still running");
  finish(true);
  await fifth;
  expect(pool.has(ids[0]!.terminalId)).toBe(true);
  expect(pool.has(ids[1]!.terminalId)).toBe(false);
});

it.skipIf(process.platform !== "linux")("keeps a detached marked program busy even after it has lost the shell as parent", async () => {
  const { spawn } = await import("node:child_process");
  const { shellIdle, terminalMark } = await import("../terminal-activity");
  const { spawnPty } = await import("../host-pty");
  const marker = terminalMark();
  const shell = spawnPty("/bin/bash", ["--noprofile", "--norc", "-i"], { env: marker });
  onTestFinished(() => shell.kill("SIGKILL"));
  const idle = shellIdle(shell.pid, "/bin/bash", marker.ZEROS_TERMINAL);
  await expect.poll(idle).toBe(true);
  const detached = spawn("/bin/sleep", ["60"], { detached: true, env: marker });
  try {
    await once(detached, "spawn");
    expect(await idle()).toBe(false);
  } finally {
    const done = once(detached, "exit");
    detached.kill();
    await done;
  }
  expect(await idle()).toBe(true);
  expect(await shellIdle(shell.pid, "/unknown", marker.ZEROS_TERMINAL)()).toBe(false);
});

it("at both limits only closes one of the four and never closes work to make room", async () => {
  const { pool, user, open, shells, later } = idleShells();
  const elsewhere = await open({ ...user, workspaceId: randomUUID() });
  for (let i = 1; i < 28; i++) await open({ ...user, workspaceId: randomUUID() });
  const here = await Promise.all(Array.from({ length: 4 }, () => open()));
  for (const shell of shells.slice(-4)) shell.idle.mockResolvedValue(false);
  await later(10 * MINUTE);
  await expect(open()).rejects.toMatchObject({ code: "workspace-terminal-limit" });
  shells.at(-1)!.idle.mockResolvedValue(true);
  await later(10 * MINUTE);
  await open();
  expect(pool.has(elsewhere.terminalId)).toBe(true);
  expect(pool.has(here.at(-1)!.terminalId)).toBe(false);
  expect(shells.filter(s => s.kill.mock.calls.length)).toHaveLength(1);
});

it("keeps a closing shell counted and busy until exit even after a replacement times out", async () => {
  const { pool, open, shells, later } = idleShells();
  await Promise.all(Array.from({ length: 4 }, () => open()));
  await later(10 * MINUTE);
  shells[0]!.kill.mockImplementationOnce(() => {});
  const answer = expect(open()).rejects.toMatchObject({ code: "workspace-terminal-limit" });
  await vi.advanceTimersByTimeAsync(3_001);
  await answer;
  expect(pool.activeForUpdate).toBe(true);
  expect(shells).toHaveLength(4);
  shells[0]!.exit();
  expect(pool.activeForUpdate).toBe(false);
});

it("does not reclaim another shell after a pending request loses access", async () => {
  const { user, open, shells, later } = idleShells();
  await Promise.all(Array.from({ length: 4 }, () => open()));
  await later(10 * MINUTE);
  let allowed = true;
  const fifth = open(user, () => allowed);
  allowed = false;
  await expect(fifth).rejects.toThrow("terminal-unavailable");
  expect(shells.some(shell => shell.kill.mock.calls.length)).toBe(false);
});

it.skipIf(process.platform === "win32")("delivers one MiB from a real shell, each line exactly once and in order", async () => {
  const { spawnPty } = await import("../host-pty");
  const { readyShell } = await import("../workspace-shell");
  const pool = new HostTerminals((cwd, size) => readyShell(spawnPty("/bin/bash", ["--noprofile", "--norc", "-c",
    "stty -echo -onlcr; printf ZEROS_READY; read -r line; awk 'BEGIN { for(i=0;i<8192;i++) printf \"%0127d\\n\",i }'; read -r line"],
  { cwd, ...size, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } })));
  onTestFinished(() => pool.stop());
  const user = scope();
  pool.connectionChanged(user.controllerId, true);
  const shell = await pool.open(user, tmpdir(), { cols: 80, rows: 24 }, () => true);
  const read = (after: number) => {
    const page = pool.list(user, { ...shell, after });
    if (!("output" in page)) throw new Error("Missing terminal page");
    return page;
  };
  expect(read(0).output).toBe("");
  pool.control(user, terminalChange({ ...shell, data: "start\r" }));
  const expected = Array.from({ length: 8192 }, (_, i) => String(i).padStart(127, "0") + "\n").join("");
  let received = "";
  for (let i = 0; i < 100 && received.length < expected.length; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    const page = read(received.length);
    expect(page.gap).toBe(false);
    received += page.output;
  }
  expect(received.length).toBe(1024 * 1024);
  expect(received === expected).toBe(true);
  expect(read(received.length).output).toBe("");
}, 15_000);

async function watchedShell(readFirst = true) {
  vi.useFakeTimers();
  let exit!: () => void, print!: (text: string) => void;
  const paused = vi.fn(), resumed = vi.fn(), write = vi.fn();
  const kill = vi.fn(() => exit());
  const pool = new HostTerminals(() => ({
    onExit: cb => { exit = cb; }, onData: cb => { print = cb; }, write, resize() {}, kill, pause: paused, resume: resumed,
  }));
  const user = scope();
  pool.connectionChanged(user.controllerId, true);
  onTestFinished(async () => { vi.useRealTimers(); await pool.stop(); });
  const shell = await pool.open(user, "checkout", { cols: 80, rows: 24 }, () => true);
  const read = (after: number) => pool.list(user, { ...shell, after });
  if (readFirst) read(0);
  print("x".repeat(128 * 1024));
  expect(paused).toHaveBeenCalledOnce();
  return { pool, user, shell, read, exit, print, kill, paused, resumed, write };
}

it.each(["exit", "kill", "stop", "disconnect"])("releases paused terminal output on %s", async end => {
  const { pool, user, shell, kill, exit, resumed } = await watchedShell();
  if (end === "exit") exit();
  if (end === "kill") pool.control(user, { operation: "PTY_KILL", params: shell });
  if (end === "stop") await pool.stop();
  if (end === "disconnect") pool.connectionChanged(user.controllerId, false);
  expect(resumed).toHaveBeenCalledOnce();
  if (end === "kill" || end === "stop") expect(resumed).toHaveBeenCalledBefore(kill);
  vi.advanceTimersByTime(10_000);
  expect(resumed).toHaveBeenCalledOnce();
});

it("takes input while paused and releases a vanished window five seconds after the last answer", async () => {
  const { pool, user, shell, write, paused, resumed, read, print } = await watchedShell();
  pool.control(user, terminalChange({ ...shell, data: "a\x03" }));
  expect(write).toHaveBeenCalledWith("a\x03");
  vi.advanceTimersByTime(4_999);
  expect(resumed).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(resumed).toHaveBeenCalledOnce();
  for (let i = 0; i < 16; i++) print("z".repeat(32_768));
  expect(paused).toHaveBeenCalledOnce();
  expect(read(0)).toMatchObject({ gap: true, next: (128 + 512 - 256 + 32) * 1024 });
});

it("lets the slower of two windows catch up, but releases it when only the fast one still reads", async () => {
  const { read, resumed } = await watchedShell();
  read(0);
  read(0);
  for (const n of [1, 2, 3, 4]) read(n * 32_768);
  expect(resumed).not.toHaveBeenCalled();
  vi.advanceTimersByTime(4_000);
  read(32_768);
  read(128 * 1024);
  vi.advanceTimersByTime(4_999);
  expect(resumed).not.toHaveBeenCalled();
  read(128 * 1024);
  vi.advanceTimersByTime(1);
  expect(resumed).toHaveBeenCalledOnce();
});

it("keeps the shell paused while a full answer waits for transfer credit, then allows five seconds to read again", async () => {
  const { pool, user, shell, resumed } = await watchedShell();
  let sent!: () => void;
  const answer = new Promise<void>(resolve => { sent = resolve; });
  pool.list({ ...user, answer }, { ...shell, after: 0 });
  await vi.advanceTimersByTimeAsync(7000);
  expect(resumed).not.toHaveBeenCalled();
  sent();
  await vi.advanceTimersByTimeAsync(4999);
  expect(resumed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(resumed).toHaveBeenCalledOnce();
});

it("never pauses for a vanished reader again, even when an old paced reply completes after disconnect", async () => {
  const { pool, user, shell, paused, resumed, print, read } = await watchedShell();
  let sent!: () => void;
  const answer = new Promise<void>(resolve => { sent = resolve; });
  pool.list({ ...user, answer }, { ...shell, after: 0 });
  pool.connectionChanged(user.controllerId, false);
  expect(resumed).toHaveBeenCalledOnce();
  pool.connectionChanged(user.controllerId, true);
  sent();
  await vi.advanceTimersByTimeAsync(1);
  for (let i = 0; i < 100; i++) print("x".repeat(32_768));
  expect(paused).toHaveBeenCalledOnce();
  expect(read(0)).toMatchObject({ gap: true });
  expect(paused).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(5_000);
  expect(resumed).toHaveBeenCalledTimes(2);
});

it("does not refresh a reader's deadline when more output arrives or a terminal is listed", async () => {
  const { pool, user, print, resumed } = await watchedShell();
  for (let i = 0; i < 50; i++) {
    pool.list(user, {});
    print("more");
    expect(resumed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
  }
  expect(resumed).toHaveBeenCalledOnce();
});

it("holds startup output until the opening window can ask for its first page, for at most five seconds", async () => {
  const { resumed } = await watchedShell(false);
  vi.advanceTimersByTime(4_999);
  expect(resumed).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(resumed).toHaveBeenCalledOnce();
});

it.skipIf(process.platform !== "linux")("reports a real Linux shell's exit within two seconds while its output is paused", async () => {
  const { spawnPty } = await import("../host-pty");
  const { readyShell } = await import("../workspace-shell");
  let paused = false;
  const pool = new HostTerminals((cwd, size) => {
    const shell = readyShell(spawnPty("/bin/bash", ["--noprofile", "--norc", "-c",
      "stty -echo -onlcr; printf ZEROS_READY; read -r line; head -c 131072 /dev/zero; read -r line; exit"],
    { cwd, ...size, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } }));
    return { ...shell, pause() { shell.pause!(); paused = true; }, resume() { shell.resume!(); paused = false; } };
  });
  onTestFinished(() => pool.stop());
  const user = scope();
  pool.connectionChanged(user.controllerId, true);
  const shell = await pool.open(user, tmpdir(), { cols: 80, rows: 24 }, () => true);
  pool.list(user, { ...shell, after: 0 });
  pool.control(user, terminalChange({ ...shell, data: "start\r" }));
  await expect.poll(() => paused).toBe(true);
  pool.control(user, terminalChange({ ...shell, data: "end\r" }));
  await expect.poll(() => pool.has(shell.terminalId), { timeout: 2_000 }).toBe(false);
  expect(paused).toBe(false);
  expect(pool.usesDirectory(tmpdir())).toBe(false);
});
