import { query } from "@anthropic-ai/claude-agent-sdk";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { claudeNativeApi, nativePlanSteps, nativeQuestionInput } from "../../../../../../../../packages/protocol/src/__tests__/fixtures/claude-native-api";
import type { AgentAdapterContext, SessionNotification } from "../../../types";
import { ClaudeSdkAdapter } from "../adapter";

it.each(["bypass", "plan"])("uses Local's %s question/approval behavior in the pinned native tool loop", async mode => {
  const fixture = await claudeNativeApi(directory => mode === "bypass" ? [
    { name: "Write", input: { file_path: join(directory, "output.txt"), content: "ordinary tool ran" } },
    { name: "Bash", input: { command: "printf native-fixture", description: "Offline fixture output" } },
    { name: "AskUserQuestion", input: nativeQuestionInput },
  ] : [
    ...nativePlanSteps("Create output.txt with offline contents."),
    { name: "Write", input: { file_path: join(directory, "output.txt"), content: "ordinary tool ran" } },
  ]);
  const permissions: string[] = [], plans: unknown[] = [], hooks: string[] = [], questions: string[] = [], events: SessionNotification[] = [];
  const ctx: AgentAdapterContext = { projectRoot: fixture.directory, mcpServers: [], sessionDirRoot: join(fixture.directory, "sessions"), emit: {
    onSessionUpdate: (_agent, event) => { events.push(event); }, onAgentStderr: () => {}, onAgentExit: () => {},
    onPermissionRequest: (_agent, id, request) => {
      permissions.push(request.toolCall.title ?? "");
      if (request.toolCall.title === "ExitPlanMode") plans.push((request.toolCall.rawInput as { plan?: unknown } | undefined)?.plan);
      queueMicrotask(() => adapter.respondToPermission({ permissionId: id, response: { outcome: { outcome: "selected", optionId: "allow_once" } } }));
    },
    onQuestionRequest: (_agent, id) => {
      questions.push(id);
      queueMicrotask(() => adapter.respondToQuestion({ questionId: id,
        response: { outcome: { outcome: "answered", answers: [{ questionId: "q0", selectedOptionIds: ["o1"] }] } } }));
    },
  } } as AgentAdapterContext;
  const adapter = new ClaudeSdkAdapter(ctx, { queryFn: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
    hooks: { ...args.options?.hooks, ...(args.options?.hooks?.PreToolUse ? { PreToolUse: args.options.hooks.PreToolUse.map(matcher => ({ ...matcher,
      hooks: matcher.hooks.map(callback => async (...params) => { hooks.push(params[0].hook_event_name === "PreToolUse" ? params[0].tool_name : "other"); return callback(...params); }),
    })) } : {}) },
  } }) });
  try {
    const { session } = await adapter.newSession({ cwd: fixture.directory, cliBinary: fixture.executable,
      env: { ...fixture.env, ANTHROPIC_MODEL: "claude-sonnet-4-6", ZEROS_PERMISSION_MODE: mode } });
    await expect(adapter.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Run the offline fixture tools." }] }))
      .resolves.toMatchObject({ stopReason: "end_turn" });
    expect(await readFile(join(fixture.directory, "output.txt"), "utf8")).toBe("ordinary tool ran");
    if (mode === "bypass") {
      expect(permissions).toEqual([]); expect(hooks).toEqual(["AskUserQuestion"]); expect(questions).toHaveLength(1);
      expect(fixture.requests[0].tools?.some(tool => tool.name === "AskUserQuestion")).toBe(true);
      expect(fixture.results.get("toolu_fixture_3")?.is_error).toBeFalsy();
      expect(JSON.stringify(fixture.results.get("toolu_fixture_3")?.content)).toContain("Blue");
    } else {
      expect(permissions).toEqual(["ExitPlanMode", "Write"]); expect(hooks).toEqual(["Write", "ExitPlanMode", "Write"]); expect(questions).toEqual([]);
      expect(plans).toEqual(["Create output.txt with offline contents."]);
      expect(events.filter(event => event.update.sessionUpdate === "current_mode_update").at(-1)?.update)
        .toMatchObject({ currentModeId: "default" });
    }
  } finally { await adapter.dispose(); await fixture.close(); }
}, 30_000);

it.each(["default", "bypass"])("ends the turn when the person stops Claude with a question open in %s, and Claude never takes the stop for leave to go on", async mode => {
  const fixture = await claudeNativeApi(() => [{ name: "AskUserQuestion", input: nativeQuestionInput }]);
  const settled: unknown[] = [];
  const adapter = new ClaudeSdkAdapter({ projectRoot: fixture.directory, mcpServers: [], sessionDirRoot: join(fixture.directory, "sessions"), emit: {
    onSessionUpdate: () => {}, onAgentStderr: () => {}, onAgentExit: () => {}, onPermissionRequest: () => {},
    onQuestionRequest: () => { setTimeout(() => void adapter.cancel({ sessionId: session.sessionId }), 50); },
    onQuestionSettled: (_agent: string, _question: string, _session: string, outcome: unknown) => { settled.push(outcome); },
  } } as AgentAdapterContext, { queryFn: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
  } }) });
  // Claude refuses Bypass to root anywhere but in a sandbox, which is where such tests run as root.
  const env = { ...fixture.env, IS_SANDBOX: "1" };
  fixture.env = env;
  const { session } = await adapter.newSession({ cwd: fixture.directory, cliBinary: fixture.executable, env: { ...env, ANTHROPIC_MODEL: "claude-sonnet-4-6", ZEROS_PERMISSION_MODE: mode } });
  const prompt = (text: string) => adapter.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text }] });
  try {
    await expect(prompt("Ask me.")).resolves.toMatchObject({ stopReason: "cancelled" });
    expect(settled).toEqual([{ outcome: "dismissed", stopped: true }]);
    expect(fixture.requests).toHaveLength(1);
    await expect(prompt("Something else.")).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(fixture.requests).toHaveLength(2);
    expect(JSON.stringify(fixture.requests[1]!.messages)).not.toMatch(/best judgment|dismissed the question/);
    expect(JSON.stringify(fixture.results.get("toolu_fixture_1")?.content)).toMatch(/wait for the user/i);
  } finally { await adapter.dispose(); await fixture.close(); }
}, 30_000);

it("keeps the person's ask rules for the rest of a turn in which they chose Bypass, also for one part of a command", async () => {
  const run = (command: string) => ({ name: "Bash", input: { command, description: "Offline fixture" } });
  const fixture = await claudeNativeApi(() => [run("touch first.txt"), run("touch second.txt"), run("touch third.txt && touch asked.txt"), run("touch asked.txt")]);
  const cards: string[] = [];
  const adapter = new ClaudeSdkAdapter({ projectRoot: fixture.directory, mcpServers: [], sessionDirRoot: join(fixture.directory, "sessions"), emit: {
    onSessionUpdate: () => {}, onAgentStderr: () => {}, onAgentExit: () => {}, onQuestionRequest: () => {},
    onPermissionRequest: (_agent, permissionId, request) => {
      cards.push((request.toolCall.rawInput as { command: string }).command);
      if (cards.length === 1) void adapter.setMode({ sessionId: session.sessionId, modeId: "bypass" });
      else queueMicrotask(() => adapter.respondToPermission({ permissionId, response: { outcome: { outcome: "selected", optionId: "reject_once" } } }));
    },
  } } as AgentAdapterContext, { queryFn: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
    settings: { ...(args.options?.settings as object), permissions: { ask: ["Bash(touch asked.txt)"] } },
  } }) });
  const { session } = await adapter.newSession({ cwd: fixture.directory, cliBinary: fixture.executable, env: { ...fixture.env, ANTHROPIC_MODEL: "claude-sonnet-4-6", ZEROS_PERMISSION_MODE: "default" } });
  try {
    await adapter.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Run the offline fixture tools." }] });
    expect(cards).toEqual(["touch first.txt", "touch third.txt && touch asked.txt", "touch asked.txt"]);
    expect((await readdir(fixture.directory)).filter(name => name.endsWith(".txt")).sort()).toEqual(["first.txt", "second.txt"]);
  } finally { await adapter.dispose(); await fixture.close(); }
}, 30_000);

it("ends Claude's Plan once a Bypass that was chosen during the turn holds, so that it goes on and builds", async () => {
  const run = (command: string) => ({ name: "Bash", input: { command, description: "Offline fixture" } });
  const fixture = await claudeNativeApi(directory => [run("touch first.txt"), run("touch second.txt"), { name: "Write", input: { file_path: join(directory, "third.txt"), content: "3" } }]);
  const cards: string[] = [], modes: string[] = [];
  const adapter = new ClaudeSdkAdapter({ projectRoot: fixture.directory, mcpServers: [], sessionDirRoot: join(fixture.directory, "sessions"), personAnswersPermissions: true, emit: {
    onSessionUpdate: (_agent, { update }: SessionNotification) => { if (update.sessionUpdate === "current_mode_update") modes.push(update.currentModeId); },
    onAgentStderr: () => {}, onAgentExit: () => {}, onQuestionRequest: () => {},
    onPermissionRequest: (_agent, permissionId, request) => {
      cards.push(request.toolCall.title!);
      // What Claude can't check in Plan needs the person's own look, also in Bypass. They take a little longer than it needs to hold.
      void adapter.setMode({ sessionId: session.sessionId, modeId: "bypass" });
      setTimeout(() => adapter.respondToPermission({ permissionId, response: { outcome: { outcome: "selected", optionId: "allow_once" } } }), 2_300);
    },
  } } as AgentAdapterContext, { queryFn: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
  } }) });
  const { session } = await adapter.newSession({ cwd: fixture.directory, cliBinary: fixture.executable, env: { ...fixture.env, ANTHROPIC_MODEL: "claude-sonnet-4-6", ZEROS_PERMISSION_MODE: "plan" } });
  try {
    await adapter.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Run the offline fixture tools." }] });
    expect([cards, modes]).toEqual([["Bash"], ["bypass"]]);
    expect((await readdir(fixture.directory)).filter(name => name.endsWith(".txt")).sort()).toEqual(["first.txt", "second.txt", "third.txt"]);
    // Its own note, which it adds to the next request.
    expect(fixture.requests.map(request => /exited plan mode/i.test(JSON.stringify(request.messages)))).toEqual([false, true, true, true]);
  } finally { await adapter.dispose(); await fixture.close(); }
}, 30_000);

it("goes on in Bypass once a plan is approved in a chat that was in Bypass before, with no card but the plan's", async () => {
  const fixture = await claudeNativeApi(directory => [...nativePlanSteps("Create two files."),
    { name: "Write", input: { file_path: join(directory, "one.txt"), content: "1" } }, { name: "Bash", input: { command: "touch two.txt", description: "Offline fixture" } }]);
  const cards: string[] = [], modes: string[] = [];
  const adapter = new ClaudeSdkAdapter({ projectRoot: fixture.directory, mcpServers: [], sessionDirRoot: join(fixture.directory, "sessions"), personAnswersPermissions: true, emit: {
    onSessionUpdate: (_agent, { update }: SessionNotification) => { if (update.sessionUpdate === "current_mode_update") modes.push(update.currentModeId); },
    onAgentStderr: () => {}, onAgentExit: () => {}, onQuestionRequest: () => {},
    onPermissionRequest: (_agent, permissionId, request) => {
      cards.push(request.toolCall.title!);
      adapter.respondToPermission({ permissionId, response: { outcome: { outcome: "selected", optionId: "allow_once" } } });
      // As the window does: the mode from before Plan comes right after the yes.
      if (request.toolCall.title === "ExitPlanMode") void adapter.setMode({ sessionId: session.sessionId, modeId: "bypass" });
    },
  } } as AgentAdapterContext, { queryFn: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
  } }) });
  const { session } = await adapter.newSession({ cwd: fixture.directory, cliBinary: fixture.executable, env: { ...fixture.env, ANTHROPIC_MODEL: "claude-sonnet-4-6", ZEROS_PERMISSION_MODE: "plan" } });
  try {
    await adapter.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Run the offline fixture tools." }] });
    expect([cards, modes]).toEqual([["ExitPlanMode"], ["bypass"]]);
    expect((await readdir(fixture.directory)).filter(name => name.endsWith(".txt")).sort()).toEqual(["one.txt", "two.txt"]);
  } finally { await adapter.dispose(); await fixture.close(); }
}, 30_000);
