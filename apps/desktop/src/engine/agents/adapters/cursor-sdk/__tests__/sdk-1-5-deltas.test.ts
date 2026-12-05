import { InteractionUpdateSchema } from "@cursor/sdk";
import { describe, expect, it } from "vitest";
import { CursorSdkTranslator } from "../translator";
import type { SessionNotification } from "../../../types";

function translator(contextWindow?: () => number | undefined) {
  const events: SessionNotification[] = [];
  const mapper = new CursorSdkTranslator({ sessionId: "s", emit: event => events.push(event), ...(contextWindow ? { contextWindow } : {}) });
  return { mapper, events, updates: () => events.map(event => event.update) };
}
const shell = (type: "tool-call-started" | "tool-call-completed", result?: unknown) => InteractionUpdateSchema.parse({
  type, callId: "call-1", modelCallId: "m1", toolCall: { type: "shell", args: { command: "pnpm test" }, ...(result ? { result } : {}) },
});
const chunk = (content: string, stream: "stdout" | "stderr" = "stdout") =>
  InteractionUpdateSchema.parse({ type: "shell-tool-call-delta", callId: "call-1", modelCallId: "m1", stream, content });
const call = (inputTokens: number) => InteractionUpdateSchema.parse({ type: "model-call-completed", modelCallId: "m1",
  usage: { inputTokens, outputTokens: 7, cacheReadTokens: 100, cacheWriteTokens: 0 } });

describe("Cursor SDK 1.5 interaction deltas", () => {
  it("publishes each model call's prompt size against the selected window", () => {
    const { mapper, updates } = translator(() => 256_000);
    mapper.feedDelta(call(48_200));
    mapper.feedDelta(call(51_000));
    expect(updates()).toEqual([
      { sessionUpdate: "usage_update", size: 256_000, used: 48_200 },
      { sessionUpdate: "usage_update", size: 256_000, used: 51_000 },
    ]);
  });

  it("reports used tokens without a window when Cursor has not confirmed one", () => {
    const { mapper, updates } = translator(() => undefined);
    mapper.feedDelta(call(9_000));
    expect(updates()).toEqual([{ sessionUpdate: "usage_update", size: 0, used: 9_000 }]);
  });

  it("leaves context readings to the root run (a translator without a window source)", () => {
    const { mapper, events } = translator();
    mapper.feedDelta(call(9_000));
    expect(events).toEqual([]);
  });

  it("streams a running shell's output in arrival order and lets the result replace it", () => {
    const { mapper, updates } = translator();
    mapper.feedDelta(shell("tool-call-started"));
    mapper.feedDelta(chunk("RUN  v4\n"));
    mapper.feedDelta(chunk("warn: slow\n", "stderr"));
    const live = updates().filter(update => update.sessionUpdate === "tool_call_update");
    expect(live.map(update => (update as { rawOutput?: unknown }).rawOutput)).toEqual(["RUN  v4\n", "RUN  v4\nwarn: slow\n"]);
    expect(live.every(update => (update as { status?: string }).status === "in_progress")).toBe(true);
    mapper.feedDelta(shell("tool-call-completed", { status: "success", value: { stdout: "Tests 3 passed", stderr: "", exitCode: 0, signal: "", executionTime: 12 } }));
    const final = updates().at(-1) as { status?: string; rawOutput?: unknown };
    expect(final.status).toBe("completed");
    expect(JSON.stringify(final.rawOutput)).toContain("Tests 3 passed");
    // Late chunks for a finished call are ignored.
    const count = updates().length;
    mapper.feedDelta(chunk("late"));
    expect(updates()).toHaveLength(count);
  });

  it("caps live shell output and ignores output for an unknown call", () => {
    const { mapper, updates } = translator();
    mapper.feedDelta(chunk("orphan"));
    expect(updates()).toEqual([]);
    mapper.feedDelta(shell("tool-call-started"));
    mapper.feedDelta(chunk("x".repeat(30_000)));
    mapper.feedDelta(chunk("more"));
    const live = updates().filter(update => update.sessionUpdate === "tool_call_update");
    expect(live).toHaveLength(1);
    expect((live[0] as { rawOutput: string }).rawOutput).toHaveLength(20_001);
  });
});

describe("Grep results on the pinned 1.5.5 schema", () => {
  it("renders content, files and count results the SDK's own schema accepts", async () => {
    const { cursorSearchOutput } = await import("../../../../../renderer/features/agent/renderers/search-output");
    const completed = InteractionUpdateSchema.parse({
      type: "tool-call-completed", callId: "grep-1", modelCallId: "m1",
      toolCall: { type: "grep", args: { pattern: "id:", path: "src", outputMode: "content" }, result: { status: "success", value: {
        workspaceResults: {
          "/workspace": { type: "content", output: { matches: [
            { file: "src/a.ts", lineNumber: 8, line: "id: value", beforeContext: ["// before"] },
          ], totalMatches: 3 } },
          "/other": { type: "files", output: { files: ["src/b.ts"], count: 2 } },
        },
        activeEditorResult: { type: "count", output: { counts: [{ file: "src/c.ts", count: 4 }], total: 4 } },
      } } },
    });
    const { mapper, updates } = translator();
    mapper.feedDelta(completed);
    const tool = updates().find(update => update.sessionUpdate === "tool_call") as { rawOutput?: unknown; kind?: string };
    expect(tool.kind).toBe("search");
    expect(cursorSearchOutput(tool.rawOutput)).toBe([
      "/workspace", "  // before", "src/a.ts:8: id: value", "2 more matches not included.",
      "/other", "src/b.ts", "1 more files not included.",
      "Active editor", "src/c.ts: 4 matches",
    ].join("\n"));
  });
});
