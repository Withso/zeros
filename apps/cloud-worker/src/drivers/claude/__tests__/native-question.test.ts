import { query } from "@anthropic-ai/claude-agent-sdk";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { claudeNativeApi, nativePlanSteps, nativeQuestionInput } from "../../../../../../packages/protocol/src/__tests__/fixtures/claude-native-api";
import { ClaudeDriver } from "../driver";
import { text } from "./fake-query";

it.each([true, false])("runs Full access through the pinned native tool loop with question support=%s", async supported => {
  const fixture = await claudeNativeApi(directory => [
    { name: "Write", input: { file_path: join(directory, "output.txt"), content: "ordinary tool ran" } },
    { name: "Bash", input: { command: "printf native-fixture", description: "Offline fixture output" } },
    { name: "AskUserQuestion", input: nativeQuestionInput },
  ]);
  const onQuestion = vi.fn(async () => ({ outcome: { outcome: "answered" as const, answers: [{ questionId: "q0", selectedOptionIds: ["o1"], freeText: "only for headings" }] } }));
  const onPermission = vi.fn(async () => ({ outcome: { outcome: "cancelled" as const } }));
  const hooks: string[] = [];
  const driver = new ClaudeDriver({ executable: fixture.executable, query: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
    hooks: { ...args.options.hooks, ...(args.options.hooks?.PreToolUse ? { PreToolUse: args.options.hooks.PreToolUse.map(matcher => ({ ...matcher,
      hooks: matcher.hooks.map(callback => async (...params) => { hooks.push(params[0].hook_event_name === "PreToolUse" ? params[0].tool_name : "other"); return callback(...params); }),
    })) } : {}) },
  } }) });
  try {
    await driver.open({ sessionId: "native-question", cwd: fixture.directory, model: "claude-sonnet-4-6", apiKey: "offline-native-fixture-key",
      ...(supported ? { onQuestion, onPermission } : {}) });
    await expect(driver.prompt(text("Run the offline fixture tools."))).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(await readFile(join(fixture.directory, "output.txt"), "utf8")).toBe("ordinary tool ran");
    expect(fixture.results.get("toolu_fixture_1")?.is_error).toBeFalsy();
    expect(fixture.results.get("toolu_fixture_2")?.is_error).toBeFalsy();
    expect(onPermission).not.toHaveBeenCalled();
    expect(fixture.requests[0].tools?.some(tool => tool.name === "AskUserQuestion")).toBe(supported);
    if (supported) {
      expect(onQuestion).toHaveBeenCalledOnce(); expect(hooks).toEqual(["AskUserQuestion"]);
      expect(fixture.results.get("toolu_fixture_3")?.is_error).toBeFalsy();
      const result = JSON.stringify(fixture.results.get("toolu_fixture_3")?.content);
      expect(result).toContain("Blue, only for headings");
      expect(result.match(/only for headings/g)).toHaveLength(1);
    } else { expect(onQuestion).not.toHaveBeenCalled(); expect(hooks).toEqual([]); }
  } finally { await driver.dispose(); await fixture.close(); }
}, 30_000);

/** A plan and then two steps, in the pinned native tool loop. `answer`: what the person does with the plan's card. */
async function planned(settings: object, answer: (driver: ClaudeDriver) => string | Promise<string>) {
  const fixture = await claudeNativeApi(directory => [
    ...nativePlanSteps("Create output.txt with offline contents."),
    { name: "Write", input: { file_path: join(directory, "output.txt"), content: "approved once" } },
    { name: "Bash", input: { command: "touch second.txt", description: "Offline fixture" } },
  ]);
  const cards: string[] = [], plans: unknown[] = [], modes: string[] = [];
  const driver = new ClaudeDriver({ executable: fixture.executable, query: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
    settings: { ...(args.options.settings as object), ...settings },
  } }) });
  driver.onEvent(({ update }) => { if (update.sessionUpdate === "current_mode_update") modes.push(update.currentModeId); });
  try {
    await driver.open({ sessionId: "native-plan", cwd: fixture.directory, model: "claude-sonnet-4-6", modeId: "plan", apiKey: "offline-native-fixture-key",
      onPermission: async request => {
        cards.push(request.toolCall.title ?? "");
        // Claude writes the plan to a file of its own first.
        if (request.toolCall.title !== "ExitPlanMode") return { outcome: { outcome: "selected", optionId: JSON.stringify(request.toolCall.rawInput).includes("/plans/") ? "allow_once" : "reject_once" } };
        plans.push((request.toolCall.rawInput as { plan?: unknown } | undefined)?.plan);
        return { outcome: { outcome: "selected", optionId: await answer(driver) } };
      } });
    await expect(driver.prompt(text("Run the offline fixture tools."))).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(plans).toEqual(["Create output.txt with offline contents."]);
    return { cards, modes, made: (await readdir(fixture.directory)).filter(name => name.endsWith(".txt")).sort(), left: !fixture.results.get("toolu_fixture_2")?.is_error };
  } finally { await driver.dispose(); await fixture.close(); }
}

it.each([false, true])("runs what follows an approved plan in the same turn without a card (picker changed with it=%s)", async picker => {
  let changed: Promise<unknown> | undefined;
  const f = await planned({}, driver => { if (picker) changed = driver.setMode("bypass").then(() => "changed", (error: Error) => error.message); return "allow_once"; });
  expect([f.cards, f.made, f.left, f.modes.at(-1), await changed]).toEqual([["ExitPlanMode"], ["output.txt", "second.txt"], true, "bypass", picker ? "changed" : undefined]);
}, 30_000);

it("runs a plan that is approved after the picker was changed", async () => {
  const f = await planned({}, async driver => { await driver.setMode("bypass"); return "allow_once"; });
  expect([f.cards, f.made, f.modes.at(-1)]).toEqual([["ExitPlanMode"], ["output.txt", "second.txt"], "bypass"]);
}, 30_000);

it("still asks after an approved plan where the person has a rule to ask", async () => {
  const f = await planned({ permissions: { ask: ["Write"] } }, () => "allow_once");
  expect([f.cards, f.made, f.modes.at(-1)]).toEqual([["Write", "ExitPlanMode", "Write"], ["second.txt"], "bypass"]);
}, 30_000);

it("stays in Plan, and asks, after a plan that the person declined", async () => {
  const f = await planned({}, () => "reject_once");
  expect([f.cards, f.made, f.modes]).toEqual([["ExitPlanMode", "Write", "Bash"], [], []]);
}, 30_000);

it("asks for each step of an approved plan where Claude's settings forbid Full access, and doesn't call it that", async () => {
  let changed: Promise<unknown> | undefined;
  const f = await planned({ permissions: { disableBypassPermissionsMode: "disable" } }, driver => { changed = driver.setMode("bypass").catch((error: Error) => error.message); return "allow_once"; });
  expect([f.cards, f.made, f.left, f.modes, await changed]).toEqual([["ExitPlanMode", "Write", "Bash"], [], true, [], "Full access is turned off in Claude’s settings."]);
}, 30_000);

const planOver = /exited plan mode/i, noticed = (request: { messages: unknown }) => planOver.test(JSON.stringify(request.messages));

it("lets Claude leave Plan and act without a card once the person chooses Full access during a turn, but keeps their ask rules", async () => {
  const run = (command: string) => ({ name: "Bash", input: { command, description: "Offline fixture" } });
  const fixture = await claudeNativeApi(() => [run("touch first.txt"), run("touch second.txt"), run("touch third.txt && touch asked.txt"), run("touch asked.txt")]);
  const cards: string[] = [], modes: string[] = [];
  const driver = new ClaudeDriver({ executable: fixture.executable, query: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
    settings: { ...(args.options.settings as object), permissions: { ask: ["Bash(touch asked.txt)"] } },
  } }) });
  driver.onEvent(({ update }) => { if (update.sessionUpdate === "current_mode_update") modes.push(update.currentModeId); });
  try {
    await driver.open({ sessionId: "native-mode", cwd: fixture.directory, model: "claude-sonnet-4-6", modeId: "plan", apiKey: "offline-native-fixture-key",
      onPermission: async request => {
        cards.push((request.toolCall.rawInput as { command: string }).command);
        if (cards.length > 1) return { outcome: { outcome: "selected", optionId: "reject_once" } };
        await driver.setMode("bypass");
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      } });
    await expect(driver.prompt(text("Run the offline fixture tools."))).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(cards).toEqual(["touch first.txt", "touch third.txt && touch asked.txt", "touch asked.txt"]);
    expect((await readdir(fixture.directory)).filter(name => name.endsWith(".txt")).sort()).toEqual(["first.txt", "second.txt"]);
    expect([noticed(fixture.requests[0]), noticed(fixture.requests[2]), modes.at(-1)]).toEqual([false, true, "bypass"]);
  } finally { await driver.dispose(); await fixture.close(); }
}, 30_000);

it("stays in Plan when Claude's settings forbid Full access, and says so", async () => {
  const fixture = await claudeNativeApi(directory => ["a.txt", "b.txt"].map(name => ({ name: "Write", input: { file_path: join(directory, name), content: name } })));
  const said: unknown[] = [];
  const driver = new ClaudeDriver({ executable: fixture.executable, query: args => query({ ...args, options: {
    ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess, persistSession: false, settingSources: [], strictMcpConfig: true,
    settings: { ...(args.options.settings as object), permissions: { disableBypassPermissionsMode: "disable" } },
  } }) });
  let cards = 0;
  try {
    await driver.open({ sessionId: "native-forbidden", cwd: fixture.directory, model: "claude-sonnet-4-6", modeId: "plan", apiKey: "offline-native-fixture-key",
      onPermission: async () => {
        if (!cards++) said.push(await driver.setMode("bypass").then(() => "changed", (error: Error) => error.message));
        return { outcome: { outcome: "selected", optionId: "reject_once" } };
      } });
    await driver.prompt(text("Run the offline fixture tools."));
    expect([said, cards]).toEqual([["Full access is turned off in Claude’s settings."], 2]);
    expect(fixture.requests.some(noticed)).toBe(false);
  } finally { await driver.dispose(); await fixture.close(); }
}, 30_000);
