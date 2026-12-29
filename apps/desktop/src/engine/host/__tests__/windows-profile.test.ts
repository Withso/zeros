import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { readHostLedgerId } from "../host-db";
import { hostProfileLayout } from "../profile";
import { openHostProfile } from "../start";
import { inspectWindowsFile, assertWindowsStorage, createPrivateWindowsProfile, localWindowsPath, windowsStorageCheck } from "../windows-profile";

test("an asynchronous inspection covers only the same file in the same folder", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "inspect-"))), file = path.join(root, "marker");
  try {
    writeFileSync(file, "old");
    const checked = await inspectWindowsFile(root, file, new AbortController().signal, async () => {});
    expect(() => checked(root, [file])).not.toThrow();
    expect(() => checked(root, [file + ".other"])).toThrow();
    rmSync(file);
    writeFileSync(file, "new");
    expect(() => checked(root, [file])).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("accepts only ordinary absolute drive paths for Windows profile storage", () => {
  expect(localWindowsPath("C:\\Users\\Test User\\O'Brien [a]")).toBe(true);
  for (const name of ["", "x", "C:foo", "C:\\", "//share/name", "\\\\?\\C:\\x", "C:\\x:stream",
    "C:\\x\\..\\y", "C:\\abc.\\x", "C:\\abc ", "C:\\con", "C:\\AUX.txt", "C:\\ab*"]) {
    expect(localWindowsPath(name), name).toBe(false);
  }
});

test("inspects each storage entry once per process until its identity changes", () => {
  const identities = new Map([["C:\\p", "1"], ["C:\\p\\a", "2"], ["C:\\p\\b", "3"]]);
  const spawns: string[][] = [];
  let refuse = false, during: (() => void) | undefined;
  const check = windowsStorageCheck({
    inspect(root, children) {
      spawns.push([root, ...children]);
      during?.();
      if (refuse) throw new Error("not private");
    },
    // NTFS names are case-insensitive: another spelling is the same file.
    identity: file => [...identities].find(([name]) => name.toLowerCase() === file.toLowerCase())?.[1] ?? null,
  });
  for (let i = 0; i < 50; i++) check("C:\\p", ["C:\\p\\a"]);
  // A path spelled in another case is the same entry; a new child is inspected alone, with the root.
  check("c:\\P", ["C:\\P\\A"]);
  check("C:\\p", ["C:\\p\\a", "C:\\p\\b"]);
  check("C:\\p", ["C:\\p\\b"]);
  check("C:\\p", []);
  expect(spawns).toEqual([["C:\\p", "C:\\p\\a"], ["C:\\p", "C:\\p\\b"]]);
  // A replaced, recreated or re-permissioned entry has another identity and is inspected again.
  identities.set("C:\\p\\a", "2'");
  check("C:\\p", ["C:\\p\\a", "C:\\p\\b"]);
  expect(spawns.at(-1)).toEqual(["C:\\p", "C:\\p\\a"]);
  identities.set("C:\\p", "1'");
  check("C:\\p", ["C:\\p\\a"]);
  expect(spawns).toHaveLength(4);
  // A refusal is never remembered.
  identities.set("C:\\p", "1''");
  refuse = true;
  expect(() => check("C:\\p", [])).toThrow("not private");
  expect(() => check("C:\\p", [])).toThrow("not private");
  refuse = false;
  expect(spawns).toHaveLength(6);
  // Nor is a pass whose entry changed while it was inspected, or one whose identity cannot be read.
  during = () => identities.set("C:\\p", "changed");
  check("C:\\p", []);
  during = undefined;
  check("C:\\p", []);
  check("C:\\p", []);
  identities.delete("C:\\p\\b");
  check("C:\\p", ["C:\\p\\b"]);
  check("C:\\p", ["C:\\p\\b"]);
  expect(spawns).toHaveLength(10);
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
  test("checks a root again once its access list changes in the same process", () => {
    const root = folder();
    createPrivateWindowsProfile(root);
    for (let i = 0; i < 20; i++) assertWindowsStorage(root, []);
    execFileSync(path.join(process.env.SystemRoot!, "System32", "icacls.exe"), [root, "/grant", "*S-1-1-0:(R)"], { stdio: "ignore" });
    expect(() => assertWindowsStorage(root, [])).toThrow();
  }, 30_000);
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
