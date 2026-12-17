import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { readHostLedgerId } from "../host-db";
import { hostProfileLayout } from "../profile";
import { openHostProfile } from "../start";
import { createPrivateWindowsProfile, localWindowsPath } from "../windows-profile";

test("accepts only ordinary absolute drive paths for Windows profile storage", () => {
  expect(localWindowsPath("C:\\Users\\Test User\\O'Brien [a]")).toBe(true);
  for (const name of ["", "x", "C:foo", "C:\\", "//share/name", "\\\\?\\C:\\x", "C:\\x:stream",
    "C:\\x\\..\\y", "C:\\abc.\\x", "C:\\abc ", "C:\\con", "C:\\AUX.txt", "C:\\ab*"]) {
    expect(localWindowsPath(name), name).toBe(false);
  }
});

describe.runIf(process.platform === "win32")("private Windows host storage", () => {
  const folders: string[] = [];
  function folder() {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "hp-")));
    folders.push(base);
    return path.join(base, "test [host]'s profile");
  }
  afterEach(() => {
    for (const base of folders.splice(0)) rmSync(base, { recursive: true, force: true });
  });
  test("creates exclusively and reopens the same ledger without leaving a lock", () => {
    const root = folder();
    createPrivateWindowsProfile(root);
    expect(() => createPrivateWindowsProfile(root)).toThrow();
    const first = openHostProfile({ root });
    let ledger;
    try {
      ledger = readHostLedgerId(first.hostDb);
      expect(ledger).toBeTruthy();
      expect(() => openHostProfile({ root })).toThrow();
    } finally { first.release(); }
    expect(existsSync(hostProfileLayout(root).lockFile)).toBe(false);
    const next = openHostProfile({ root });
    try { expect(readHostLedgerId(next.hostDb)).toBe(ledger); } finally { next.release(); }
  }, 60_000);
  test("will not create or take over a missing or inherited root", () => {
    const root = folder();
    expect(() => openHostProfile({ root })).toThrow();
    expect(existsSync(root)).toBe(false);
    mkdirSync(root);
    expect(() => openHostProfile({ root })).toThrow();
    expect(existsSync(path.join(root, "runtime"))).toBe(false);
  }, 30_000);
  test.each(["root", "child", "junction", "hardlink"])("refuses an unsafe %s before ownership", kind => {
    const root = folder();
    createPrivateWindowsProfile(root);
    const { dataDir, runtimeDir } = hostProfileLayout(root);
    if (kind === "junction") symlinkSync(path.dirname(root), dataDir, "junction");
    else {
      mkdirSync(dataDir);
      if (kind === "hardlink") {
        const file = path.join(root, "other");
        writeFileSync(file, "");
        linkSync(file, path.join(dataDir, "host.db"));
      } else {
        execFileSync(path.join(process.env.SystemRoot!, "System32", "icacls.exe"),
          [kind === "root" ? root : dataDir, "/grant", "*S-1-1-0:(R)"], { stdio: "ignore" });
      }
    }
    expect(() => openHostProfile({ root })).toThrow();
    expect(existsSync(runtimeDir)).toBe(false);
  }, 30_000);
});
