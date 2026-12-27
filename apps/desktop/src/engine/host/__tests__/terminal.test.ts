import { randomUUID } from "node:crypto";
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
