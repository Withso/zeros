import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REPOSITORY_SETUP_MAX_BYTES } from "@zeros/protocol/cloud-v2-relay";
import { READY_COPY_SECRET_PATHS, READY_COPY_SECRET_SEARCH_COMMAND, readyCopyDiskLines, readyCopySecretLocation, readyCopySetupScriptCommand } from "./ready-copies.js";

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

describe("a repository's setup script file in a build", () => {
  let root = "", checkout = "";
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { cwd: checkout, encoding: "utf8" }).trim();
  const commit = (path: string, content: string | Buffer) => {
    mkdirSync(join(checkout, path, ".."), { recursive: true }); writeFileSync(join(checkout, path), content);
    git("add", "-A"); git("commit", "-qm", "Change"); return git("rev-parse", "HEAD");
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ready-copy-script-")); checkout = join(root, "it's an app"); mkdirSync(checkout); mkdirSync(join(root, "tmp")); mkdirSync(join(root, "home"));
    git("init", "-q");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  /** The command as the machine's shell runs it, its standard input as execLong gives it. */
  const run = (path: string, at: string, secrets?: Record<string, string>) => {
    const input = secrets && Object.entries(secrets).map(([name, secret]) => `${name}=${Buffer.from(secret).toString("base64")}\n`).join("");
    const { status, stdout } = spawnSync("bash", ["-c", readyCopySetupScriptCommand(checkout, path, at, !!secrets)],
      { encoding: "utf8", input: input ?? "", env: { PATH: process.env.PATH, HOME: join(root, "home"), TMPDIR: join(root, "tmp") } });
    return { status, stdout };
  };

  it("runs the committed file in the checkout, as a workspace does, with the build's secrets and no input", () => {
    const path = "scripts/set up's.sh";
    const at = commit(path, 'echo "$PWD|$0|$TOKEN|$(cat)|$(compgen -v zeros)$(compgen -A function zeros)"\nexit 7\n');
    writeFileSync(join(checkout, path), "echo changed\n");
    expect(run(path, at, { TOKEN: "two words" })).toEqual({ status: 7, stdout: `${checkout}|${checkout}/${path}|two words||\n` });
    expect(run(path, at)).toMatchObject({ status: 7, stdout: `${checkout}|${checkout}/${path}|||\n` });
    expect(readdirSync(join(root, "tmp"))).toEqual([]);
  });

  it("takes a file as large as a workspace takes, and no larger", () => {
    const sized = (bytes: number) => commit("setup.sh", `echo ran\n${"#".repeat(bytes - 9)}`);
    expect(run("setup.sh", sized(REPOSITORY_SETUP_MAX_BYTES))).toEqual({ status: 0, stdout: "ran\n" });
    expect(run("setup.sh", sized(REPOSITORY_SETUP_MAX_BYTES + 1))).toMatchObject({ status: 1 });
  });

  it.each<[string, () => string]>([
    ["is missing", () => commit("other.sh", "echo ran\n")],
    ["is a link", () => { symlinkSync("real.sh", join(checkout, "setup.sh")); return commit("real.sh", "echo ran\n"); }],
    ["is a folder", () => commit("setup.sh/real.sh", "echo ran\n")],
    ["is empty", () => commit("setup.sh", "")],
    ["has a zero byte", () => commit("setup.sh", "echo ran\n\0")],
    ["is no UTF-8", () => commit("setup.sh", Buffer.from([...Buffer.from("echo ran\n"), 0xff]))],
  ])("runs nothing and says so when the file %s", (_name, make) => {
    const at = make();
    expect(run("setup.sh", at, { TOKEN: "synthetic" })).toEqual({ status: 1, stdout: "The setup script setup.sh is not a text file of at most 64 KB in the repository.\n" });
    expect(readdirSync(join(root, "tmp"))).toEqual([]);
  });
});
