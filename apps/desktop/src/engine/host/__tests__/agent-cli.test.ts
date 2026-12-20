import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { agentCli, hostDoctor, trustedExecutable } from "../agent-cli";
import { groupWriteIsPrivate, type PrivateGroupSource } from "../private-group";

function harness() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "agents-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const lines: string[] = [];
  const options = { home, out: (s: string) => lines.push(s), interactive: true };
  return { options, bin, lines };
}

it("reports host prerequisites without installing or starting anything", async () => {
  const { options, lines } = harness();
  expect(await hostDoctor(["--json"], options)).toBe(0);
  expect(JSON.parse(lines[0]!)).toMatchObject({ platform: process.platform, arch: process.arch });
  expect(lines.join("")).not.toContain(options.home);
});

it.skipIf(process.platform === "win32")("lists known binaries without executing them and uses only an interactive, fixed login command", async () => {
  const { options, bin, lines } = harness();
  vi.stubEnv("OPENAI_API_KEY", "ambient");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  writeFileSync(join(bin,"codex"), '#!/bin/sh\ntest -z "$OPENAI_API_KEY" && test "$*" = "login" && test "$PWD" != "$HOME" && echo ok > "$HOME/ran"', {mode:0o700});
  expect(await agentCli(["list","--json"], options)).toBe(0);
  expect(JSON.parse(lines[0]!)).toContainEqual({ provider: "codex", installed: true });
  expect(lines.join("")).not.toContain(options.home);
  for (const args of [["login","constructor"],["login","codex","--help"],["login","../codex"]])
    expect(await agentCli(args,options)).toBe(2);
  expect(await agentCli(["login","codex"],{...options,interactive:false})).not.toBe(0);
  const { existsSync } = await import("node:fs");
  expect(existsSync(join(options.home,"ran"))).toBe(false);
  expect(await agentCli(["login","codex"],options)).toBe(0);
  expect(existsSync(join(options.home,"ran"))).toBe(true);
});

it.skipIf(process.platform === "win32")("leaves the Antigravity install unchanged on version check and login", async () => {
  const { options, bin } = harness();
  writeFileSync(join(bin, "agy"), `#!/bin/sh
    test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true || exit 3
    test "$1" = "--version" && { echo "1.5.23"; exit 0; }
    echo "$*" > "$HOME/argv"
  `, { mode: 0o700 });
  expect(await agentCli(["login", "antigravity"], options)).toBe(0);
  expect(readFileSync(join(options.home, "argv"), "utf8").trim()).toBe("acp --login");
});

it.skipIf(process.platform === "win32")("signs in to OpenCode without starting its background service", async () => {
  const { options, bin } = harness();
  writeFileSync(join(bin,"opencode"), '#!/bin/sh\ntest "$1" = "--version" && { echo "opencode v2.4.4"; exit 0; }\necho "$*" > "$HOME/argv"', {mode:0o700});
  expect(await agentCli(["login","opencode"],options)).toBe(0);
  expect(readFileSync(join(options.home,"argv"),"utf8").trim()).toBe("auth login --standalone");
});

it.skipIf(process.platform === "win32")("rejects a shared writable provider and redacts status details", async () => {
  const { options, bin, lines } = harness();
  const file = join(bin,"claude");
  writeFileSync(file,'#!/bin/sh\necho \'{"loggedIn":true,"account":"not for the console"}\'',{mode:0o700});
  expect(await agentCli(["status","claude"],options)).toBe(0);
  expect(lines).toEqual(["claude signed-in"]);
  const { chmodSync } = await import("node:fs");
  chmodSync(file,0o777);
  expect(await agentCli(["status","claude"],options)).not.toBe(0);
});

it("limits Windows Git discovery to local, absolute program and user installation directories", async () => {
  const { windowsGitDirs } = await import("../agent-cli");
  const dirs = windowsGitDirs("D:\\home", {
    ProgramFiles: "C:\\Program Files", ProgramW6432: "C:\\Program Files",
    "ProgramFiles(x86)": "D:\\Program Files (x86)", PATH: "C:\\shared",
  });
  expect(dirs).toContain("C:\\Program Files\\Git\\cmd");
  expect(dirs).toContain("D:\\Program Files (x86)\\Git\\cmd");
  expect(dirs).toContain("D:\\home\\AppData\\Local\\Programs\\Git\\cmd");
  expect(new Set(dirs).size).toBe(dirs.length);
  expect(windowsGitDirs("D:\\home", {
    ProgramFiles: "..\\relative", ProgramW6432: "\\\\server\\share",
    "ProgramFiles(x86)": "C:\\dynamic\\..\\bin", PATH: "C:\\shared",
  })).toEqual(["D:\\home\\AppData\\Local\\Programs\\Git\\cmd"]);
});

it.runIf(process.platform === "win32")("recognizes Git for Windows in Program Files without running it", async () => {
  const { options, lines } = harness();
  const programs = join(options.home, "Program Files");
  const git = join(programs, "Git", "cmd");
  mkdirSync(git, { recursive: true });
  writeFileSync(join(git, "git.exe"), "not executable");
  for (const name of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"]) vi.stubEnv(name, programs);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(await hostDoctor(["--json"], options)).toBe(0);
  expect(JSON.parse(lines[0]!)).toMatchObject({ git: true });
});

describe.skipIf(process.platform === "win32")("a trusted CLI location", () => {
  /** A CLI in a folder this account owns, its folders and file made under `umask`. */
  function installed(umask: number) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "trusted-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, "lib", "bin");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "claude");
    writeFileSync(file, "#!/bin/sh\n");
    for (const path of [root, join(root, "lib"), dir]) chmodSync(path, 0o777 & ~umask);
    chmodSync(file, 0o777 & ~umask);
    return file;
  }
  /**
   * Linux group facts for the group the CLI's files got, as the account's
   * primary group alone or with another member. Injected, so it runs on macOS
   * too, where new files take their folder's group (usually the shared `staff`).
   */
  const source = (file: string, members: string): PrivateGroupSource => {
    const gid = statSync(file).gid;
    return {
      platform: "linux", uid: process.getuid!(), gid, user: "ada",
      getent: database => database === "group" ? `ada:x:${gid}:${members}\n` : `ada:x:${process.getuid!()}:${gid}::/home/ada:/bin/sh\n`,
    };
  };

  it("accepts folders made under umask 022", async () => {
    expect(await trustedExecutable(installed(0o022), "claude", () => false)).toBe(true);
  });

  it("accepts group-writable folders under umask 002 when the group is this account's own", async () => {
    const file = installed(0o002);
    const own = source(file, "");
    expect(await trustedExecutable(file, "claude", stat => groupWriteIsPrivate(stat, own))).toBe(true);
    // Other-writable is never accepted.
    chmodSync(file, 0o777);
    expect(await trustedExecutable(file, "claude", stat => groupWriteIsPrivate(stat, own))).toBe(false);
  });

  // macOS only: the folders need the real admin group, as Homebrew leaves them. Run by an admin account.
  it.runIf(process.platform === "darwin")("accepts folders writable by macOS admin, as Homebrew's are, and not by staff", async () => {
    const file = installed(0o002), root = join(file, "..", "..", "..");
    execFileSync("chgrp", ["-R", "staff", root]);
    expect(await trustedExecutable(file, "claude")).toBe(false);
    execFileSync("chgrp", ["-R", "admin", root]);
    expect(await trustedExecutable(file, "claude")).toBe(true);
  });

  it("refuses group-writable folders when the group has another member", async () => {
    const file = installed(0o002);
    expect(await trustedExecutable(file, "claude", stat => groupWriteIsPrivate(stat, source(file, "ada,mallory")))).toBe(false);
  });
});
