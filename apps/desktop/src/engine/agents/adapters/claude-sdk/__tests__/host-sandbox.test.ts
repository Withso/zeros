import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  INSTRUCTION_FILE_MAX_BYTES, claudeHostDenyRules, claudeHostInstructions, claudeHostSandbox, claudeRunsOutsideSandbox, claudeSandboxStatusFromJson,
} from "../host-sandbox";

/** A local path as Claude Code's permission rules name it. */
const rulePath = (file: string) => process.platform === "win32"
  ? `/${file.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)}`
  : `/${file}`;

/** `claude sandbox status` from Claude Code 2.1.341 on macOS 26 (Mac 1), with the host's settings. */
const MAC_STATUS = '{"statusVersion":3,"available":false,"installed":false,"policyLocked":false,"reasons":["Windows sandbox install is only available on native Windows."],"supported":true,"enabled":true,"enabledSource":"settings","unavailableReason":null,"strictMode":true,"strictModeSource":"settings","filesystemPolicy":"strict","autoAllowBashIfSandboxed":false,"autoAllowBashIfSandboxedSource":"default"}';
/** The same on Linux without bubblewrap or socat. */
const LINUX_MISSING = '{"statusVersion":3,"available":false,"installed":false,"policyLocked":false,"reasons":["Windows sandbox install is only available on native Windows."],"supported":true,"enabled":false,"enabledSource":"policy","unavailableReason":"sandbox is enabled but dependencies are missing: bubblewrap (bwrap) not installed, socat not installed","strictMode":false,"strictModeSource":"off","filesystemPolicy":"strict","autoAllowBashIfSandboxed":false,"autoAllowBashIfSandboxedSource":"default"}';

let root: string;
let profile: string;
let checkout: string;
let repo: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-host-sandbox-")));
  profile = path.join(root, "profile");
  repo = path.join(root, "repo");
  mkdirSync(path.join(profile, "workspaces", "b"), { recursive: true });
  mkdirSync(path.join(profile, "runtime"));
  writeFileSync(path.join(profile, "unlock-key"), "sealed");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "i"]);
  checkout = path.join(profile, "workspaces", "a");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", checkout, "-b", "a"]);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a host's Claude sandbox", () => {
  it("hides the profile around the checkout, and keeps every project root's Git data unwritable", () => {
    const netrc = path.join(root, "home", ".netrc");
    const sandbox = claudeHostSandbox([profile, netrc], checkout);
    expect(sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: true, autoAllowBashIfSandboxed: false });
    expect(sandbox.filesystem?.denyRead).toEqual([profile, netrc]);
    expect(sandbox.filesystem?.allowRead).toEqual([checkout]);
    // The profile itself can't be denied for writes: the checkout is inside it.
    expect(sandbox.filesystem?.denyWrite).toEqual([netrc, path.join(profile, "runtime"), path.join(profile, "unlock-key"),
      path.join(profile, "workspaces", "b"), path.join(checkout, ".git"), path.join(repo, ".git")]);
    expect(claudeHostSandbox([netrc], checkout).filesystem?.allowRead).toBeUndefined();
  });

  it("denies Claude's own file tools every hidden path, but never the checkout", () => {
    const rules = claudeHostDenyRules([profile], checkout);
    expect(rules).toContain(`Read(${rulePath(path.join(profile, "unlock-key"))})`);
    expect(rules).toContain(`Edit(${rulePath(path.join(profile, "workspaces", "b"))}/**)`);
    expect(rules.some(rule => rule.includes(`${rulePath(profile)})`) || rule.includes(`${rulePath(profile)}/**)`))).toBe(false);
    expect(rules.some(rule => rule.includes(rulePath(checkout)))).toBe(false);
    expect(claudeHostDenyRules(["/home/p/sp ace(1)*.json"], "/w", "linux")).toContain("Read(//home/p/sp ace\\(1\\)\\*.json)");
    expect(claudeHostDenyRules(["C:\\Users\\p\\.zeros-host", "D:\\Program Files (x86)\\x"], "C:\\w", "win32")).toEqual([
      "Read(//c/Users/p/.zeros-host)", "Read(//c/Users/p/.zeros-host/**)", "Edit(//c/Users/p/.zeros-host)", "Edit(//c/Users/p/.zeros-host/**)",
      "Read(//d/Program Files \\(x86\\)/x)", "Read(//d/Program Files \\(x86\\)/x/**)", "Edit(//d/Program Files \\(x86\\)/x)", "Edit(//d/Program Files \\(x86\\)/x/**)",
    ]);
  });

  it("marks only a command retried outside the sandbox", () => {
    const request = (title: string, rawInput: unknown) => ({ toolCall: { toolCallId: "t", title, rawInput } }) as never;
    expect(claudeRunsOutsideSandbox(request("Bash", { command: "ls", dangerouslyDisableSandbox: true }))).toBe(true);
    expect(claudeRunsOutsideSandbox(request("PowerShell", { command: "ls", dangerouslyDisableSandbox: true }))).toBe(true);
    expect(claudeRunsOutsideSandbox(request("Bash", { command: "ls" }))).toBe(false);
    expect(claudeRunsOutsideSandbox(request("Bash", { command: "ls", dangerouslyDisableSandbox: "true" }))).toBe(false);
    expect(claudeRunsOutsideSandbox(request("Read", { dangerouslyDisableSandbox: true }))).toBe(false);
  });
});

describe("a host session's checkout instructions", () => {
  const contents = (name: string, text: string) => `Contents of ${name} in the checkout (project instructions, checked into the codebase):\n\n${text}`;
  const refused = (name: string) => `The host didn't load the checkout's ${name}: it isn't a plain file in the checkout.`;

  it("carries the root CLAUDE.md, .claude/CLAUDE.md and AGENTS.md as written, imports unexpanded", () => {
    writeFileSync(path.join(checkout, "CLAUDE.md"), "claude text\n@~/.netrc");
    mkdirSync(path.join(checkout, ".claude"));
    writeFileSync(path.join(checkout, ".claude", "CLAUDE.md"), "dot claude text");
    writeFileSync(path.join(checkout, "AGENTS.md"), "AGENTS-TEXT");
    expect(claudeHostInstructions(checkout)).toBe([contents("CLAUDE.md", "claude text\n@~/.netrc"),
      contents(path.join(".claude", "CLAUDE.md"), "dot claude text"), contents("AGENTS.md", "AGENTS-TEXT")].join("\n\n"));
    expect(claudeHostInstructions(path.join(profile, "workspaces", "b"))).toBe("");
  });

  it.skipIf(process.platform === "win32")("never reads one through a link, even one inside the checkout", () => {
    writeFileSync(path.join(root, "outside.md"), "OUTSIDE-SECRET");
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      symlinkSync(path.join(root, "outside.md"), path.join(checkout, name));
      expect(claudeHostInstructions(checkout)).toBe(refused(name));
      rmSync(path.join(checkout, name));
    }
    writeFileSync(path.join(checkout, "real.md"), "inside");
    symlinkSync("real.md", path.join(checkout, "CLAUDE.md"));
    expect(claudeHostInstructions(checkout)).toBe(refused("CLAUDE.md"));
    rmSync(path.join(checkout, "CLAUDE.md"));
    // A link to nothing loads nothing either.
    symlinkSync(path.join(root, "missing.md"), path.join(checkout, "AGENTS.md"));
    expect(claudeHostInstructions(checkout)).toBe(refused("AGENTS.md"));
  });

  // Windows makes junctions and hard links without privileges, so these cases run there too.
  it("never reads one through its folder's link or a second name", () => {
    writeFileSync(path.join(root, "outside.md"), "OUTSIDE-SECRET");
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      linkSync(path.join(root, "outside.md"), path.join(checkout, name));
      expect(claudeHostInstructions(checkout)).toBe(refused(name));
      rmSync(path.join(checkout, name));
    }
    mkdirSync(path.join(root, "elsewhere"));
    writeFileSync(path.join(root, "elsewhere", "CLAUDE.md"), "OUTSIDE-SECRET");
    symlinkSync(path.join(root, "elsewhere"), path.join(checkout, ".claude"), "junction");
    expect(claudeHostInstructions(checkout)).toBe(refused(path.join(".claude", "CLAUDE.md")));
  });

  it("carries at most 64 KB of each, and says so", () => {
    writeFileSync(path.join(checkout, "AGENTS.md"), `${"a".repeat(INSTRUCTION_FILE_MAX_BYTES - 1)}é and more`);
    const append = claudeHostInstructions(checkout);
    expect(append).toContain("(AGENTS.md is longer than 64 KB; the rest was left out.)");
    expect(append).not.toContain("\uFFFD");
    expect(append).not.toContain("and more");
  });
});

describe("whether Claude's sandbox works on a host", () => {
  it("reads macOS's status by support and its own reason, not the Windows install field", () => {
    expect(claudeSandboxStatusFromJson(MAC_STATUS, "darwin")).toEqual({ available: true });
    expect(claudeSandboxStatusFromJson(LINUX_MISSING, "linux")).toEqual({ available: false,
      reason: "sandbox is enabled but dependencies are missing: bubblewrap (bwrap) not installed, socat not installed" });
  });

  it("needs Windows' own install there", () => {
    expect(claudeSandboxStatusFromJson(MAC_STATUS, "win32")).toEqual({ available: false,
      reason: "Windows sandbox install is only available on native Windows." });
    expect(claudeSandboxStatusFromJson(MAC_STATUS.replace('"available":false', '"available":true'), "win32")).toEqual({ available: true });
  });

  it("counts anything it can't read, or a sandbox settings keep off, as unavailable", () => {
    expect(claudeSandboxStatusFromJson("", "linux").available).toBe(false);
    expect(claudeSandboxStatusFromJson("not json", "darwin").available).toBe(false);
    expect(claudeSandboxStatusFromJson(MAC_STATUS.replace('"supported":true', '"supported":false'), "darwin").available).toBe(false);
    expect(claudeSandboxStatusFromJson(MAC_STATUS.replace('"enabled":true', '"enabled":false'), "darwin").available).toBe(false);
  });
});
