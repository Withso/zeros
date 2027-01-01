import { randomUUID } from "node:crypto";
import type { Options, query as nativeQuery, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, vi } from "vitest";
import type { SessionNotification } from "../../agent-events";

type Native = (args: { prompt: AsyncIterable<SDKUserMessage> | string; options?: Options }) => ReturnType<typeof nativeQuery>;
export interface ScriptedChat {
  prompt(text: string): Promise<{ stopReason: string }>;
  steer(text: string, sendNow?: boolean): Promise<unknown>;
  stop(): Promise<void>;
  close(): Promise<void>;
  /** Answers the open card: allows the call, or picks the first choice. */
  answer(): void;
}
export type OpenScripted = (native: Native, mode: "asks" | "full", emit: (event: SessionNotification) => void) => Promise<ScriptedChat>;

/** Claude Code by hand: what it says, and what it is asked. */
function claude(backgroundTasks: ((id: string) => Promise<boolean>) | undefined, stopTask: () => Promise<void> = async () => {}) {
  const said: object[] = [], heard: SDKUserMessage[] = [], calls: string[] = [], interrupts: unknown[] = [];
  let wake = () => {}, open = true, options: Options = {};
  const native = ((args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    options = args.options;
    void (async () => { for await (const message of args.prompt) heard.push(message); })();
    const stream = (async function* () {
      while (open) { while (said.length) yield said.shift()!; if (open) await new Promise<void>(resolve => { wake = resolve; }); }
    })();
    return Object.assign(stream, {
      interrupt: async (how: unknown) => { calls.push("interrupt"); interrupts.push(how); return { still_queued: [], cancelled: [] }; },
      stopTask: async (id: string) => { calls.push(`stop ${id}`); await stopTask(); }, close: () => { calls.push("close"); open = false; wake(); },
      ...(backgroundTasks ? { backgroundTasks: async (id: string) => { calls.push(`move ${id}`); return backgroundTasks(id); } } : {}),
      setPermissionMode: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {}, supportedModels: async () => [], supportedCommands: async () => [],
    });
  }) as unknown as Native;
  const say = async (...frames: object[]) => { said.push(...frames); wake(); await vi.advanceTimersByTimeAsync(0); };
  return { native, heard, calls, interrupts, say, options: () => options, moves: () => calls.filter(call => call.startsWith("move ")),
    runs: async (id: string) => say({ type: "assistant", message: { id: `message-${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "pnpm test" } }] } },
      { type: "system", subtype: "task_started", task_id: `task-${id}`, tool_use_id: id, task_type: "local_bash", is_backgrounded: false }),
    reads: async (index: number, state = "started") => say({ type: "command_lifecycle", state, command_uuid: heard[index]!.uuid }),
    results: async (frame: object) => say({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", num_turns: 1, result: "Done.", uuid: randomUUID(), ...frame }) };
}
/** One chat whose turn waits for the command A. */
export async function startScripted(open: OpenScripted, mode: "asks" | "full" = "full", backgroundTasks: (id: string) => Promise<boolean> = async () => true, stopTask?: () => Promise<void>) {
  const updates: SessionNotification["update"][] = [];
  const live = claude(backgroundTasks, stopTask), chat = await open(live.native, mode, event => { updates.push(event.update); }), turn = chat.prompt("Run the tests.");
  await vi.advanceTimersByTimeAsync(0);
  await live.say({ type: "system", subtype: "init", session_id: live.options().sessionId ?? "native", capabilities: ["interrupt_cancel_queued_v1"] });
  await live.runs("A");
  return { ...live, chat, turn, updates, end: async () => { await chat.close(); await turn; } };
}

/** What Claude Code answers when it won't end a moved command. */
export const stopFailures: Array<[string, () => Promise<void>]> = [
  ["is refused", async () => { throw new Error("stop_task_refused"); }],
  ["gets no answer", () => new Promise(() => {})],
];
const background = { origin: { kind: "task-notification" } };

const asks: Record<string, (options: Options) => Promise<unknown>> = {
  approval: options => options.canUseTool!("Bash", { command: "pnpm install" }, { signal: new AbortController().signal, toolUseID: "card", requestId: "card" }),
  question: options => { const [matcher] = options.hooks!.PreToolUse!.filter(entry => entry.matcher === "^AskUserQuestion$");
    return matcher!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_use_id: "card", tool_input: { questions: [{ question: "Which?", header: "Which", multiSelect: false, options: [{ label: "One", description: "1" }, { label: "Two", description: "2" }] }] } } as never,
      "card", { signal: new AbortController().signal }); },
  form: options => options.onElicitation!({ serverName: "fixture", message: "Which?", mode: "form", requestedSchema: { type: "object", properties: { name: { type: "string", title: "Name" } } } } as never, { signal: new AbortController().signal, requestId: "card" }),
};

/** The same behavior on this Mac and in the cloud, with scripted native frames and fake time. */
export const sendNowCases: Array<[string, (open: OpenScripted) => Promise<void>]> = [
  ["leaves the command alone when the message isn't marked as Send now", async open => {
    const f = await startScripted(open), message = f.chat.steer("Also the docs.");
    await vi.advanceTimersByTimeAsync(20_000); expect(f.moves()).toEqual([]);
    await f.reads(1); await expect(message).resolves.toBe("delivered"); await f.end();
  }],
  ...(["an older program", "background work switched off"] as const).map((kind): [string, (open: OpenScripted) => Promise<void>] => [`waits as before with ${kind}`, async open => {
    const live = claude(kind === "an older program" ? undefined : async () => { throw new Error("Background tasks are disabled in this session."); });
    const chat = await open(live.native, "full", () => {}), turn = chat.prompt("Run the tests."); await vi.advanceTimersByTimeAsync(0);
    await live.runs("A"); let settled = false;
    const message = chat.steer("Also the docs.", true).then(outcome => { settled = true; return outcome; });
    await vi.advanceTimersByTimeAsync(20_000); await live.runs("B"); await vi.advanceTimersByTimeAsync(20_000);
    expect(live.moves()).toEqual(kind === "an older program" ? [] : ["move A"]); expect(settled).toBe(false);
    await live.reads(1); await expect(message).resolves.toBe("delivered"); await chat.close(); await turn;
  }]),
  ...Object.entries(asks).map(([kind, ask]): [string, (open: OpenScripted) => Promise<void>] => [`moves nothing while the person's ${kind} card is open, then does`, async open => {
    const f = await startScripted(open, kind === "question" ? "full" : "asks"), card = ask(f.options());
    await vi.advanceTimersByTimeAsync(0);
    const message = f.chat.steer("Also the docs.", true); await vi.advanceTimersByTimeAsync(40_000); expect(f.moves()).toEqual([]);
    f.chat.answer(); await card; await vi.advanceTimersByTimeAsync(0); expect(f.moves()).toEqual(["move A"]);
    await f.reads(1); await message; await f.end();
  }]),
  ["leaves the next command where it is once Claude has read the message", async open => {
    const f = await startScripted(open), message = f.chat.steer("Also the docs.", true);
    await vi.advanceTimersByTimeAsync(0); expect(f.moves()).toEqual(["move A"]);
    await f.reads(1); await message; await f.runs("B"); await vi.advanceTimersByTimeAsync(20_000);
    expect(f.moves()).toEqual(["move A"]); await f.end();
  }],
  ...(["Claude's next words", "the end of the chat"] as const).map((until): [string, (open: OpenScripted) => Promise<void>] => [`shows a moved command's row below the message, with ${until}`, async open => {
    const f = await startScripted(open), message = f.chat.steer("Also the docs.", true); await vi.advanceTimersByTimeAsync(0);
    await f.say({ type: "system", subtype: "task_updated", task_id: "task-A", patch: { is_backgrounded: true } });
    const rows = () => f.updates.filter(update => update.sessionUpdate === "tool_call" && update.kind === "background_task");
    expect(f.updates.at(-1)).toMatchObject({ sessionUpdate: "background_tasks_update", tasks: [{ taskId: "task-A" }] }); expect(rows()).toEqual([]);
    await f.reads(1); await message; expect(rows()).toEqual([]);
    if (until === "the end of the chat") { await f.end(); expect(rows()).toHaveLength(1); return; }
    await f.say({ type: "assistant", message: { id: "words", role: "assistant", content: [{ type: "text", text: "The docs are fine." }] } });
    expect(f.updates.filter(update => rows().includes(update) || update.sessionUpdate === "agent_message_chunk").map(update => update.sessionUpdate)).toEqual(["tool_call", "agent_message_chunk"]);
    await f.end();
  }]),
  ["ends its attempts when the chat closes", async open => {
    const f = await startScripted(open, "full", async () => false), message = f.chat.steer("Also the docs.", true);
    await vi.advanceTimersByTimeAsync(2_500); expect(f.moves()).toHaveLength(3);
    await f.end(); await message; expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000); expect(f.moves()).toHaveLength(3);
  }],
  ["ends the command with Stop while the message is unread, after the interrupt", async open => {
    const f = await startScripted(open), message = f.chat.steer("Also the docs.", true); await vi.advanceTimersByTimeAsync(0);
    const stopped = f.chat.stop(); await vi.advanceTimersByTimeAsync(6_000); await stopped; await message;
    expect(f.calls.slice(0, 3)).toEqual(["move A", "interrupt", "stop task-A"]); await f.end();
  }],
  ["ends the command with Stop in the moment of the move", async open => {
    let moved = (_done: boolean) => {};
    const f = await startScripted(open, "full", () => new Promise(resolve => { moved = resolve; })), message = f.chat.steer("Also the docs.", true);
    await vi.advanceTimersByTimeAsync(0); const stopped = f.chat.stop(); moved(true);
    await vi.advanceTimersByTimeAsync(6_000); await stopped; await message;
    expect(f.calls.slice(0, 3)).toEqual(["move A", "interrupt", "stop task-A"]); await f.end();
  }],
  ...stopFailures.map(([kind, stopTask]): [string, (open: OpenScripted) => Promise<void>] => [`ends the process with Stop when ending the moved command ${kind}`, async open => {
    const f = await startScripted(open, "full", undefined, stopTask), message = f.chat.steer("Also the docs.", true); await vi.advanceTimersByTimeAsync(0);
    const stopped = f.chat.stop(); await vi.advanceTimersByTimeAsync(6_000); await stopped; await message;
    expect(f.calls).toEqual(["move A", "interrupt", "stop task-A", "close"]); await expect(f.turn).resolves.toMatchObject({ stopReason: "cancelled" }); await f.end();
  }]),
  ["asks with Stop that no waiting message starts", async open => {
    const f = await startScripted(open), message = f.chat.steer("Also the docs."); await vi.advanceTimersByTimeAsync(0);
    const stopped = f.chat.stop(); await vi.advanceTimersByTimeAsync(6_000); await stopped; await message;
    expect(f.interrupts).toEqual([{ cancelQueued: true }]); await f.end();
  }],
  ["still ends the command with Stop when one of two messages goes back", async open => {
    const f = await startScripted(open), first = f.chat.steer("Also the docs.", true), second = f.chat.steer("And the login page.", true);
    await vi.advanceTimersByTimeAsync(0); await f.reads(1, "refused"); await expect(first).resolves.toBe("queued");
    const stopped = f.chat.stop(); await vi.advanceTimersByTimeAsync(6_000); await stopped; await second;
    expect(f.calls.slice(0, 3)).toEqual(["move A", "interrupt", "stop task-A"]); await f.end();
  }],
  ["moves no command of a later turn for a message that the last one left unread", async open => {
    const f = await startScripted(open), message = f.chat.steer("Also the docs.", true); await vi.advanceTimersByTimeAsync(0);
    await f.results({ user_message_uuid: f.heard[0]!.uuid, queued_turn_count: 1 }); await expect(f.turn).resolves.toMatchObject({ stopReason: "end_turn" });
    const next = f.chat.prompt("Then the tests again."); await vi.advanceTimersByTimeAsync(0);
    await f.runs("B"); await vi.advanceTimersByTimeAsync(20_000); expect(f.moves()).toEqual(["move A"]);
    await f.reads(1); await expect(message).resolves.toBe("delivered"); await f.end(); await next;
  }],
  ...([["an empty acknowledgement", { ...background, num_turns: 0, result: "" }], ["the result", background]] as const).map(([kind, frame]): [string, (open: OpenScripted) => Promise<void>] => [
    `still moves the turn's command after ${kind} of other background work`, async open => {
      const f = await startScripted(open); await f.results(frame);
      const message = f.chat.steer("Also the docs.", true); await vi.advanceTimersByTimeAsync(0); expect(f.moves()).toEqual(["move A"]);
      await f.reads(1); await message; await f.end();
    }]),
  ["treats a moved command like other background work once Claude has read the message", async open => {
    const f = await startScripted(open), message = f.chat.steer("Also the docs.", true); await vi.advanceTimersByTimeAsync(0);
    await f.reads(1); await message; const stopped = f.chat.stop(); await vi.advanceTimersByTimeAsync(6_000); await stopped;
    expect(f.calls.filter(call => call.startsWith("stop "))).toEqual([]); await f.end();
  }],
];
