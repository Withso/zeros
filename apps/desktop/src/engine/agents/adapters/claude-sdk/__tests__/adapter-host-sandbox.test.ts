import { withoutOwnGitLogin } from "../../../git-login";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import type { RequestPermissionRequest } from "@zeros/protocol/agent-events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_HOST_TURN_RULE, type ClaudeHostSandboxStatus } from "../host-sandbox";
import { claudeFlagSettingsProblems, claudeSdkOptionProblems } from "../../../../../../../../scripts/__tests__/claude-sdk-option-shapes";

/** Out of the checkout, or on by itself once the turn is over. */
const CLOSED = ["EnterWorktree", "ExitWorktree", "Workflow", "Monitor", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList"];

/** A local path as Claude Code's permission rules name it. */
const rulePath = (file: string) => process.platform === "win32"
  ? `/${file.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)}`
  : `/${file}`;

let status: ClaudeHostSandboxStatus = { available: true };
const checks = vi.hoisted(() => ({ count: 0 }));
vi.mock("../host-sandbox", async original => ({
  ...await original<typeof import("../host-sandbox")>(),
  claudeHostSandboxStatus: async () => {
    checks.count++;
    return status;
  },
}));

const { ClaudeSdkAdapter } = await import("../adapter");

type Internals = {
  sessions: Map<string, unknown>;
  buildOptions(state: unknown): Options;
  canUseTool(state: unknown, chrome: boolean): (tool: string, input: Record<string, unknown>, options: { signal: AbortSignal; toolUseID?: string }) => Promise<unknown>;
};

let root: string;
let checkout: string;
let profile: string;
const adapters: Array<InstanceType<typeof ClaudeSdkAdapter>> = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-host-adapter-")));
  profile = path.join(root, "profile");
  checkout = path.join(profile, "workspaces", "a");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(path.join(profile, "unlock-key"), "sealed");
  writeFileSync(path.join(checkout, "AGENTS.md"), "AGENTS-TEXT");
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
  status = { available: true };
  checks.count = 0;
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function session(host: boolean | "open", env: Record<string, string> = {}, ownRules?: (id: string) => boolean) {
  const asked: RequestPermissionRequest[] = [];
  const stderr: string[] = [];
  const adapter = new ClaudeSdkAdapter({
    projectRoot: root, mcpServers: [],
    ...(host ? { personAnswersPermissions: true, onHost: true, ...(host !== "open" && { hostSandboxDenied: () => [profile] }), hostOwnRules: ownRules } : {}),
    emit: {
      onSessionUpdate: () => {}, onAgentExit: () => {}, onQuestionRequest: () => {},
      onAgentStderr: (_agent: string, line: string) => stderr.push(line),
      onPermissionRequest: (_agent: string, _id: string, request: RequestPermissionRequest) => asked.push(request),
    },
  } as never);
  adapters.push(adapter);
  const { session } = await adapter.newSession({ cwd: checkout, env: { ZEROS_PERMISSION_MODE: host === "open" ? "bypass" : "default", ...env }, cliBinary: process.execPath });
  const internals = adapter as unknown as Internals;
  const state = internals.sessions.get(session.sessionId);
  return { asked, stderr, state, options: () => internals.buildOptions(state), canUseTool: internals.canUseTool(state, false) };
}

const CHECKOUT = "^(EnterWorktree|ExitWorktree|Agent)$";
const READS = "^(Read|Grep|Glob)$";
const WRITES = "^(Write|Edit|MultiEdit|NotebookEdit)$";
const hookOf = (options: Options, matcher = "^(Bash|PowerShell)$") => options.hooks?.PreToolUse?.find(hook => hook.matcher === matcher);

describe("Claude on a remote host", () => {
  it("runs commands in Claude's sandbox, with only the account's settings and the checkout's own instructions", async () => {
    const { options } = await session(true);
    const built = options();
    expect(built.settingSources).toEqual(["user"]);
    // Claude's own loader would read more of the checkout, outside the sandbox.
    expect(built).not.toHaveProperty("additionalDirectories");
    expect(built.env).not.toHaveProperty("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD");
    expect(built.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: true, autoAllowBashIfSandboxed: false,
      filesystem: { denyRead: [profile], allowRead: [checkout] } });
    expect(built.settings).not.toHaveProperty("pluginConfigs");
    expect((built.settings as { permissions: { deny: string[] } }).permissions.deny).toContain(`Read(${rulePath(path.join(profile, "unlock-key"))})`);
    expect((built.systemPrompt as { append?: string }).append).toContain("AGENTS-TEXT");
    expect((built.systemPrompt as { append?: string }).append).toContain(CLAUDE_HOST_TURN_RULE);
    expect(built.hooks?.PreToolUse?.map(hook => hook.matcher)).toEqual([CHECKOUT, READS, WRITES, "^(Bash|PowerShell)$"]);
    expect(built.disallowedTools).toEqual(CLOSED);
    expect(checks.count).toBe(1);
    expect(claudeSdkOptionProblems(built)).toEqual([]);
    expect(claudeFlagSettingsProblems(built.settings as Record<string, unknown>)).toEqual([]);
  });

  it("runs as in Local for a person who chose Bypass, but stays in its checkout and keeps the Git login it was given", async () => {
    const built = (await session("open", withoutOwnGitLogin())).options(), local = (await session(false)).options();
    expect([built.settingSources, built.sandbox, built.canUseTool, built.allowDangerouslySkipPermissions]).toEqual([local.settingSources, undefined, undefined, true]);
    expect((built.settings as { permissions: { deny: string[] } }).permissions.deny).toEqual([]);
    expect(built.disallowedTools).toEqual(CLOSED);
    expect(built.hooks?.PreToolUse?.map(hook => hook.matcher)).toEqual([CHECKOUT, "^AskUserQuestion$"]);
    expect((built.settings as { env?: object }).env).toEqual(withoutOwnGitLogin());
    // Also there nothing starts it again. In Local it does, and is told nothing of this.
    expect([built, local].map(options => (options.systemPrompt as { append?: string }).append?.includes(CLAUDE_HOST_TURN_RULE) ?? false)).toEqual([true, false]);
  });

  it("asks before a command outside the sandbox even where an allow rule matches, and only once", async () => {
    const { options, canUseTool, asked } = await session(true);
    const hook = hookOf(options())!.hooks[0]!;
    const event = (input: Record<string, unknown>) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: input,
      tool_use_id: "t", session_id: "s", transcript_path: "/t", cwd: checkout }) as never;
    const signal = { signal: new AbortController().signal };
    expect(await hook(event({ command: "npm run x", dangerouslyDisableSandbox: true }), "t", signal)).toEqual({ hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Runs outside the sandbox." } });
    // A rule such as `Bash(npm run:*)` granted for the chat applies only where Claude asks no hook.
    expect(await hook(event({ command: "npm run x" }), "t", signal)).toEqual({});
    void canUseTool("Bash", { command: "npm run x", dangerouslyDisableSandbox: true }, { ...signal, toolUseID: "u1" });
    void canUseTool("Bash", { command: "npm run x" }, { ...signal, toolUseID: "u2" });
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[0]!.toolCall.rawInput).toEqual({ command: "npm run x", dangerouslyDisableSandbox: true });
    expect(asked[0]!.options.map(option => option.kind)).toEqual(["allow_once", "reject_once"]);
    expect(asked[1]!.options.map(option => option.kind)).toContain("allow_always");
  });

  it("asks first where the sandbox can't run, keeping the file-tool denies, and says why", async () => {
    status = { available: false, reason: "bubblewrap can't start a sandbox here" };
    const { options, stderr } = await session(true);
    const built = options();
    expect(built.sandbox).toBeUndefined();
    expect(built.hooks?.PreToolUse?.map(hook => hook.matcher)).toEqual([CHECKOUT, READS, WRITES, undefined]);
    expect(built.disallowedTools).toEqual(CLOSED);
    expect((built.settings as { permissions: { deny: string[] } }).permissions.deny).toContain(`Edit(${rulePath(path.join(profile, "unlock-key"))})`);
    expect(built.settingSources).toEqual(["user"]);
    expect(stderr).toContain("[claude-sdk] Claude's sandbox is unavailable on this host: bubblewrap can't start a sandbox here");
  });

  it("asks about everything without the sandbox, but in the modes of a person who chose not to be asked", async () => {
    status = { available: false, reason: "no sandbox" };
    const { options, state } = await session(true), hook = options().hooks!.PreToolUse!.find(({ matcher }) => matcher === undefined)!.hooks[0]!;
    const call = (mode: string, tool: string, input: object) => {
      (state as { permissionMode: string }).permissionMode = mode;
      return hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: "t", session_id: "s", transcript_path: "/t", cwd: checkout } as never, "t", { signal: new AbortController().signal });
    };
    for (const [tool, input] of [["Edit", { file_path: path.join(checkout, "a") }], ["Bash", { command: "date" }]] as const) {
      for (const mode of ["default", "plan"]) expect(await call(mode, tool, input), mode).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
      for (const mode of ["accept-edits", "auto"]) expect(await call(mode, tool, input), mode).toEqual({});
    }
  });

  it("leaves a plan in Claude's own folder to Claude's rule while it plans, and in no other mode", async () => {
    status = { available: false, reason: "no sandbox" };
    const config = path.join(root, "claude-config"), { options, state } = await session(true, { CLAUDE_CONFIG_DIR: config }), hook = options().hooks!.PreToolUse!.find(({ matcher }) => matcher === undefined)!.hooks[0]!;
    const write = (mode: string, file_path: string) => {
      (state as { permissionMode: string }).permissionMode = mode;
      return hook({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path, content: "# Plan" }, tool_use_id: "t", session_id: "s", transcript_path: "/t", cwd: checkout } as never, "t", { signal: new AbortController().signal });
    };
    expect(await write("plan", path.join(config, "plans", "a.md"))).toEqual({});
    for (const [mode, file] of [["default", path.join(config, "plans", "a.md")], ["plan", path.join(config, "a.md")], ["plan", path.join(checkout, "plans", "a.md")]] as const)
      expect(await write(mode, file), `${mode} ${file}`).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
  });

  it("lets Claude's own rules decide without the sandbox while the host says so for this session", async () => {
    status = { available: false, reason: "no sandbox" };
    const mine = new Set<string>();
    const { options, state } = await session(true, {}, id => mine.has(id)), hook = options().hooks!.PreToolUse!.find(({ matcher }) => matcher === undefined)!.hooks[0]!;
    const call = () => hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "date" }, tool_use_id: "t", session_id: "s", transcript_path: "/t", cwd: checkout } as never, "t", { signal: new AbortController().signal });
    expect(await call()).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    mine.add((state as { zerosSessionId: string }).zerosSessionId);
    expect(await call()).toEqual({});
  });

  it("names what \"for this project\" would save to the host alone, and saves nothing itself", async () => {
    const rules = [{ toolName: "Bash", ruleContent: "npm test:*" }], suggestions = [{ type: "addRules", rules, behavior: "allow", destination: "session" }];
    const ask = async (host: boolean, tool: string, input: object, more: object = {}) => {
      const { canUseTool, asked } = await session(host);
      void canUseTool(tool, input as Record<string, unknown>, { signal: new AbortController().signal, toolUseID: "u", ...more } as never);
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      return asked[0]!.host;
    };
    expect(await ask(true, "Bash", { command: "npm test" }, { suggestions })).toEqual({ rules });
    expect((await ask(true, "Write", { file_path: "a", content: "" }))?.rules?.map(rule => rule.toolName)).toEqual(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
    expect(await ask(true, "Bash", { command: "npm test" })).toBeUndefined();
    expect(await ask(false, "Bash", { command: "npm test" }, { suggestions })).toBeUndefined();
  });

  // A hook runs before Claude's rules, so an allow rule for the chat or the account can't let a write through.
  it("refuses a file write into the host's folders outside the checkout, with or without the sandbox", async () => {
    for (const available of [true, false]) {
      status = available ? { available: true } : { available: false, reason: "no sandbox" };
      const { options } = await session(true);
      const hook = hookOf(options(), WRITES)!.hooks[0]!;
      const write = (tool: string, input: Record<string, unknown>) => hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input,
        tool_use_id: "t", session_id: "s", transcript_path: "/t", cwd: checkout } as never, "t", { signal: new AbortController().signal });
      expect(await write("Write", { file_path: path.join(profile, "new-file"), content: "x" })).toEqual({ hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Claude can't use Write there: that folder belongs to the host." } });
      expect(await write("NotebookEdit", { notebook_path: path.join(profile, "workspaces", "c", "n.ipynb") })).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await write("Write", { file_path: path.join(checkout, "new-file"), content: "x" })).toEqual({});
    }
  });

  it("names a read tool's path where it leads, with or without the sandbox", async () => {
    symlinkSync(profile, path.join(checkout, "to-profile"), "junction");
    for (const available of [true, false]) {
      status = available ? { available: true } : { available: false, reason: "no sandbox" };
      const { options } = await session(true);
      const hook = hookOf(options(), READS)!.hooks[0]!;
      const read = (tool: string, input: Record<string, unknown>) => hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input,
        tool_use_id: "t", session_id: "s", transcript_path: "/t", cwd: checkout } as never, "t", { signal: new AbortController().signal });
      expect(await read("Read", { file_path: path.join(checkout, "to-profile", "unlock-key") })).toEqual({ hookSpecificOutput: {
        hookEventName: "PreToolUse", updatedInput: { file_path: path.join(realpathSync.native(profile), "unlock-key") } } });
      expect(await read("Read", { file_path: path.join(realpathSync.native(checkout), "AGENTS.md") })).toEqual({});
    }
  });

  // Claude would run `git worktree add` itself, unsandboxed and unasked, or move the session into another checkout.
  it("refuses a worktree or an isolated subagent, with or without the sandbox", async () => {
    for (const available of [true, false]) {
      status = available ? { available: true } : { available: false, reason: "no sandbox" };
      const { options } = await session(true);
      const hook = hookOf(options(), CHECKOUT)!.hooks[0]!;
      const call = (tool: string, input: Record<string, unknown>) => hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input,
        tool_use_id: "t", session_id: "s", transcript_path: "/t", cwd: checkout } as never, "t", { signal: new AbortController().signal });
      const denied = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
      const own = "a host session works only in its own checkout.";
      expect(await call("EnterWorktree", { name: "x" })).toEqual(denied(`Claude can't use EnterWorktree on a host: ${own}`));
      expect(await call("EnterWorktree", { path: path.join(profile, "workspaces", "b") })).toEqual(denied(`Claude can't use EnterWorktree on a host: ${own}`));
      expect(await call("EnterWorktree", {})).toEqual(denied(`Claude can't use EnterWorktree on a host: ${own}`));
      expect(await call("ExitWorktree", { action: "remove" })).toEqual(denied(`Claude can't use ExitWorktree on a host: ${own}`));
      expect(await call("Agent", { prompt: "p", isolation: "worktree" })).toEqual(denied(`Claude can't start a subagent with worktree isolation on a host: ${own}`));
      expect(await call("Agent", { prompt: "p", isolation: "remote" })).toEqual(denied(`Claude can't start a subagent with remote isolation on a host: ${own}`));
      // A later value, or one that isn't a plain name, is refused too, without repeating it.
      expect(await call("Agent", { prompt: "p", isolation: "sandbox-vm" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await call("Agent", { prompt: "p", isolation: { kind: "x" } })).toEqual(denied(`Claude can't start a subagent with that isolation on a host: ${own}`));
      expect(await call("Agent", { prompt: "p", isolation: null })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await call("Agent", { prompt: "p" })).toEqual({});
      expect(await call("Agent", { prompt: "p", isolation: undefined })).toEqual({});
    }
  });

  it("leaves Local sessions as they were", async () => {
    const { options } = await session(false);
    const built = options();
    expect(built.settingSources).toEqual(["user", "project", "local"]);
    expect(built).not.toHaveProperty("sandbox");
    expect(built).not.toHaveProperty("additionalDirectories");
    expect(built.env).not.toHaveProperty("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD");
    expect((built.settings as { permissions: { deny: string[] } }).permissions.deny).toEqual([]);
    expect((built.systemPrompt as { append?: string }).append ?? "").not.toContain("AGENTS-TEXT");
    // One for a person who chooses Bypass during a turn, one for a message from another device. Before that they say nothing.
    const hooks = (built.hooks!.PreToolUse as { hooks: [HookCallback] }[]).map(({ hooks: [hook] }) =>
      hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "touch a" } } as never, "t1", { signal: new AbortController().signal }));
    expect(await Promise.all(hooks)).toEqual([{}, {}]);
    expect(built).not.toHaveProperty("disallowedTools");
    expect(checks.count).toBe(0);
  });
});
