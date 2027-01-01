import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
  /** The command as the machine's shell runs it, with its own home and a `sudo` that only drops its option, or refuses. */
  const read = (home: string, mark?: string, sudo = true) => execFileSync("bash",
    ["-c", [`sudo() { ${sudo ? 'shift; "$@"' : "return 1"}; }`, ...readyCopyDiskLines(mark, home, [home, `${home}/../usr`])].join("\n")], { encoding: "utf8" });
  const line = /^zeros-disk 0b9f5a52-8f6e-4a57-9a55-3b7f6f1f2c11 [0-9a-f]{64}\n$/;

  it("reads the same until a file, its size, a link or the mark differs", () => {
    const root = mkdtempSync(join(tmpdir(), "ready-copy-disk-")), home = join(root, "it's home"), mark = "0b9f5a52-8f6e-4a57-9a55-3b7f6f1f2c11";
    try {
      mkdirSync(join(home, ".cache"), { recursive: true });
      mkdirSync(join(root, "usr"));
      writeFileSync(join(home, ".cache", "browser 1"), "chromium");
      symlinkSync("browser 1", join(home, ".cache", "link"));
      const first = read(home, mark);
      expect(first).toMatch(line);
      expect(read(home)).toBe(first);
      const differs = (change: () => void, back: () => void) => { change(); expect(read(home)).not.toBe(first); back(); expect(read(home)).toBe(first); };
      differs(() => writeFileSync(join(home, ".cache", "browser 1"), "chrom"), () => writeFileSync(join(home, ".cache", "browser 1"), "chromium"));
      differs(() => rmSync(join(home, ".cache", "browser 1")), () => writeFileSync(join(home, ".cache", "browser 1"), "chromium"));
      differs(() => { rmSync(join(home, ".cache", "link")); symlinkSync("elsewhere", join(home, ".cache", "link")); },
        () => { rmSync(join(home, ".cache", "link")); symlinkSync("browser 1", join(home, ".cache", "link")); });
      differs(() => writeFileSync(join(root, "usr", "libnss3.so"), "library"), () => rmSync(join(root, "usr", "libnss3.so")));
      rmSync(join(home, ".local", "share", "zeros", "build-saved"));
      expect(read(home)).not.toMatch(line);
      // A home that could not be read proves nothing, also when it reads the same twice.
      expect(read(home, mark, false)).toBe(`zeros-disk ${mark} unread\n`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
