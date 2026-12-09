import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { CloudV2MessageRowSchema, type CloudV2MessageRow } from "@zeros/protocol/cloud-v2-relay";
import { ClaudeStreamTranslator } from "../../drivers/claude/translator";
import { CodexEventMapper } from "../../drivers/codex/event-mapper";
import { CursorSdkTranslator } from "../../drivers/cursor/translator";
import { SessionStore } from "../session-store";
import { TOOL_OUTPUT_TARGET_BYTES, boundToolNotification, boundToolRow, toolOutputMarker } from "../tool-output";

const rowBytes = (row: CloudV2MessageRow) => Buffer.byteLength(JSON.stringify(row));
const toolRow = (message: Record<string, unknown>): CloudV2MessageRow =>
  ({ msgId: "tool", kind: "tool", createdAt: 1, payload: JSON.stringify({ id: "tool", kind: "tool", toolCallId: "tool", title: "Bash", status: "completed", createdAt: 1, updatedAt: 1, ...message }) });
const textOf = (row: CloudV2MessageRow) => JSON.parse(row.payload).rawOutput as string;
const validUtf8 = (value: string) => Buffer.from(value, "utf8").toString("utf8") === value;

describe("tool output bounds", () => {
  it("uses Conductor's 80%-of-1-MiB target and its marker shape", () => {
    expect(TOOL_OUTPUT_TARGET_BYTES).toBe(838_860);
    expect(toolOutputMarker("rawOutput", 12)).toBe("[Zeros truncated rawOutput; original was 12 bytes.]");
  });

  it("leaves a row at the target whole and cuts one byte over it to fit", () => {
    const base = toolRow({ rawOutput: "" });
    const fill = TOOL_OUTPUT_TARGET_BYTES - rowBytes(base);
    const exact = toolRow({ rawOutput: "x".repeat(fill) });
    expect(rowBytes(exact)).toBe(TOOL_OUTPUT_TARGET_BYTES);
    expect(boundToolRow(exact)).toBe(exact);
    const over = toolRow({ rawOutput: "x".repeat(fill + 1) });
    const cut = boundToolRow(over);
    expect(rowBytes(cut)).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
    expect(rowBytes(cut)).toBeGreaterThan(TOOL_OUTPUT_TARGET_BYTES - 256);
    expect(textOf(cut)).toContain(`\n\n[Zeros truncated rawOutput; original was ${fill + 1} bytes.]\n\n`);
    expect(boundToolRow(exact, 1024)).not.toBe(exact);
  });

  it("splits head and tail evenly", () => {
    const value = `${"h".repeat(600_000)}${"t".repeat(600_000)}`;
    const text = textOf(boundToolRow(toolRow({ rawOutput: value })));
    const [head, tail] = text.split(/\n\n\[Zeros truncated[^\]]*\]\n\n/);
    expect(head).toMatch(/^h+$/);
    expect(tail).toMatch(/^t+$/);
    expect(Math.abs(head!.length - tail!.length)).toBeLessThanOrEqual(1);
  });

  it.each([["emoji", "😀"], ["CJK", "漢"], ["accent", "é"], ["mixed", "a😀漢é"]])("keeps %s output valid UTF-8 at every cut", (_, unit) => {
    const value = unit.repeat(Math.ceil(2_000_000 / unit.length));
    for (const target of [4096, 4097, 4098, 4099, 100_000, TOOL_OUTPUT_TARGET_BYTES]) {
      const cut = boundToolRow(toolRow({ rawOutput: value }), target);
      expect(rowBytes(cut)).toBeLessThanOrEqual(target);
      const text = textOf(cut);
      expect(validUtf8(text)).toBe(true);
      expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
      expect(text).toContain(`original was ${Buffer.byteLength(value)} bytes.`);
      expect(CloudV2MessageRowSchema.safeParse(cut).success).toBe(true);
    }
  });

  it("measures the doubly encoded payload, so quote-heavy JSON output still fits", () => {
    const value = JSON.stringify(Array.from({ length: 200_000 }, (_, index) => ({ key: `"${index}"` })));
    const cut = boundToolRow(toolRow({ rawOutput: value }));
    expect(rowBytes(cut)).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
    expect(textOf(cut)).toContain("[Zeros truncated rawOutput;");
  });

  it("never cuts user prompts, assistant text or tool input", () => {
    const big = "p".repeat(2_000_000);
    for (const row of [
      { msgId: "u", kind: "text", createdAt: 1, payload: JSON.stringify({ id: "u", kind: "text", role: "user", text: big, createdAt: 1 }) },
      { msgId: "a", kind: "text", createdAt: 1, payload: JSON.stringify({ id: "a", kind: "text", role: "agent", text: big, createdAt: 1 }) },
      { msgId: "t", kind: "thinking", createdAt: 1, payload: JSON.stringify({ id: "t", kind: "thinking", text: big, createdAt: 1 }) },
    ]) expect(boundToolRow(row)).toBe(row);
    const input = toolRow({ rawInput: { content: big }, rawOutput: "x".repeat(1_000_000) });
    const cut = JSON.parse(boundToolRow(input).payload);
    expect(cut.rawInput.content).toBe(big);
    expect(cut.rawOutput).toBe(`\n\n${toolOutputMarker("rawOutput", 1_000_000)}\n\n`);
    for (const update of [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: big } },
      { sessionUpdate: "user_message_recorded", message: { id: "u", kind: "text", role: "user", text: big, createdAt: 1 } },
    ]) {
      const notification = { sessionId: "s", update } as unknown as SessionNotification;
      expect(boundToolNotification(notification)).toBe(notification);
    }
  });

  it("keeps structure, small fields and every content kind readable", () => {
    const image = "A".repeat(1_500_000);
    const row = toolRow({
      rawOutput: { exitCode: 2, stdout: "o".repeat(900_000), stderr: "e".repeat(900_000), zerosInputDismissal: "stopped" },
      content: [
        { type: "content", content: { type: "image", mimeType: "image/png", data: image } },
        { type: "content", content: { type: "text", text: "short" } },
        { type: "diff", path: "a.txt", oldText: "o".repeat(400_000), newText: "n".repeat(400_000) },
        { type: "content", content: { type: "resource", resource: { uri: "file:///a", text: "r".repeat(400_000) } } },
      ],
    });
    const cut = boundToolRow(row);
    expect(rowBytes(cut)).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
    const message = JSON.parse(cut.payload);
    expect(message.rawOutput.exitCode).toBe(2);
    expect(message.rawOutput.zerosInputDismissal).toBe("stopped");
    expect(message.rawOutput.stdout).toContain("[Zeros truncated rawOutput.stdout;");
    expect(message.rawOutput.stderr).toContain("[Zeros truncated rawOutput.stderr;");
    expect(message.content[0].content).toEqual({ type: "text", text: expect.stringContaining("[Zeros truncated content.0.image;") });
    expect(message.content[1].content.text).toBe("short");
    expect(message.content[2]).toMatchObject({ type: "diff", path: "a.txt" });
    expect(message.content[3].content.resource.uri).toBe("file:///a");
  });

  it("cuts a live tool update the same way and leaves the original untouched", () => {
    const output = "z".repeat(3_000_000);
    const notification = { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", rawOutput: { output } } } as SessionNotification;
    const cut = boundToolNotification(notification);
    expect(Buffer.byteLength(JSON.stringify(cut))).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
    expect((cut.update as { rawOutput: { output: string } }).rawOutput.output).toContain("[Zeros truncated rawOutput.output; original was 3000000 bytes.]");
    expect((notification.update as { rawOutput: { output: string } }).rawOutput.output).toBe(output);
    const small = { ...notification, update: { ...notification.update, rawOutput: { output: "ok" } } } as SessionNotification;
    expect(boundToolNotification(small)).toBe(small);
  });
});

const BIG = `START${"l".repeat(5 * 1024 * 1024)}END`;
async function through(events: SessionNotification[]) {
  const directory = await mkdtemp(join(tmpdir(), "worker-tool-output-driver-"));
  const store = await SessionStore.open(directory, "fixture");
  try {
    await store.upsert({ id: "chat", folder: "fixture" });
    for (const event of events) await store.fold("chat", event);
    return { live: events.map(event => boundToolNotification(event)), rows: store.history("chat").filter(row => row.kind === "tool") };
  } finally { await store.flush(); await rm(directory, { recursive: true, force: true }); }
}
const expectBounded = async (events: SessionNotification[]) => {
  const tools = events.filter(event => event.update.sessionUpdate === "tool_call" || event.update.sessionUpdate === "tool_call_update");
  expect(tools.some(event => JSON.stringify(event).length > TOOL_OUTPUT_TARGET_BYTES)).toBe(true);
  const { live, rows } = await through(events);
  for (const event of live) expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
  expect(rows.length).toBeGreaterThan(0);
  for (const source of rows) {
    const row = boundToolRow(source);
    expect(rowBytes(row)).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
    expect(CloudV2MessageRowSchema.safeParse(row).success).toBe(true);
  }
  const sent = boundToolRow(rows.at(-1)!).payload;
  expect(sent).toContain("[Zeros truncated ");
  expect(sent).toContain("START");
  expect(sent).toContain("END");
  expect(rows.at(-1)!.payload).toContain(BIG);
};

describe("each driver's tool result mapping", () => {
  it("Claude: a long Bash tool_result", async () => {
    const events: SessionNotification[] = [];
    const translator = new ClaudeStreamTranslator({ sessionId: "s", emit: event => events.push(event) });
    translator.beginProcess(); translator.beginTurn();
    translator.feed({ type: "assistant", uuid: "a", session_id: "n", message: { id: "m", role: "assistant", model: "claude-sonnet-4-6",
      content: [{ type: "tool_use", id: "bash", name: "Bash", input: { command: "cat big.log" } }] } });
    translator.feed({ type: "user", uuid: "r", session_id: "n", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "bash", content: BIG }] },
      tool_use_result: { stdout: BIG, stderr: "", interrupted: false } });
    await expectBounded(events);
  });

  it("Codex: a long commandExecution aggregatedOutput", async () => {
    const events: SessionNotification[] = [];
    const mapper = new CodexEventMapper({ sessionId: "s", emit: event => events.push(event) });
    mapper.startTurn();
    mapper.handle("item/started", { item: { type: "commandExecution", id: "cmd", command: "cat big.log", status: "inProgress" } });
    mapper.handle("item/completed", { item: { type: "commandExecution", id: "cmd", command: "cat big.log", status: "completed", exitCode: 0, aggregatedOutput: BIG } });
    await expectBounded(events);
  });

  it("Cursor: a large generated image, while shell and MCP output stay within the driver's own bounds", async () => {
    const events: SessionNotification[] = [];
    const translator = new CursorSdkTranslator({ sessionId: "s", emit: event => events.push(event) });
    translator.feed({ type: "tool_call", call_id: "image", name: "generateImage", status: "completed", args: { description: "START a chart END" },
      result: { status: "success", value: { filePath: "/tmp/chart.png", imageData: "A".repeat(3 * 1024 * 1024) } } });
    const { live, rows } = await through(events);
    for (const event of live) expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
    const sent = JSON.parse(boundToolRow(rows.at(-1)!).payload);
    expect(sent.content).toEqual([{ type: "content", content: { type: "text", text: expect.stringMatching(/^\[Zeros truncated content\.0\.image; original was \d+ bytes\.\]$/) } }]);
    expect(JSON.parse(rows.at(-1)!.payload).content[0].content.data).toHaveLength(3 * 1024 * 1024);

    const bounded: SessionNotification[] = [];
    const again = new CursorSdkTranslator({ sessionId: "s", emit: event => bounded.push(event) });
    again.feed({ type: "tool_call", call_id: "shell", name: "shell", status: "completed", args: { command: "cat big.log" },
      result: { status: "success", value: { exitCode: 0, stdout: BIG } } });
    again.feed({ type: "tool_call", call_id: "mcp", name: "mcp", status: "completed", args: { providerIdentifier: "logs", toolName: "read", args: {} },
      result: { status: "success", value: { content: [{ type: "text", text: { text: BIG } }], structuredContent: { log: BIG } } } });
    const shell = await through(bounded);
    expect(shell.rows.length).toBe(2);
    for (const row of shell.rows) expect(boundToolRow(row)).toBe(row);
    for (const [index, event] of bounded.entries()) expect(shell.live[index]).toBe(event);
  });
});
