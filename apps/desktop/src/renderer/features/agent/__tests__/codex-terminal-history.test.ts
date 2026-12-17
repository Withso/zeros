import { describe, expect, it } from "vitest";
import type { BackgroundTask } from "@zeros/protocol/agent-events";
import { endCodexTerminals, MAX_ENDED_CODEX_TERMINALS } from "../codex-terminal-history";

const terminal = (taskId: string, startedAt = 1_000): BackgroundTask => ({
  taskId, name: `cmd ${taskId}`, taskType: "codex_terminal", command: `cmd ${taskId}`, startedAt, updatedAt: startedAt,
});

describe("endCodexTerminals", () => {
  it("records Codex terminals that left the snapshot, newest first", () => {
    const first = endCodexTerminals([terminal("a"), terminal("b")], [terminal("b")], undefined, 5_000);
    expect(first).toEqual([{ taskId: "a", command: "cmd a", startedAt: 1_000, endedAt: 5_000 }]);
    const second = endCodexTerminals([terminal("b")], [], first, 6_000);
    expect(second?.map((entry) => entry.taskId)).toEqual(["b", "a"]);
  });

  it("keeps the same reference when nothing ended", () => {
    const history = [{ taskId: "a", command: "cmd a", startedAt: 1_000, endedAt: 5_000 }];
    expect(endCodexTerminals([terminal("b")], [terminal("b")], history, 6_000)).toBe(history);
    expect(endCodexTerminals([], [], undefined, 6_000)).toBeUndefined();
  });

  it("ignores other task types and terminals without a command", () => {
    const agent: BackgroundTask = { taskId: "w", name: "Explore", taskType: "local_agent", command: "x", startedAt: 1, updatedAt: 1 };
    const bare: BackgroundTask = { taskId: "n", name: "Background terminal", taskType: "codex_terminal", startedAt: 1, updatedAt: 1 };
    expect(endCodexTerminals([agent, bare], [], undefined, 5_000)).toBeUndefined();
  });

  it("drops an ended entry when the task is live again", () => {
    const history = [{ taskId: "a", command: "cmd a", startedAt: 1_000, endedAt: 5_000 }];
    expect(endCodexTerminals([], [terminal("a")], history, 6_000)).toEqual([]);
  });

  it("stays bounded", () => {
    const previous = Array.from({ length: MAX_ENDED_CODEX_TERMINALS + 5 }, (_, index) => terminal(`t${index}`));
    expect(endCodexTerminals(previous, [], undefined, 5_000)).toHaveLength(MAX_ENDED_CODEX_TERMINALS);
  });
});
