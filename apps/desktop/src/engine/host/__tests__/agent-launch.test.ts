import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { agentCli } from "../agent-cli";
import { npmShimScript, parseShebang } from "../agent-launch";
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
    expect(npmShimScript('"%dp0%\\node_modules\\..\\..\\evil.js"')).toBeNull();
    expect(npmShimScript('"%dp0%\\elsewhere\\codex.js"')).toBeNull();
    expect(npmShimScript("@ECHO off")).toBeNull();
  });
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
    chmodSync(cli, 0o775);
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
});
