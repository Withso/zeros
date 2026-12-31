import { expect, it, vi } from "vitest";

const master = 15 << 24, slave = 16 << 24;
const device = (rdev: number | null) => ({ rdev: rdev ?? 0, isCharacterDevice: () => rdev !== null });

function fixture() {
  const handles = new Map<number, number | null>([[3, master + 1], [4, slave + 1]]);
  const fs = {
    readdirSync: () => Array.from(handles.keys(), String),
    statSync: (path: string) => {
      if (path === "/dev/ptmx") return device(master);
      if (path === "/dev/ttys003" && handles.has(6)) return device(slave + 3);
      throw new Error("no such device");
    },
    fstatSync: (fd: number) => device(handles.get(fd) ?? null),
    closeSync: vi.fn((fd: number) => handles.delete(fd)),
  };
  let exit = () => {};
  const terminal = { fd: 6, ptsName: "/dev/ttys003", onExit: (cb: () => void) => { exit = cb; } };
  function spawn() {
    handles.set(5, master + 2);
    handles.set(6, master + 3);
    handles.set(7, slave + 3);
    handles.set(8, slave + 4);
    return terminal;
  }
  const start = require("../mac-pty-handles.cjs");
  return { fs, handles, terminal, exit: () => exit(), run: (open = spawn) => start(open, fs), spawn };
}

it("closes only the new spare, then the matching slave once after output drains", () => {
  const f = fixture();
  expect(f.run()).toBe(f.terminal);
  expect(f.fs.closeSync.mock.calls).toEqual([[5]]);
  f.handles.set(5, master + 5);
  f.exit();
  f.handles.set(7, slave + 5);
  f.exit();
  expect(f.fs.closeSync.mock.calls).toEqual([[5], [7]]);
});

it.each([
  ["a regular file", null],
  ["a different character device", master + 9],
] as const)("releases handles that reuse numbers from %s during spawn", (_, previous) => {
  const f = fixture();
  f.handles.set(5, previous);
  f.handles.set(7, previous);
  f.run(() => {
    f.handles.delete(5);
    f.handles.delete(7);
    return f.spawn();
  });
  expect(f.fs.closeSync.mock.calls).toEqual([[5]]);
  f.exit();
  expect(f.fs.closeSync.mock.calls).toEqual([[5], [7]]);
});

it("cleans up both masters and the matching slave if native spawn throws", () => {
  const f = fixture();
  expect(() => f.run(() => { f.spawn(); throw new Error("spawn failed"); })).toThrow("spawn failed");
  expect([...f.handles.keys()]).toEqual([3, 4, 8]);
});

it("leaves unverified handles alone and still returns the terminal", () => {
  const f = fixture();
  f.fs.readdirSync = () => { throw new Error("no directory"); };
  expect(f.run()).toBe(f.terminal);
  expect(f.fs.closeSync).not.toHaveBeenCalled();
  const g = fixture();
  const stat = g.fs.fstatSync;
  g.fs.fstatSync = fd => {
    if (fd > 4) throw new Error("no stat");
    return stat(fd);
  };
  expect(g.run()).toBe(g.terminal);
  g.exit();
  expect(g.fs.closeSync).not.toHaveBeenCalled();
});

it("does not guess when two new handles point to the same slave", () => {
  const f = fixture();
  f.run(() => {
    const terminal = f.spawn();
    f.handles.set(9, slave + 3);
    return terminal;
  });
  f.exit();
  expect(f.fs.closeSync.mock.calls).toEqual([[5]]);
});
