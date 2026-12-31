import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";
import { ClaudeDriver } from "../driver";
import { ClaudeStreamTranslator } from "../translator";
import { SessionStore } from "../../../sessions/session-store";
import { movedText, streams } from "./fixtures/streams";
import { input, text } from "./fake-query";

const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock("node:crypto", async original => ({ ...await original<object>(), randomUUID: () => `00000000-0000-4000-8000-${String(++ids.next).padStart(12, "0")}` }));
const localPath = fileURLToPath(new URL("../../../../../desktop/src/engine/agents/adapters/claude/translator.ts", import.meta.url));
const { ClaudeStreamTranslator: LocalTranslator } = await import(localPath);

for (const fixture of streams) it(`native SDK → driver → persisted rows: ${fixture.name}`, async () => {
  vi.spyOn(Date, "now").mockReturnValue(1000);
  const expected: SessionNotification[] = [];
  ids.next = 0;
  const local: ClaudeStreamTranslator = new LocalTranslator({ sessionId: input.sessionId, streamPartials: true, emit: (event: SessionNotification) => expected.push(event) });
  local.beginProcess(); ids.next++; // The driver's outbound user UUID precedes beginTurn.
  local.beginTurn();
  let terminal: { error: string | null; stopReason: string; usage: unknown } | undefined;
  for (const frame of fixture.frames) {
    local.feed(frame);
    if (!terminal && frame.type === "result" && frame.user_message_uuid === "@input") terminal = { error: local.terminalError, stopReason: local.stopReason, usage: local.turnUsage };
  }
  const directory = await mkdtemp(join(tmpdir(), "zeros-claude-parity-"));
  const actual: SessionNotification[] = []; ids.next = 0;
  const driver = new ClaudeDriver({ executable: fileURLToPath(new URL("./fixtures/cli.mjs", import.meta.url)), environment: { PATH: process.env.PATH, HOME: directory } });
  driver.onEvent(event => actual.push(event));
  try {
    await driver.open({ ...input, cwd: directory });
    const response = await driver.prompt(text(`fixture:${JSON.stringify(fixture.frames)}`)).catch((error: unknown) => error);
    await expect.poll(() => actual).toEqual(JSON.parse(JSON.stringify(expected)));
    if (terminal!.error) expect(response).toBeInstanceOf(Error);
    else expect(response).toMatchObject({ stopReason: terminal!.stopReason, ...(terminal!.usage ? { usage: terminal!.usage } : {}) });
    let random = 0; vi.spyOn(Math, "random").mockImplementation(() => ++random / 1000);
    const folded = expected.reduce<AgentMessage[]>((messages, event) => applyUpdate(messages, event), []); random = 0;
    const store = await SessionStore.open(join(directory, "state"), "fixture");
    await store.upsert({ id: "chat", folder: "fixture", agentId: "claude" });
    for (const event of actual) await store.fold("chat", event);
    await store.flush();
    const reopened = await SessionStore.open(join(directory, "state"), "fixture");
    expect(reopened.window("chat").messages).toEqual(folded.map(message => ({ msgId: message.id, kind: message.kind, payload: JSON.stringify(message), createdAt: message.createdAt })));
  } finally { await driver.dispose(); await rm(directory, { recursive: true, force: true }); }
});

it("places Claude's compaction summary like Local: held, on a settled row, dropped with a failure", () => {
  vi.spyOn(Date, "now").mockReturnValue(1000);
  const status = (fields: object) => ({ type: "system", subtype: "status", ...fields });
  const compacting = status({ status: "compacting" }), succeeded = status({ status: null, compact_result: "success" });
  const failed = status({ status: null, compact_result: "failed" });
  const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 168_000 } };
  const steps = [compacting, "held", succeeded, boundary, compacting, succeeded, "early", boundary, compacting, boundary, "late",
    boundary, "alone", "next", boundary, compacting, "dropped", failed, compacting, boundary, "last"];
  const run = (Translator: typeof ClaudeStreamTranslator) => {
    const events: SessionNotification[] = []; ids.next = 0;
    const translator = new Translator({ sessionId: input.sessionId, emit: event => events.push(event) });
    translator.beginTurn();
    for (const step of steps) if (typeof step === "string") translator.noteCompactionSummary(`<summary>${step}</summary>`); else translator.feed(step);
    return events;
  };
  const actual = run(ClaudeStreamTranslator);
  expect(actual).toEqual(run(LocalTranslator));
  const rows = actual.reduce<AgentMessage[]>((messages, event) => applyUpdate(messages, event), []);
  expect(rows.map(row => row.kind === "tool" && row.content?.map(item => item.type === "content" && item.content.type === "text" && item.content.text)))
    .toEqual([["held"], ["early"], ["late"], ["alone"], ["next"], undefined, ["last"]]);
});

it.each(["late success", "late command", "aborted_tools", "child"])("keeps Local and Cloud in step for %s", scenario => {
  for (const Translator of [ClaudeStreamTranslator, LocalTranslator]) {
    const events: SessionNotification[] = [];
    const t = new Translator({ sessionId: input.sessionId, emit: (e: SessionNotification) => events.push(e) });
    const run = (name: string, id: string) => ({ type: "tool_use", name, id, input: { command: "sleep 60" } });
    t.beginTurn();
    if (scenario === "child") t.feed({ type: "assistant", message: { content: [run("Agent", "parent")] } });
    if (scenario === "late command") t.endActivity();
    t.feed({ type: "assistant", ...(scenario === "child" && { parent_tool_use_id: "parent" }), message: { content: [run("Bash", "cmd")] } });
    if (scenario === "aborted_tools") t.feed({ type: "result", terminal_reason: "aborted_tools", is_error: true });
    else if (scenario !== "late command") t.endActivity();
    if (scenario.startsWith("late")) t.feed({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "cmd", is_error: scenario === "late command", content: "done" },
    ] } });
    const rows = events.reduce<AgentMessage[]>((list, event) => applyUpdate(list, event), []).filter(m => m.kind === "tool");
    expect(rows).toHaveLength(scenario === "child" ? 2 : 1);
    for (const row of rows) expect(row).toMatchObject({ status: "completed",
      rawOutput: scenario === "late success" ? "done" : { _zerosToolCompletion: "stopped" } });
  }
});

it("shows what a moved command printed, and keeps the same words when a command prints them itself", () => {
  const moved = streams.find(stream => stream.name.startsWith("a command moved by Send now"))!;
  for (const Translator of [ClaudeStreamTranslator, LocalTranslator as typeof ClaudeStreamTranslator]) {
    const updates: SessionNotification["update"][] = [];
    const translator = new Translator({ sessionId: input.sessionId, streamPartials: true, emit: event => updates.push(event.update) });
    translator.beginProcess(); translator.beginTurn();
    for (const frame of moved.frames) translator.feed(frame);
    const results = updates.flatMap(update => update.sessionUpdate === "tool_call_update" && update.status === "completed" && typeof update.rawOutput === "string" ? [update] : []);
    expect(results.map(update => update.rawOutput)).toEqual(["Started 3 suites", movedText]);
    expect(results.map(update => update.content)).toEqual(["Started 3 suites", movedText].map(text => [{ type: "content", content: { type: "text", text } }]));
  }
});
