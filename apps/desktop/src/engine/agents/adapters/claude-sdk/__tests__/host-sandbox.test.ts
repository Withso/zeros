import { execFileSync, spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  INSTRUCTION_FILE_MAX_BYTES, claudeHostAsksUnsandboxed, claudeHostDenyRules, claudeHostInstructions, claudeHostReadPath, claudeHostSandbox, claudeHostWriteRefusal, claudeRunsOutsideSandbox,
  claudeSandboxStatusFromJson,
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

  it("shows a folder in the profile only to commands, and only to read, also to a checkout outside of it", () => {
    const shown = path.join(profile, "runtime", "agent-shells");
    mkdirSync(shown);
    for (const at of [checkout, repo]) {
      const { filesystem } = claudeHostSandbox([profile], at, [shown]);
      expect(filesystem?.denyRead).toEqual([profile]);
      expect(filesystem?.allowRead).toEqual(at === checkout ? [checkout, shown] : [shown]);
      expect(filesystem?.denyWrite).toContain(shown);
    }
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

describe("a host's refusal of Claude's file writes into its own folders", () => {
  const windows = process.platform === "win32";
  const refusal = (tool: string, file: string, field = "file_path") => claudeHostWriteRefusal(tool, { [field]: file }, [profile], checkout);
  const host = (tool: string) => `Claude can't use ${tool} there: that folder belongs to the host.`;

  it("refuses a new file or folder anywhere in the profile outside the checkout, through any file tool", () => {
    for (const file of [path.join(profile, "new-file"), path.join(profile, "workspaces", "c", "f"), path.join(profile, "runtime", "admin", "token"),
      path.join(profile, "workspaces", "b", "f"), path.join(checkout, "..", "c", "f")]) {
      for (const tool of ["Write", "Edit", "MultiEdit"]) expect(refusal(tool, file)).toBe(host(tool));
      expect(refusal("NotebookEdit", file, "notebook_path")).toBe(host("NotebookEdit"));
    }
  });

  it("refuses one reached through a junction or link in the checkout", () => {
    symlinkSync(profile, path.join(checkout, "j"), "junction");
    expect(refusal("Write", path.join(checkout, "j", "new-file"))).toBe(host("Write"));
    expect(refusal("Write", path.join(checkout, "j", "workspaces", "c", "f"))).toBe(host("Write"));
    // A link to a folder that doesn't exist yet would make it in the profile.
    symlinkSync(path.join(profile, "later"), path.join(checkout, "dangling"), "junction");
    expect(refusal("Write", path.join(checkout, "dangling", "f"))).toBe(host("Write"));
  });

  it.runIf(windows)("refuses Windows' other spellings of the profile", () => {
    const long = realpathSync.native(profile);
    for (const at of [long.toUpperCase(), long.toLowerCase(), long.replace(/\\/g, "/"), `\\\\?\\${long}`])
      expect(refusal("Write", `${at}\\new-file`)).toBe(host("Write"));
    // Not a drive path once resolved, such as an admin share: the host can't place it, so it refuses.
    expect(refusal("Write", long.replace(/^([A-Za-z]):/, (_, drive: string) => `\\\\localhost\\${drive}$`) + "\\new-file")).not.toBeNull();
  });

  it.runIf(process.platform === "darwin")("refuses macOS's other case of the profile", () => {
    expect(refusal("Write", path.join(profile.toUpperCase(), "new-file"))).toBe(host("Write"));
  });

  it("allows the checkout, other folders and other tools, and refuses a path it can't follow", () => {
    expect(refusal("Write", path.join(checkout, "src", "new.ts"))).toBeNull();
    expect(refusal("Edit", path.join(checkout, "README.md"))).toBeNull();
    expect(refusal("Write", path.join(root, "elsewhere", "f"))).toBeNull();
    expect(refusal("Read", path.join(profile, "unlock-key"))).toBeNull();
    expect(refusal("Write", "relative.txt")).toBeNull();
    expect(claudeHostWriteRefusal("Write", {}, [profile], checkout)).toBe(host("Write"));
    if (windows) return;
    symlinkSync("loop", path.join(checkout, "loop"));
    expect(refusal("Write", path.join(checkout, "loop", "f"))).toBe(host("Write"));
  });
});

describe("a host's spelling of the paths Claude's file tools read", () => {
  const unreadable = (tool: string) => ({ refusal: `Claude can't use ${tool} there: the host couldn't tell where that path leads.` });

  it("names a path through a link by where it leads, so Claude's own rules see the real path", () => {
    symlinkSync(profile, path.join(checkout, "to-profile"), "junction");
    const real = realpathSync.native(profile);
    expect(claudeHostReadPath("Read", { file_path: path.join(checkout, "to-profile", "unlock-key"), offset: 2 }, checkout))
      .toEqual({ input: { file_path: path.join(real, "unlock-key"), offset: 2 } });
    expect(claudeHostReadPath("Grep", { pattern: "x", path: path.join(checkout, "to-profile") }, checkout))
      .toEqual({ input: { pattern: "x", path: real } });
    // Not there yet: its nearest existing folder is followed.
    expect(claudeHostReadPath("Glob", { pattern: "*", path: path.join(checkout, "to-profile", "later", "x") }, checkout))
      .toEqual({ input: { pattern: "*", path: path.join(real, "later", "x") } });
  });

  it("leaves a path that already names where it leads, or none, and other tools alone", () => {
    const real = realpathSync.native(checkout);
    expect(claudeHostReadPath("Read", { file_path: path.join(real, "README.md") }, checkout)).toBeNull();
    expect(claudeHostReadPath("Grep", { pattern: "x" }, checkout)).toBeNull();
    expect(claudeHostReadPath("Bash", { command: "cat x" }, checkout)).toBeNull();
    expect(claudeHostReadPath("Write", { file_path: path.join(checkout, "to-nowhere") }, checkout)).toBeNull();
  });

  it("refuses a path it can't follow", () => {
    expect(claudeHostReadPath("Read", { file_path: 7 }, checkout)).toEqual(unreadable("Read"));
    symlinkSync(path.join(root, "missing"), path.join(checkout, "dangling"), "junction");
    expect(claudeHostReadPath("Grep", { pattern: "x", path: path.join(checkout, "dangling", "f") }, checkout)).toEqual(unreadable("Grep"));
    if (process.platform === "win32") return;
    symlinkSync("loop", path.join(checkout, "loop"));
    expect(claudeHostReadPath("Read", { file_path: path.join(checkout, "loop") }, checkout)).toEqual(unreadable("Read"));
  });

  // Claude Code 2.1.341 matches its deny rules against the spelling given, and Windows has a second, 8.3, name for most folders.
  it.runIf(process.platform === "win32")("names a Windows 8.3 short name, of a file or a folder above it, by its long name", () => {
    const short = (at: string) => spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${at}") do @echo %~sI"`],
      { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
    const long = realpathSync.native(path.join(profile, "unlock-key"));
    for (const spelled of [short(long), `${short(path.dirname(long))}\\unlock-key`, long.toUpperCase()]) {
      if (spelled === long) continue;
      expect(claudeHostReadPath("Read", { file_path: spelled }, checkout)).toEqual({ input: { file_path: long } });
    }
    const folder = realpathSync.native(profile);
    for (const tool of ["Grep", "Glob"])
      if (short(folder) !== folder) expect(claudeHostReadPath(tool, { pattern: "x", path: short(folder) }, checkout)).toEqual({ input: { pattern: "x", path: folder } });
  });
});

describe("what Claude asks on a host without a sandbox", () => {
  it("only reads and searches the checkout, and acts on nothing else, without a question", () => {
    mkdirSync(path.join(checkout, "src"));
    symlinkSync(profile, path.join(checkout, "to-profile"), "junction");
    symlinkSync(path.join(root, "missing"), path.join(checkout, "dangling"), "junction");
    const free: Array<[string, Record<string, unknown>]> = [
      ["Read", { file_path: path.join(checkout, "src", "later.ts") }], ["Read", { file_path: "src" }], ["Grep", { pattern: "/etc" }], ["Grep", { pattern: "x", path: "src" }],
      ["Glob", { pattern: "**/*.ts" }], ["Glob", { pattern: "*", path: checkout }], ["TodoWrite", {}], ["AskUserQuestion", {}], ["Agent", { prompt: "x" }], ["ExitPlanMode", {}],
    ];
    const asks: Array<[string, Record<string, unknown>]> = [
      ["Bash", { command: "ls" }], ["PowerShell", { command: "ls" }], ["Write", { file_path: "src/a" }], ["Edit", { file_path: "src/a" }], ["WebFetch", {}], ["WebSearch", {}],
      ["Skill", {}], ["mcp__x__read", {}], ["SomethingNew", {}], ["AgentX", {}],
      ["Read", { file_path: 7 }], ["Read", { file_path: root }], ["Read", { file_path: "../b" }], ["Read", { file_path: "~/.netrc" }],
      ["Read", { file_path: ` ${root}` }], ["Read", { file_path: "to-profile/unlock-key" }], ["Read", { file_path: "dangling" }], ["Grep", { pattern: "x", path: profile }],
      ["Glob", { pattern: path.join(root, "*") }], ["Glob", { pattern: "../*" }], ["Glob", { pattern: "{../b,c}/*" }], ["Glob", { pattern: "~/*" }], ["Glob", {}],
    ];
    for (const [tool, input] of free) expect(claudeHostAsksUnsandboxed(tool, input, checkout), `${tool} ${JSON.stringify(input)}`).toBe(false);
    for (const [tool, input] of asks) expect(claudeHostAsksUnsandboxed(tool, input, checkout), `${tool} ${JSON.stringify(input)}`).toBe(true);
  });
});

describe("a plan that Claude writes on a host without a sandbox", () => {
  it("is left to Claude's own rule only where it lands directly in the folder of its plans", () => {
    const home = path.join(root, "home", ".claude"), plans = path.join(home, "plans");
    mkdirSync(path.join(plans, "older"), { recursive: true });
    symlinkSync(profile, path.join(plans, "to-profile"), "junction");
    const asks = (tool: string, input: Record<string, unknown>, folder: string | null = plans) => claudeHostAsksUnsandboxed(tool, input, checkout, folder);
    for (const tool of ["Write", "Edit", "MultiEdit"]) expect(asks(tool, { file_path: path.join(plans, "a-plan.md") }), tool).toBe(false);
    const elsewhere = [path.join(plans, "..", "settings.json"), path.join(plans, "..", "note.md"), path.join(plans, "a.txt"), path.join(plans, "older", "a.md"), path.join(plans, "to-profile", "a.md"), "plans/a.md", "~/.claude/plans/a.md", 7];
    for (const file_path of elsewhere) expect(asks("Write", { file_path }), String(file_path)).toBe(true);
    for (const [tool, input] of [["Bash", { command: "ls" }], ["NotebookEdit", { notebook_path: path.join(plans, "a.md") }], ["Read", { file_path: path.join(plans, "a.md") }]] as const) expect(asks(tool, input), tool).toBe(true);
    expect(asks("Write", { file_path: path.join(plans, "a-plan.md") }, null)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("asks about a link there, also to another plan", () => {
    const plans = path.join(root, "plans");
    mkdirSync(plans); writeFileSync(path.join(plans, "c-real.md"), "# Somebody else's");
    symlinkSync(path.join(profile, "unlock-key"), path.join(plans, "a.md")); symlinkSync(path.join(root, "missing"), path.join(plans, "b.md")); symlinkSync(path.join(plans, "c-real.md"), path.join(plans, "c.md"));
    for (const name of ["a.md", "b.md", "c.md"]) expect(claudeHostAsksUnsandboxed("Write", { file_path: path.join(plans, name) }, checkout, plans), name).toBe(true);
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
