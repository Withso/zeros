import { expect, it } from "vitest";
import { CLOUD_MCP_TOOL_CALL_CODE } from "@zeros/protocol/cloud-v2-relay";
import { mcpFailureNotice } from "./failure";

const cloud = { source: "mcp" as const, serverId: "33333333-3333-4333-8333-333333333333", reason: "sign-in-required" as const };

it("marks only the agent's own failed call for a chat toast and keys the two cases apart", () => {
  const call = mcpFailureNotice("session", cloud, "Linear", "tool-call", 1);
  expect(call.key).toBe(`${cloud.serverId}:sign-in-required:tool-call`);
  expect(call.notification.update).toMatchObject({ sessionUpdate: "error_notice", code: CLOUD_MCP_TOOL_CALL_CODE, cloud,
    message: "Linear needs sign-in. Connect the server to continue.", recoverable: true, severity: "warning", at: 1 });
  const start = mcpFailureNotice("session", cloud, "Linear", undefined, 1);
  expect(start.key).toBe(`${cloud.serverId}:sign-in-required`);
  expect(start.notification.update).not.toHaveProperty("code");
});
