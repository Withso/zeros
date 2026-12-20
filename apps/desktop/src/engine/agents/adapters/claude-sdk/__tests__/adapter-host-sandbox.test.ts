import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { RequestPermissionRequest } from "@zeros/protocol/agent-events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeHostSandboxStatus } from "../host-sandbox";
import { claudeFlagSettingsProblems, claudeSdkOptionProblems } from "../../../../../../../../scripts/__tests__/claude-sdk-option-shapes";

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

async function session(host: boolean) {
  const asked: RequestPermissionRequest[] = [];
  const stderr: string[] = [];
  const adapter = new ClaudeSdkAdapter({
    projectRoot: root, mcpServers: [],
    ...(host ? { personAnswersPermissions: true, hostSandboxDenied: () => [profile] } : {}),
    emit: {
      onSessionUpdate: () => {}, onAgentExit: () => {}, onQuestionRequest: () => {},
      onAgentStderr: (_agent: string, line: string) => stderr.push(line),
      onPermissionRequest: (_agent: string, _id: string, request: RequestPermissionRequest) => asked.push(request),
    },
  } as never);
  adapters.push(adapter);
  const { session } = await adapter.newSession({ cwd: checkout, env: { ZEROS_PERMISSION_MODE: "default" }, cliBinary: process.execPath });
  const internals = adapter as unknown as Internals;
  const state = internals.sessions.get(session.sessionId);
  return { asked, stderr, state, options: () => internals.buildOptions(state), canUseTool: internals.canUseTool(state, false) };
}

const hookOf = (options: Options) => options.hooks?.PreToolUse?.[0];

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
    expect(hookOf(built)?.matcher).toBe("^(Bash|PowerShell)$");
    expect(checks.count).toBe(1);
    expect(claudeSdkOptionProblems(built)).toEqual([]);
    expect(claudeFlagSettingsProblems(built.settings as Record<string, unknown>)).toEqual([]);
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

  it("runs as Local does where the sandbox can't, keeping the file-tool denies, and says why", async () => {
    status = { available: false, reason: "bubblewrap can't start a sandbox here" };
    const { options, stderr } = await session(true);
    const built = options();
    expect(built.sandbox).toBeUndefined();
    expect(built.hooks?.PreToolUse).toBeUndefined();
    expect((built.settings as { permissions: { deny: string[] } }).permissions.deny).toContain(`Edit(${rulePath(path.join(profile, "unlock-key"))})`);
    expect(built.settingSources).toEqual(["user"]);
    expect(stderr).toContain("[claude-sdk] Claude's sandbox is unavailable on this host: bubblewrap can't start a sandbox here");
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
    expect(built.hooks?.PreToolUse).toBeUndefined();
    expect(checks.count).toBe(0);
  });
});
