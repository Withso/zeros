import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "@zeros/protocol/agent-events";
import { REMOTE_AGENT_TEXT_LIMITS, REMOTE_AGENT_TODOS_MAX, RemoteAgentUpdateSchema } from "@zeros/protocol/remote-agents";
import { clipped, HOST_TOOL_CONTENT_BUDGET, remotePath, remoteToolUpdate } from "../agent-updates";

const posix = { checkout: "/home/ada/work/repo", home: "/home/ada", platform: "linux" as const };
const windows = { checkout: "C:\\Users\\Ada\\work\\repo", home: "C:\\Users\\Ada", platform: "win32" as const };
const tool = (fields: Record<string, unknown>) => ({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Tool", ...fields }) as SessionUpdate;

describe("remote paths", () => {
  it("shows the checkout's paths relative to it and the home's under ~, and leaves out every other", () => {
    expect(remotePath("/home/ada/work/repo/src/a.ts", posix)).toBe("src/a.ts");
    expect(remotePath("src/./a.ts", posix)).toBe("src/a.ts");
    expect(remotePath("/home/ada/.config/x", posix)).toBe("~/.config/x");
    expect(remotePath("/home/adam/x", posix)).toBeNull();
    expect(remotePath("/home/ada/work/repo", posix)).toBeNull();
    expect(remotePath("/etc/passwd", posix)).toBeNull();
    expect(remotePath("../outside", posix)).toBeNull();
    expect(remotePath("/home/ada/work/repo/../../.ssh/id", posix)).toBeNull();
    expect(remotePath("a\0b", posix)).toBeNull();
  });

  it("normalizes Windows paths: either slash, any letter case, and always / in the result", () => {
    expect(remotePath("C:\\Users\\Ada\\work\\repo\\src\\a.ts", windows)).toBe("src/a.ts");
    expect(remotePath("c:/users/ada/WORK/repo/src/a.ts", windows)).toBe("src/a.ts");
    expect(remotePath("C:\\Users\\Ada\\AppData\\x.json", windows)).toBe("~/AppData/x.json");
    expect(remotePath("src\\b.ts", windows)).toBe("src/b.ts");
    expect(remotePath("D:\\other\\c.ts", windows)).toBeNull();
    expect(remotePath("C:\\Users\\Adam\\c.ts", windows)).toBeNull();
    expect(remotePath("\\\\server\\share\\c.ts", windows)).toBeNull();
    // On Linux a backslash is part of the name, which a controller can't take.
    expect(remotePath("src\\b.ts", posix)).toBeNull();
  });
});

describe("remote tool updates", () => {
  it("keeps only fields version 4 carries, with titles showing the folders as . and ~", () => {
    const update = remoteToolUpdate(tool({
      title: "Read C:\\Users\\Ada\\work\\repo\\README.md", kind: "read", status: "in_progress", rawInput: { secret: "x" }, rawOutput: "y",
      locations: [{ path: "C:\\Users\\Ada\\work\\repo\\README.md", line: 0 }],
    }), windows);
    expect(update).toEqual({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read .\\README.md", kind: "read", status: "in_progress", locations: [{ path: "README.md" }] });
    expect(RemoteAgentUpdateSchema.safeParse(update).success).toBe(true);
    expect(remoteToolUpdate(tool({ kind: "shell" }), posix)).toEqual({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Tool" });
    expect(remoteToolUpdate({ sessionUpdate: "usage_update" } as unknown as SessionUpdate, posix)).toBeNull();
    expect(remoteToolUpdate(tool({ toolCallId: "x".repeat(129) }), posix)).toBeNull();
  });

  it("names the file of a read that the provider gives only in the tool's input, and nothing else of that input", () => {
    const read = (rawInput: unknown, more: object = {}) => (remoteToolUpdate(tool({ kind: "read", rawInput, ...more }), posix) as { locations?: unknown }).locations;
    expect(read({ file_path: "/home/ada/work/repo/src/a.ts", offset: 40, command: "cat src/a.ts" })).toEqual([{ path: "src/a.ts" }]);
    expect(read({ path: "/home/ada/.config/x" })).toEqual([{ path: "~/.config/x" }]);
    expect(read({ file_path: "/etc/passwd" })).toBeUndefined();
    expect(read({ file_path: 7 })).toBeUndefined();
    expect(read({ file_path: "/home/ada/work/repo/a.ts" }, { locations: [{ path: "b.ts", line: 3 }] })).toEqual([{ path: "b.ts", line: 3 }]);
    expect(read({ file_path: "/home/ada/work/repo/a.ts" }, { kind: "execute" })).toBeUndefined();
  });

  it("names a diff too large to send, counts what it leaves out, and drops output that can't fit", () => {
    const big = "x".repeat(REMOTE_AGENT_TEXT_LIMITS.diff + 1);
    const update = remoteToolUpdate(tool({
      content: [{ type: "diff", path: "/home/ada/work/repo/a.ts", newText: big },
        ...Array.from({ length: 20 }, (_, index) => ({ type: "content", content: { type: "text", text: `line ${index}` } }))],
    }), posix) as { content: Array<{ type: string; text?: string }> };
    expect(update.content[0]).toEqual({ type: "text", text: "The changes to a.ts are too large to show here." });
    expect(update.content).toHaveLength(16);
    expect(update.content.at(-1)).toEqual({ type: "text", text: "6 more results not shown." });
    // Sixteen full outputs exceed what one update keeps: the first ones fit, the rest are counted.
    const full = "y".repeat(REMOTE_AGENT_TEXT_LIMITS.toolText);
    const heavy = remoteToolUpdate(tool({ content: Array.from({ length: 16 }, () => ({ type: "content", content: { type: "text", text: full } })) }), posix) as
      { content: Array<{ type: string; text: string }> };
    expect(heavy.content.map(item => item.text.length)).toEqual([full.length, full.length, full.length, full.length, "12 more results not shown.".length]);
    expect(heavy.content.at(-1)!.text).toBe("12 more results not shown.");
    // A diff that would take more than the room left is named instead.
    const tight = remoteToolUpdate(tool({ content: [
      ...Array.from({ length: 3 }, () => ({ type: "content", content: { type: "text", text: full } })),
      { type: "diff", path: "/home/ada/work/repo/a.ts", oldText: "o".repeat(10_000), newText: "n".repeat(10_000) },
    ] }), posix) as { content: Array<{ type: string; text?: string }> };
    expect(tight.content.at(-1)).toEqual({ type: "text", text: "The changes to a.ts are too large to show here." });
    expect(JSON.stringify(tight).length).toBeLessThan(HOST_TOOL_CONTENT_BUDGET + 1024);
  });

  it("keeps the start and the end of long output, with the exact count between them", () => {
    const output = `${"a".repeat(30_000)}${"b".repeat(30_000)}\u{1F600}`;
    const update = remoteToolUpdate(tool({ content: [{ type: "content", content: { type: "text", text: output } }] }), posix) as
      { content: Array<{ text: string }> };
    const text = update.content[0]!.text;
    expect(text.length).toBeLessThanOrEqual(REMOTE_AGENT_TEXT_LIMITS.toolText);
    const [, head, hidden, tail] = /^(a+)\n… \((\d+) more characters not shown\) …\n(b+\u{1F600})$/u.exec(text)!;
    expect(head!.length + Number(hidden) + tail!.length).toBe(output.length);
    expect(clipped("\u{1F600}".repeat(100), 60)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(clipped("short", 60)).toBe("short");
  });

  it("carries a finished plan while the person hasn't decided, and then what came of it", () => {
    const plan = { kind: "switch_mode", rawInput: { plan: "# Plan\n\nLook at /srv/checkout/app.ts" } };
    expect(remoteToolUpdate({ sessionUpdate: "tool_call_update", toolCallId: "p", ...plan, status: "pending" } as never, { checkout: "/srv/checkout", home: "/home/ada" }, { plans: true }))
      .toEqual({ sessionUpdate: "tool_call_update", toolCallId: "p", title: "ExitPlanMode", kind: "switch_mode", status: "pending", content: [{ type: "text", text: "# Plan\n\nLook at /srv/checkout/app.ts" }] });
    expect(remoteToolUpdate({ sessionUpdate: "tool_call_update", toolCallId: "p", ...plan, status: "completed", content: [{ type: "content", content: { type: "text", text: "Approved" } }] } as never, { checkout: "/srv/checkout", home: "/home/ada" }, { plans: true }))
      .toMatchObject({ status: "completed", content: [{ type: "text", text: "Approved" }] });
    const other = (title: string) => remoteToolUpdate({ sessionUpdate: "tool_call", toolCallId: "o", title, kind: "other", status: "completed", rawInput: { plan: "Steps" } } as never, { checkout: "/srv/checkout", home: "/home/ada" }, { plans: true });
    expect([other("Creating plan"), other("Save")]).toMatchObject([{ title: "Creating plan", content: [{ type: "text", text: "Steps" }] }, {}]);
    expect(other("Save")).not.toHaveProperty("content");
    // Codex asks to widen its permissions under the same kind.
    expect(remoteToolUpdate({ sessionUpdate: "tool_call", toolCallId: "c", title: "Expand permissions", kind: "switch_mode", rawInput: { reason: "network" } } as never, { checkout: "/srv/checkout", home: "/home/ada" }, { plans: true })).not.toHaveProperty("content");
  });

  it("carries a plan's items and says how many it left out", () => {
    const todos = Array.from({ length: REMOTE_AGENT_TODOS_MAX + 5 }, (_, index) => ({ content: `step ${index}`, status: "pending" }));
    const update = remoteToolUpdate(tool({ rawInput: { todos } }), posix) as { todos: Array<{ content: string }> };
    expect(update.todos).toHaveLength(REMOTE_AGENT_TODOS_MAX);
    expect(update.todos.at(-1)).toEqual({ content: "6 more items not shown", status: "pending" });
  });
});
