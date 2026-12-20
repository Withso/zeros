import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENTS_MD_MAX_BYTES, claudeHostDenyRules, claudeHostInstructions, claudeHostSandbox, claudeRunsOutsideSandbox, claudeSandboxStatusFromJson,
} from "../host-sandbox";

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
    const rules = claudeHostDenyRules([profile, "/home/p/sp ace(1)*.json"], checkout, "linux");
    expect(rules).toContain(`Read(/${path.join(profile, "unlock-key")})`);
    expect(rules).toContain(`Edit(/${path.join(profile, "workspaces", "b")}/**)`);
    expect(rules).toContain("Read(//home/p/sp ace\\(1\\)\\*.json)");
    expect(rules.some(rule => rule.includes(`/${profile})`) || rule.includes(`/${profile}/**)`))).toBe(false);
    expect(rules.some(rule => rule.includes(checkout))).toBe(false);
    expect(claudeHostDenyRules(["C:\\Users\\p\\.zeros-host"], "C:\\w", "win32")).toEqual([
      "Read(//c/Users/p/.zeros-host)", "Read(//c/Users/p/.zeros-host/**)", "Edit(//c/Users/p/.zeros-host)", "Edit(//c/Users/p/.zeros-host/**)",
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
  it("loads CLAUDE.md and appends the root AGENTS.md", () => {
    writeFileSync(path.join(checkout, "CLAUDE.md"), "claude text");
    writeFileSync(path.join(checkout, "AGENTS.md"), "AGENTS-TEXT");
    const { claudeMd, append } = claudeHostInstructions(checkout);
    expect(claudeMd).toBe(true);
    expect(append).toBe("Contents of AGENTS.md in the checkout (project instructions, checked into the codebase):\n\nAGENTS-TEXT");
    expect(claudeHostInstructions(path.join(profile, "workspaces", "b"))).toEqual({ claudeMd: true, append: "" });
  });

  it.skipIf(process.platform === "win32")("doesn't add the checkout when its CLAUDE.md, as a file or through its folder, points outside it", () => {
    writeFileSync(path.join(root, "outside.md"), "secret");
    symlinkSync(path.join(root, "outside.md"), path.join(checkout, "CLAUDE.md"));
    expect(claudeHostInstructions(checkout)).toEqual({ claudeMd: false,
      append: "The host didn't load the checkout's CLAUDE.md: it points outside the checkout." });
    rmSync(path.join(checkout, "CLAUDE.md"));
    mkdirSync(path.join(root, "elsewhere"));
    writeFileSync(path.join(root, "elsewhere", "CLAUDE.md"), "secret");
    symlinkSync(path.join(root, "elsewhere"), path.join(checkout, ".claude"));
    expect(claudeHostInstructions(checkout).claudeMd).toBe(false);
    // A link inside the checkout is fine.
    rmSync(path.join(checkout, ".claude"));
    writeFileSync(path.join(checkout, "real.md"), "inside");
    symlinkSync("real.md", path.join(checkout, "CLAUDE.md"));
    expect(claudeHostInstructions(checkout).claudeMd).toBe(true);
  });

  it.skipIf(process.platform === "win32")("never reads AGENTS.md through a link or a second name", () => {
    writeFileSync(path.join(root, "outside.md"), "OUTSIDE-SECRET");
    symlinkSync(path.join(root, "outside.md"), path.join(checkout, "AGENTS.md"));
    const refused = "The host didn't load the checkout's AGENTS.md: it isn't a plain file in the checkout.";
    expect(claudeHostInstructions(checkout).append).toBe(refused);
    rmSync(path.join(checkout, "AGENTS.md"));
    linkSync(path.join(root, "outside.md"), path.join(checkout, "AGENTS.md"));
    expect(claudeHostInstructions(checkout).append).toBe(refused);
  });

  it("carries at most 64 KB of AGENTS.md, and says so", () => {
    writeFileSync(path.join(checkout, "AGENTS.md"), `${"a".repeat(AGENTS_MD_MAX_BYTES - 1)}é and more`);
    const { append } = claudeHostInstructions(checkout);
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
