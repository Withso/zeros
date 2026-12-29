import { expect, it } from "vitest";
import { createMessage } from "@zeros/protocol/messages";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";
import { parseInboundBridgeWebSocketFrame } from "../../../renderer/platform/bridge/runtime-client";
import { engineMessageJson } from "../local";

function command(output: string) {
  return createMessage({ type: "AGENT_SESSION_UPDATE", agentId: "codex", source: "engine",
    notification: { sessionId: "run", update: { sessionUpdate: "tool_call_update", toolCallId: "cmd",
      status: "completed", rawOutput: { output, exitCode: 0 },
      content: [{ type: "content", content: { type: "text", text: output } }] } } });
}

it("keeps ordinary updates byte-for-byte and leaves the usable output for older windows", () => {
  const small = command("ok");
  expect(engineMessageJson(small)).toBe(JSON.stringify(small));
  const text = "out".repeat(4000);
  const large = command(text);
  const frame = engineMessageJson(large);
  expect(frame.split(text)).toHaveLength(2);
  expect(JSON.parse(frame).notification.update.content[0].content.text).toBe(text);
  expect(parseInboundBridgeWebSocketFrame(frame)).toEqual(large);
  expect(large.notification.update).toMatchObject({ rawOutput: { output: text, exitCode: 0 } });
});

it("reports a terminal status without requesting a nonexistent row when no result was stored", () => {
  const unsaved = command("大".repeat(Math.ceil(MAX_BRIDGE_FRAME_BYTES / 3)));
  const frame = engineMessageJson(unsaved);
  expect(Buffer.byteLength(frame)).toBeLessThan(1024);
  const parsed = parseInboundBridgeWebSocketFrame(frame);
  expect(parsed).not.toHaveProperty("localToolResult");
  expect(parsed).toMatchObject({ notification: { update: {
    status: "completed", toolCallId: "cmd", content: [{ content: { text: "This result is too large." } }],
  } } });
});
