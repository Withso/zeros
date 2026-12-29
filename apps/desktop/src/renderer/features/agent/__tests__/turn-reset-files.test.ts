import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import type { TurnInfo } from "@zeros/protocol/turns";
import { turnRowCache, turnRowKey } from "@/renderer/state/read-caches";
import { filesFromTurnOnward } from "../turn-reset-files";

const file = (path: string) => ({ path, status: "modified" as const, additions: 1, deletions: 1 });
const prompt = (id: string, extra: Partial<AgentMessage> = {}) =>
  ({ id, kind: "text", role: "user", text: id, createdAt: 1, ...extra }) as unknown as AgentMessage;
const reply = (id: string) => ({ id, kind: "text", role: "assistant", text: id, createdAt: 1 }) as unknown as AgentMessage;
const row = (turnId: string, paths: string[]) => ({ turnId, files: paths.map(file) }) as unknown as TurnInfo;

afterEach(() => turnRowCache.clear());

describe("files from a turn onward", () => {
  it("keeps skipped rows out of the count across the span and names them once", () => {
    const movie = (path: string) => ({ ...file(path), tooLarge: true });
    const messages = [prompt("first", { turnSummary: { files: [file("x.ts"), file("y.ts"), movie("filter-demo.mov")] } as never })];
    expect(filesFromTurnOnward("chat", "first", messages)).toEqual({
      count: 2, hint: "filter-demo.mov is too large to reset. It stays as it is.",
    });
    messages.push(prompt("second", { turnSummary: { files: [movie("x.ts"), movie("filter-demo.mov"), movie("z.mov")] } as never }));
    expect(filesFromTurnOnward("chat", "first", messages)).toEqual({
      count: 1, hint: "3 files are too large to reset. They stay as they are.",
    });
  });

  it("shortens a long name without hiding its extension", () => {
    const movie = { ...file("folder/a-very-long-video-filename-from-the-camera.mov"), tooLarge: true };
    const messages = [prompt("first", { turnSummary: { files: [movie] } as never })];
    expect(filesFromTurnOnward("chat", "first", messages).hint)
      .toBe("a-very-long-…mera.mov is too large to reset. It stays as it is.");
  });

  it("counts each file once across this turn and every later one", () => {
    turnRowCache.setData(turnRowKey("chat", "t1"), row("t1", ["a.ts", "b.ts"]));
    turnRowCache.setData(turnRowKey("chat", "t2"), row("t2", ["b.ts", "c.ts"]));
    turnRowCache.setData(turnRowKey("chat", "t0"), row("t0", ["old.ts"]));
    const messages = [prompt("t0"), reply("r0"), prompt("t1"), reply("r1"), prompt("t2"), reply("r2")];
    expect(filesFromTurnOnward("chat", "t1", messages)).toEqual({ count: 3 });
    expect(filesFromTurnOnward("chat", "t2", messages)).toEqual({ count: 2 });
  });

  it("reads a cloud turn's recorded summary when no row is loaded", () => {
    const messages = [prompt("t1", { turnSummary: { files: [file("x.ts")] } as never }), reply("r1")];
    expect(filesFromTurnOnward("chat", "t1", messages)).toEqual({ count: 1 });
  });

  it("counts the turn's own row when its prompt is outside the loaded window", () => {
    turnRowCache.setData(turnRowKey("chat", "t9"), row("t9", ["a.ts"]));
    expect(filesFromTurnOnward("chat", "t9", [])).toEqual({ count: 1 });
  });
});

it("counts later sent prompts and distinct resettable files, hiding the last edit's controls", async () => {
  const { editScope } = await import("../turn-reset-files");
  turnRowCache.setData(turnRowKey("chat", "t1"), row("t1", ["a.ts", "b.ts"]));
  turnRowCache.setData(turnRowKey("chat", "t2"), row("t2", ["b.ts", "c.ts"]));
  const messages = [prompt("t1"), reply("r1"), prompt("t2"), reply("r2"), prompt("t3"), reply("r3"), prompt("future", { queued: true })];
  expect(editScope("chat", "t1", messages)).toMatchObject({ later: 2, count: 3 });
  expect(editScope("chat", "t2", messages)).toMatchObject({ later: 1, count: 2 });
  expect(editScope("chat", "t3", messages).later).toBe(0);
});

it("does not offer files from a later turn when editing an older message without a turn", async () => {
  const { editScope } = await import("../turn-reset-files");
  turnRowCache.setData(turnRowKey("chat", "new"), row("new", ["a.ts"]));
  expect(editScope("chat", "old", [prompt("old"), prompt("new")])).toMatchObject({ count: 0, later: 1 });
});
