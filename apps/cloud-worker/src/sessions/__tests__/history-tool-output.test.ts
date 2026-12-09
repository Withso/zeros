import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CloudV2MessageRowSchema, type CloudV2MessageRow } from "@zeros/protocol/cloud-v2-relay";
import { SessionStore } from "../session-store";
import { HistoryMirror } from "../history-mirror";
import { TOOL_OUTPUT_TARGET_BYTES } from "../tool-output";
import { FakeRelay, WORKSPACE_KEY } from "../../__tests__/worker-fixtures";

const FIVE_MB = 5 * 1024 * 1024;

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "worker-tool-output-"));
  const store = await SessionStore.open(directory, WORKSPACE_KEY);
  await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "Output" });
  const cleanup = async () => { await store.flush(); await rm(directory, { recursive: true, force: true }); };
  return { store, cleanup };
}

const output = `HEAD${"a".repeat(FIVE_MB)}TAIL`;
const foldResult = async (store: SessionStore) => {
  await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call", toolCallId: "bash", title: "Bash", kind: "execute", status: "in_progress", rawInput: { command: "cat big.log" } } });
  await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call_update", toolCallId: "bash", status: "completed",
    content: [{ type: "content", content: { type: "text", text: output } }], rawOutput: { stdout: output, exitCode: 0 } } });
};
const toolRows = (rows: readonly CloudV2MessageRow[]) => rows.filter(row => row.kind === "tool");

it("sends a 5 MB tool result to the control plane cut to Conductor's target, head and tail kept, the store keeping it whole", async () => {
  const { store, cleanup } = await setup();
  const relay = new FakeRelay(); relay.connected = true;
  const mirror = new HistoryMirror(store, relay);
  try {
    mirror.connect(); await mirror.flush();
    await foldResult(store);
    await mirror.flush();
    const sent = toolRows(relay.frames.flatMap(frame => frame.t === "history" ? frame.messages?.rows ?? [] : []));
    expect(sent.length).toBeGreaterThan(0);
    for (const row of sent) {
      expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
      expect(CloudV2MessageRowSchema.safeParse(row).success).toBe(true);
    }
    const message = JSON.parse(sent.at(-1)!.payload);
    expect(message.rawInput).toEqual({ command: "cat big.log" });
    expect(message.rawOutput.exitCode).toBe(0);
    const text = message.content[0].content.text as string;
    expect(text.startsWith("HEAD")).toBe(true);
    expect(text.endsWith("TAIL")).toBe(true);
    expect(text).toContain(`[Zeros truncated content.0.text; original was ${FIVE_MB + 8} bytes.]`);
    // The VM's copy, which the agent and its resume read, is untouched.
    const kept = JSON.parse(toolRows(store.history("chat")).at(-1)!.payload);
    expect(kept.content[0].content.text).toBe(output);
    expect(kept.rawOutput.stdout).toBe(output);
  } finally { await mirror.dispose(); await cleanup(); }
});

it("batches a 5 MB tool result in one request the control plane accepts", async () => {
  const { store, cleanup } = await setup();
  const batches: CloudV2MessageRow[][] = [];
  const transport = { send: async () => true, sendHistoryBatch: async (frames: Array<{ messages?: { rows: CloudV2MessageRow[] } }>) => {
    batches.push(frames.flatMap(frame => frame.messages?.rows ?? [])); return true;
  } } as never;
  const mirror = new HistoryMirror(store, transport, () => true, value => value, undefined, () => true);
  try {
    mirror.connect(); await mirror.flush();
    await foldResult(store);
    await mirror.flush();
    const rows = toolRows(batches.flat());
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
  } finally { await mirror.dispose(); await cleanup(); }
});

it("stamps a replacement's digest over the cut rows the control plane stores", async () => {
  const { store, cleanup } = await setup();
  await foldResult(store);
  const relay = new FakeRelay(); relay.connected = true;
  const digests: string[] = [];
  const transport = Object.assign(relay, { historyDigests: async () => ({ chats: [] }) });
  const mirror = new HistoryMirror(store, transport, () => true, value => value, { enabled: () => true, restored: () => false });
  try {
    mirror.connect(); await mirror.flush();
    for (const frame of relay.frames) if (frame.t === "history" && frame.messages?.digest) digests.push(frame.messages.digest);
    expect(digests).toHaveLength(1);
    // A reconnect that reads back that digest finds the chat current and sends nothing.
    relay.frames = [];
    const again = new HistoryMirror(store, Object.assign(relay, { historyDigests: async () => ({ chats: [{ chatId: "chat", digest: digests[0]! }] }) }),
      () => true, value => value, { enabled: () => true, restored: () => false });
    try {
      again.connect(); await again.flush();
      expect(relay.frames.filter(frame => frame.t === "history")).toEqual([]);
    } finally { await again.dispose(); }
  } finally { await mirror.dispose(); await cleanup(); }
});
