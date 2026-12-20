import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { windowsLaunchFile } from "../windows-launch-file";

const hooks = vi.hoisted(() => ({ read: undefined as undefined | (() => void) }));
vi.mock("../../../src/engine/host/windows-profile", () => ({
  localWindowsPath: () => true, assertWindowsStorage: () => {},
}));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  function during<T extends (fd: number, ...args: never[]) => unknown>(fn: T) {
    return (fd: number, ...args: never[]) => {
      if (typeof fd === "number") hooks.read?.();
      return fn(fd, ...args);
    };
  }
  return { ...fs, readFileSync: during(fs.readFileSync), readSync: during(fs.readSync) };
});
afterEach(() => { hooks.read = undefined; vi.unstubAllGlobals(); });

it.each(["grow", "replace"])("rejects an installation key changed during descriptor reads (%s)", action => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "launch-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const id = "a".repeat(64);
  const parent = join(dir, "remote-host-keys");
  mkdirSync(parent);
  const file = join(parent, id + ".launch");
  writeFileSync(file, "sealed");
  const stub = Object.create(process, { platform: { value: "win32" } });
  vi.stubGlobal("process", stub);
  const store = windowsLaunchFile(dir, id, false);
  expect(store.read()).toBe("sealed");
  hooks.read = () => {
    hooks.read = undefined;
    if (action === "replace") renameSync(file, file + ".old");
    writeFileSync(file, "replacement");
  };
  expect(() => store.read()).toThrow();
  expect(hooks.read).toBeUndefined();
});
