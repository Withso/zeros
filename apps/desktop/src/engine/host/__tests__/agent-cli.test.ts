import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import { agentCli, hostDoctor } from "../agent-cli";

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
