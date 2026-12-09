import { expect, it } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { Agents } from "../agents";
import { SessionStore } from "../sessions/session-store";
import { TOOL_OUTPUT_TARGET_BYTES } from "../sessions/tool-output";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { FakeDriver, browserFrame, config } from "./worker-fixtures";

it("relays a 5 MB tool result to watchers cut, while the VM's store keeps it whole", async () => {
  const fixture = await repositoryFixture();
  const store = await SessionStore.open(fixture.state, fixture.scope.key);
  const driver = new FakeDriver();
  const frames: BridgeMessage[] = [];
  const client = { id: "fixture", send: async (frame: BridgeMessage) => { frames.push(frame); } };
  const agents = new Agents(store, fixture.scope, { codex: () => driver }, { ...config, workspace: fixture.scope.workspace }, client.send, () => {});
  try {
    await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: fixture.root, workspaceId: fixture.scope.workspace.id }) as BridgeMessage);
    const created = frames.find(frame => frame.type === "AGENT_SESSION_CREATED") as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>;
    const prompt = "p".repeat(2 * 1024 * 1024);
    await agents.handle(client, browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId: created.session.sessionId, userMessageId: "opening",
      prompt: [{ type: "text", text: prompt }] }) as BridgeMessage);
    await expect.poll(() => driver.prompts.length).toBe(1);
    const output = `HEAD${"o".repeat(5 * 1024 * 1024)}TAIL`;
    driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: output } });
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "bash", title: "Bash", kind: "execute", status: "in_progress" });
    driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "bash", status: "completed", rawOutput: output,
      content: [{ type: "content", content: { type: "text", text: output } }] });
    const updates = () => frames.flatMap(frame => frame.type === "AGENT_SESSION_UPDATE" ? [frame.notification] : []);
    await expect.poll(() => updates().some(update => update.update.sessionUpdate === "tool_call_update")).toBe(true);
    const tool = updates().find(update => update.update.sessionUpdate === "tool_call_update")!;
    expect(Buffer.byteLength(JSON.stringify(tool))).toBeLessThanOrEqual(TOOL_OUTPUT_TARGET_BYTES);
    const update = tool.update as { rawOutput: string; content: Array<{ content: { text: string } }> };
    expect(update.rawOutput.startsWith("HEAD") && update.rawOutput.endsWith("TAIL")).toBe(true);
    expect(update.rawOutput).toContain("[Zeros truncated rawOutput;");
    // Assistant text and the user's prompt are never cut.
    const answer = updates().find(update => update.update.sessionUpdate === "agent_message_chunk")!;
    expect((answer.update as { content: { text: string } }).content.text).toBe(output);
    expect(store.history("chat").map(row => JSON.parse(row.payload)).find(message => message.id === "opening")?.text).toBe(prompt);
    await expect.poll(() => store.history("chat").map(row => JSON.parse(row.payload)).find(message => message.kind === "tool")?.rawOutput).toBe(output);
    driver.complete();
  } finally { await agents.closeChat("chat", true); await store.flush(); }
});
