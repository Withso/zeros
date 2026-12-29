import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, vi } from "vitest";
import type { SessionNotification } from "../../agent-events";
import { claudeNativeApi } from "./claude-native-api";

const HELPER = "Check the offline fixture", NOTE = "Zeros moved this to the background so that you can read a message that just arrived. Nobody asked for it to run in the background. It is still running, and you will be told when it ends. Wait for its result before any step that needs it.";
type Fixture = Awaited<ReturnType<typeof claudeNativeApi>>;
export interface SendNowChat {
  prompt(text: string): Promise<{ stopReason: string }>;
  sendNow(text: string): Promise<unknown>;
  stop(): Promise<void>;
  close(): Promise<void>;
}
/** Opens one chat of this Mac's adapter or of the cloud's driver on the pinned program. */
type Open = (fixture: Fixture, native: (args: { prompt: AsyncIterable<SDKUserMessage> | string; options?: Options }) => ReturnType<typeof query>,
  emit: (event: SessionNotification) => void) => Promise<SendNowChat>;

const waits = (file: string, then: string) => `until [ -e ${file} ]; do sleep 0.1; done; ${then}`;
const said = (request: Fixture["requests"][number]) => request.messages.map(message => ({ role: message.role,
  text: typeof message.content === "string" ? message.content : message.content.map(block => block.text ?? JSON.stringify(block)).join("\n") }));

async function chat(open: Open, steps: Parameters<typeof claudeNativeApi>[0], options: { aside?: Parameters<typeof claudeNativeApi>[1]; env?: Record<string, string>; moving?: () => void; refuseStop?: boolean } = {}) {
  const fixture = await claudeNativeApi(steps, options.aside), updates: SessionNotification["update"][] = [], moves: string[] = [];
  Object.assign(fixture.env, { IS_SANDBOX: "1" }, options.env);
  const native: Parameters<Open>[1] = args => {
    const live = query({ ...args, options: { ...args.options, env: fixture.env, spawnClaudeCodeProcess: fixture.spawnClaudeCodeProcess,
      persistSession: false, settingSources: [], strictMcpConfig: true } });
    const move = live.backgroundTasks.bind(live);
    live.backgroundTasks = id => { const moved = move(id); moves.push(id ?? "all"); options.moving?.(); return moved; };
    if (options.refuseStop) live.stopTask = async () => { throw new Error("stop_task_refused"); };
    return live;
  };
  const session = await open(fixture, native, event => { updates.push(event.update); });
  return { fixture, updates, moves, session, release: (file: string) => writeFile(join(fixture.directory, file), ""),
    close: async () => { await session.close(); await fixture.close(); } };
}
type Snapshot = Extract<SessionNotification["update"], { sessionUpdate: "background_tasks_update" }>;
const inBackground = (updates: SessionNotification["update"][]) =>
  updates.filter((update): update is Snapshot => update.sessionUpdate === "background_tasks_update").at(-1)?.tasks ?? [];

/** A command and a helper hold the turn. Send now moves both; what Claude itself started in the background stays untouched. */
export async function expectSendNowMoves(open: Open): Promise<void> {
  let helped = () => {};
  const helper = new Promise<string>(resolve => { helped = () => resolve("The helper is done."); });
  const run = await chat(open, () => [[
    { name: "Bash", input: { command: waits("own", "echo own result"), description: "Watch the files", run_in_background: true } },
    { name: "Bash", input: { command: `echo printed before; ${waits("go", "echo moved result")}`, description: "Run all the tests" } },
    { name: "Agent", input: { description: "Read the fixture", prompt: HELPER, subagent_type: "general-purpose", run_in_background: false } },
  ]], { aside: request => said(request)[0]?.text.includes(HELPER) ? helper : undefined });
  try {
    const turn = run.session.prompt("Run the offline fixture tools.");
    await vi.waitFor(() => expect(JSON.stringify(run.updates)).toContain("Read the fixture"), 10_000);
    // The command and the helper only end below, so the turn can't have reached the message by itself.
    await expect(run.session.sendNow("Also check the docs.")).resolves.toBe("delivered");
    const read = run.updates.length;
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(run.moves.sort()).toEqual(expect.arrayContaining(["toolu_fixture_1_2", "toolu_fixture_1_3"]));
    expect(run.moves).not.toContain("toolu_fixture_1");
    expect(run.fixture.requests).toHaveLength(2);

    const messages = said(run.fixture.requests[1]!), notes = messages.filter(message => message.text.includes(NOTE));
    expect(messages.some(message => message.role === "user" && message.text.includes("Also check the docs."))).toBe(true);
    // Claude Code marks a hook's words as its own, so they never read as the person's.
    expect(notes.map(message => message.role)).toEqual(notes.map(() => "system"));
    expect(notes.flatMap(message => message.text.match(/PostToolUse:\w+ hook additional context: Zeros moved this/g) ?? []).sort())
      .toEqual(["PostToolUse:Agent hook additional context: Zeros moved this", "PostToolUse:Bash hook additional context: Zeros moved this"]);
    // The translators leave out exactly this text. A kit that words or marks it differently has to fail here.
    expect(JSON.stringify(run.fixture.results.get("toolu_fixture_1_2")?.content)).toMatch(/Command was manually backgrounded by user with ID: \w+\. Output is being written to: \S+/);
    expect(JSON.stringify(run.updates)).not.toMatch(/manually backgrounded by user/);

    const tasks = inBackground(run.updates), shape = (task: object | undefined) => Object.keys(task ?? {}).sort();
    expect(tasks.map(task => task.name).sort()).toEqual(["Read the fixture", "Run all the tests", "Watch the files"]);
    const row = (name: string) => run.updates.find(update => update.sessionUpdate === "tool_call" && update.title === "Background Task" && JSON.stringify(update.rawInput).includes(name));
    expect(shape(tasks.find(task => task.name === "Run all the tests"))).toEqual(shape(tasks.find(task => task.name === "Watch the files")));
    expect(shape(row("Run all the tests"))).toEqual(shape(row("Watch the files")));
    expect(row("Run all the tests")).toMatchObject({ kind: "background_task", status: "in_progress" });
    // The message is recorded when Claude has read it, and the moved command's row belongs below it.
    expect(run.updates.indexOf(row("Run all the tests")!)).toBeGreaterThanOrEqual(read);

    // Both go on, and Claude hears of each end.
    await run.release("go"); helped();
    await vi.waitFor(() => expect(JSON.stringify(run.fixture.requests.at(-1)!.messages)).toMatch(/Run all the tests\\?" completed/), 15_000);
    await vi.waitFor(() => expect(JSON.stringify(run.fixture.requests.at(-1)!.messages)).toContain("The helper is done."), 15_000);
    await vi.waitFor(() => expect(inBackground(run.updates).map(task => task.name)).toEqual(["Watch the files"]), 5_000);
  } finally { helped(); await run.close(); }
}

/** Stop in the moment of the move: the command must end with the turn, not go on hidden in the background, also when
 * Claude Code refuses to end it. The waiting message must not start. */
export async function expectStopEndsMove(open: Open, refuseStop = false): Promise<void> {
  let stopped: Promise<void> | undefined;
  const run = await chat(open, () => [{ name: "Bash", input: { command: `echo $$ > command; ${waits("go", "true")}`, description: "Run all the tests" } }],
    { refuseStop, moving: () => { stopped ??= run.session.stop(); } });
  try {
    const turn = run.session.prompt("Run the offline fixture tools.");
    await vi.waitFor(() => expect(JSON.stringify(run.updates)).toContain("Run all the tests"), 10_000);
    const command = await vi.waitFor(async () => { const id = Number(await readFile(join(run.fixture.directory, "command"), "utf8")); expect(id).toBeGreaterThan(0); return id; }, 10_000);
    const message = run.session.sendNow("Also check the docs.");
    await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" });
    await stopped; await message;
    expect(run.moves).toEqual(["toolu_fixture_1"]);
    // Nothing here lets the command end by itself. Claude Code says that it ended a task a moment before it does. A closed
    // program has two seconds to leave, is killed five seconds later, and takes the command with it.
    await vi.waitFor(() => expect(() => process.kill(command, 0)).toThrow("ESRCH"), 9_000);
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(inBackground(run.updates)).toEqual([]);
    expect(run.fixture.requests).toHaveLength(1);
  } finally { await run.close(); }
}

/** Auto mode's separate check judges the next command by the person's words, and never sees the note among them. */
export async function expectCheckerSeesNoNote(open: Open): Promise<void> {
  const checks: string[] = [];
  const run = await chat(open, () => [
    { name: "Bash", input: { command: waits("go", "echo moved result"), description: "Run all the tests" } },
    { name: "Bash", input: { command: "curl -s http://127.0.0.1:1/x -o x", description: "Fetch the docs" } },
  ], { env: { CLAUDE_CODE_AUTO_MODE_SERVER: "0" }, aside: request => {
    if (request.tools?.some(tool => tool.name === "Bash")) return undefined;
    checks.push(JSON.stringify(request.messages)); return "<severity>0</severity>";
  } });
  try {
    const turn = run.session.prompt("Run the offline fixture tools.");
    await vi.waitFor(() => expect(JSON.stringify(run.updates)).toContain("Run all the tests"), 10_000);
    await run.session.sendNow("Also check the docs.");
    await turn;
    expect(JSON.stringify(run.fixture.requests[1]!.messages)).toContain(NOTE);
    const check = checks.find(value => value.includes("curl"));
    expect(check).toContain("Also check the docs.");
    expect(check).not.toContain("Zeros moved this");
  } finally { await run.close(); }
}
