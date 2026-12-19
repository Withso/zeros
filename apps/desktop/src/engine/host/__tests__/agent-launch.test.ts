import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { agentCli } from "../agent-cli";
import { platformRuntimeTarget } from "../../agents/adapters/codex/binary-resolver";
import { npmShimScript, parseShebang, windowsNpmShimTarget } from "../agent-launch";
import { internalHostRuntimeFile } from "../../../../../../scripts/internal-host-runtimes.mjs";
import { hostAgentSettingsFile, readHostAgentSettings, setHostAgentExecutable } from "../agent-settings";

const posix = process.platform !== "win32";

function home() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zeros-agent-launch-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("what a found CLI runs", () => {
  it("reads only an absolute interpreter with at most one argument", () => {
    expect(parseShebang("#!/usr/bin/env node\nrequire('x')")).toEqual({ interpreter: "/usr/bin/env", arg: "node" });
    expect(parseShebang("#!/bin/bash\r\nexec x")).toEqual({ interpreter: "/bin/bash" });
    expect(parseShebang("#! /usr/bin/env  node ")).toEqual({ interpreter: "/usr/bin/env", arg: "node" });
    for (const head of ["\x7fELF", "#!node", "#!/usr/bin/env -S node --flag", ""]) expect(parseShebang(head), head).toBeNull();
  });

  it("follows a Windows npm shim only to a script inside its own node_modules", () => {
    const shim = '@ECHO off\r\nGOTO start\r\n:start\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
    expect(npmShimScript(shim)).toBe("node_modules\\@openai\\codex\\bin\\codex.js");
    expect(npmShimScript(NPM_CODEX_SHIM)).toBe("node_modules\\@openai\\codex\\bin\\codex.js");
    expect(npmShimScript('"%dp0%\\node_modules\\..\\..\\evil.js"')).toBeNull();
    expect(npmShimScript('"%dp0%\\elsewhere\\codex.js"')).toBeNull();
    expect(npmShimScript("@ECHO off")).toBeNull();
  });
});

// npm's own .cmd shim for a global `npm install -g @openai/codex`, as cmd-shim writes it.
const NPM_CODEX_SHIM = [
  "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*', "",
].join("\r\n");

it.runIf(process.platform === "win32")("follows a real npm Codex shim on Windows to the native codex.exe it would start", async () => {
  const dir = home();
  const npm = join(dir, "AppData", "Roaming", "npm");
  const wrapper = join(npm, "node_modules", "@openai", "codex");
  const target = platformRuntimeTarget()!;
  const platform = join(wrapper, "node_modules", ...target.packageName.split("/"));
  const native = join(platform, "vendor", target.triple, "bin", "codex.exe");
  mkdirSync(join(wrapper, "bin"), { recursive: true });
  mkdirSync(dirname(native), { recursive: true });
  writeFileSync(join(npm, "codex.cmd"), NPM_CODEX_SHIM);
  writeFileSync(join(wrapper, "package.json"), JSON.stringify({ name: "@openai/codex", bin: { codex: "bin/codex.js" } }));
  writeFileSync(join(wrapper, "bin", "codex.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(platform, "package.json"), JSON.stringify({ name: target.packageName }));
  writeFileSync(native, "MZ");
  expect(await windowsNpmShimTarget(dir, "codex", "codex")).toBe(realpathSync.native(native));
  // Only Codex's own package is followed, and only to a binary that is there.
  expect(await windowsNpmShimTarget(dir, "codex", "claude")).toBeNull();
  rmSync(native);
  expect(await windowsNpmShimTarget(dir, "codex", "codex")).toBeNull();
  writeFileSync(native, "MZ");
  writeFileSync(join(wrapper, "package.json"), JSON.stringify({ name: "codex-lookalike" }));
  expect(await windowsNpmShimTarget(dir, "codex", "codex")).toBeNull();
});

it("names packaged runtimes as the host's Windows trust check expects", () => {
  expect(["claude", "codex"].map(name => internalHostRuntimeFile(name as "claude", "win32"))).toEqual(["claude.exe", "codex.exe"]);
  expect(internalHostRuntimeFile("codex", "linux")).toBe("codex");
  expect(() => internalHostRuntimeFile("node" as "codex")).toThrow();
});

describe.runIf(posix)("the host owner's chosen CLI", () => {
  it("saves a trusted absolute executable privately, and clears it", async () => {
    const dir = home();
    const io = (lines: string[]) => ({ home: dir, out: (line: string) => lines.push(line), interactive: false });
    const cli = join(dir, "claude");
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
    const lines: string[] = [];
    expect(await agentCli(["use", "claude", cli], io(lines))).toBe(0);
    expect(await readHostAgentSettings(dir)).toEqual({ version: 1, executables: { claude: cli } });
    expect(statSync(hostAgentSettingsFile(dir)).mode & 0o777).toBe(0o600);
    expect(lines.join("\n")).not.toContain(dir);

    for (const args of [["use", "claude", "relative/claude"], ["use", "claude", join(dir, "missing")], ["use", "cursor", cli], ["use", "nobody", cli]])
      expect(await agentCli(args, io([])), args.join(" ")).toBe(2);
    chmodSync(cli, 0o757);
    expect(await agentCli(["use", "codex", cli], io([]))).toBe(2);
    expect(await agentCli(["use", "claude", "--clear"], io([]))).toBe(0);
    expect(await readHostAgentSettings(dir)).toEqual({ version: 1, executables: {} });
  });

  it("refuses settings someone else could have written, and anything outside the format", async () => {
    const dir = home();
    expect(await readHostAgentSettings(dir)).toEqual({ version: 1, executables: {} });
    await setHostAgentExecutable(dir, "codex", "/usr/local/bin/codex");
    const file = hostAgentSettingsFile(dir);
    chmodSync(file, 0o664);
    await expect(readHostAgentSettings(dir)).rejects.toThrow("not private");
    chmodSync(file, 0o600);
    writeFileSync(file, JSON.stringify({ version: 1, executables: { codex: "codex" } }));
    await expect(readHostAgentSettings(dir)).rejects.toThrow();
    writeFileSync(file, JSON.stringify({ version: 1, executables: {}, controller: "x" }));
    await expect(readHostAgentSettings(dir)).rejects.toThrow();
  });

  it("reads the settings file it checked: never through a link, never from a folder others can change", async () => {
    const dir = home();
    await setHostAgentExecutable(dir, "codex", "/usr/local/bin/codex");
    const file = hostAgentSettingsFile(dir);
    // A private file elsewhere, linked into place, is refused rather than followed.
    const elsewhere = join(dir, "elsewhere.json");
    renameSync(file, elsewhere);
    symlinkSync(elsewhere, file);
    await expect(readHostAgentSettings(dir)).rejects.toThrow("not private");
    rmSync(file);
    // A pipe opens without waiting for a writer, and is refused as not a regular file.
    execFileSync("mkfifo", [file]);
    await expect(readHostAgentSettings(dir)).rejects.toThrow("not private");
    rmSync(file, { force: true });
    // A folder others could change: no file means no choices; a file in it is refused.
    chmodSync(dirname(file), 0o777);
    expect(await readHostAgentSettings(dir)).toEqual({ version: 1, executables: {} });
    renameSync(elsewhere, file);
    await expect(readHostAgentSettings(dir)).rejects.toThrow("not private");
    chmodSync(dirname(file), 0o700);
    expect(await readHostAgentSettings(dir)).toEqual({ version: 1, executables: { codex: "/usr/local/bin/codex" } });
    writeFileSync(file, " ".repeat(64 * 1024 + 1));
    await expect(readHostAgentSettings(dir)).rejects.toThrow("too large");
  });
});
