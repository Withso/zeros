import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { READY_COPY_SECRET_PATHS, READY_COPY_SECRET_SEARCH_COMMAND, readyCopyDiskLines, readyCopySecretLocation } from "./ready-copies.js";

const value = "npm_fixture_secret_d1a0";

it("shows where a secret was left, withholding any name that is or holds part of one", () => {
  expect(readyCopySecretLocation("/home/user/withso/zeros/.npmrc\n", [value])).toBe("/home/user/withso/zeros/.npmrc");
  expect(readyCopySecretLocation(`/root/${value}/config`, [value])).toBe("/root/… (a name there contains a build secret)");
  // A name cut short still holds part of the value.
  expect(readyCopySecretLocation(`/tmp/${value.slice(0, 9)}`, [value])).toBe("/tmp/… (a name there contains a build secret)");
  expect(readyCopySecretLocation(`/etc/x${value}y.conf`, [value])).toBe("/etc/… (a name there contains a build secret)");
  expect(readyCopySecretLocation("relative/path", [value])).toBe("a file whose name cannot be shown");
  expect(readyCopySecretLocation("/tmp/bad\u0007name", [value])).toBe("a file whose name cannot be shown");
  // A newline in a name ends the printed line: only the first line is ever read.
  expect(readyCopySecretLocation(`/tmp/first\n${value}`, [value])).toBe("/tmp/first");
});

it("searches every place a setup can write that a fork keeps, as one command taking its patterns on standard input", () => {
  expect([...READY_COPY_SECRET_PATHS]).toEqual(["/home/user", "/tmp", "/etc", "/usr/local", "/opt", "/srv", "/root", "/var"]);
  expect(READY_COPY_SECRET_SEARCH_COMMAND).toMatch(/^sudo -n bash -c '[\s\S]*'$/);
  for (const part of ["LC_ALL=C", "mktemp -p /dev/shm", "xargs -0 -r -P", "grep -lsIF -f", ".git/objects", "du -sxb"])
    expect(READY_COPY_SECRET_SEARCH_COMMAND).toContain(part);
});

describe("the disk a build's second start must find again", () => {
  const mark = "0b9f5a52-8f6e-4a57-9a55-3b7f6f1f2c11", line = new RegExp(`^zeros-disk ${mark} [0-9a-f]{64} [0-9a-f]{64}\\n$`);
  let root = "", home = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ready-copy-disk-")); home = join(root, "it's home");
    for (const folder of [".cache/ms-playwright/chromium", ".cache/pnpm", ".ascii", "app/.git", "app/node_modules"]) mkdirSync(join(home, folder), { recursive: true });
    mkdirSync(join(root, "usr"));
    write(".cache/ms-playwright/chromium/chrome 1", "browser"); write(".cache/pnpm/metadata", "cache"); write(".ascii/playbook.json", "{}"); write("app/.git/index", "index");
    write("app/node_modules/a.js", "a"); symlinkSync("a.js", join(home, "app/node_modules/link")); writeFileSync(join(root, "usr", "libnss3.so"), "library");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, content: string) => writeFileSync(join(home, path), content);
  /** The command as the machine's shell runs it, with its own places and a `sudo` that only drops its option, or refuses. */
  const read = (marks?: string, sudo = true) => execFileSync("bash", ["-c", [`sudo() { ${sudo ? 'shift; "$@"' : "return 1"}; }`,
    ...readyCopyDiskLines(marks, home, [join(root, "usr"), join(root, "not there")])].join("\n")], { encoding: "utf8" });

  it.each<[string, () => void]>([
    ["a shorter file", () => write("app/node_modules/a.js", "")],
    ["a missing browser", () => rmSync(join(home, ".cache/ms-playwright/chromium/chrome 1"))],
    ["a link to something else", () => { rmSync(join(home, "app/node_modules/link")); symlinkSync("b.js", join(home, "app/node_modules/link")); }],
    ["a missing Git index", () => rmSync(join(home, "app/.git/index"))],
    ["a missing system package", () => rmSync(join(root, "usr", "libnss3.so"))],
    ["a missing mark", () => rmSync(join(home, ".local/share/zeros/build-saved"))],
  ])("reads differently with %s", (_name, lose) => {
    const before = read(mark);
    expect(before).toMatch(line);
    expect(read()).toBe(before);
    lose();
    expect(read()).not.toBe(before);
  });

  it("reads the same after what Boat itself changes or leaves out at a start", () => {
    const before = read(mark);
    write(".ascii/playbook.json", '{"files":["a"]}'); write("app/.git/index", "index refreshed"); rmSync(join(home, ".cache/pnpm"), { recursive: true });
    expect(read()).toBe(before);
  });

  it("proves nothing when a place could not be read", () => {
    expect(read(mark, false)).not.toMatch(/^zeros-disk [0-9a-f-]{36} [0-9a-f]{64} [0-9a-f]{64}$/m);
  });
});
