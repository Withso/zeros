import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { ErrorNoticeUpdate } from "@zeros/protocol/agent-events";
import { acpLimit, acpReason } from "../acp/failure";
import { antigravityApiKeyDir } from "./launch";
import { MCP_LOCAL_GATEWAY, mcpGatewayServerKey } from "../../../../../shared/mcp-tool-identity";

const planInput = z.object({
  Path: z.string(),
  Content: z.string().optional(),
  ArtifactMetadata: z.object({ UserFacing: z.literal(true) }),
});
const childRole = z.object({ Role: z.string().min(1) });

export function enrichAntigravityUpdate(
  update: Record<string, unknown>,
  nativeSessionId: string,
  home = homedir(),
): void {
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update"
  )
    return;
  if (update.name === "invoke_subagent") {
    update.kind = "subagent";
    const input = childRole.safeParse(update.rawInput);
    if (input.success) update.title = input.data.Role;
    return;
  }

  if (
    update.name !== "write_file" ||
    update.status !== "completed" ||
    !z.string().uuid().safeParse(nativeSessionId).success
  )
    return;
  const input = planInput.safeParse(update.rawInput);
  if (!input.success) return;
  const path = input.data.Path;
  const suffix = join(
    "antigravity-cli",
    "brain",
    nativeSessionId,
    "implementation_plan.md",
  );
  if (
    path !== join(home, ".gemini", suffix) &&
    path !== join(antigravityApiKeyDir(), suffix)
  )
    return;

  // Preserve the provider's diff. The read-only review uses bytes from the
  // completed write and never grants filesystem authority outside the checkout.
  const content: unknown[] = Array.isArray(update.content)
    ? update.content
    : [];
  const diff = content.find(
    (item) =>
      item &&
      typeof item === "object" &&
      "type" in item &&
      item.type === "diff" &&
      "path" in item &&
      item.path === path,
  );
  const text =
    diff && typeof diff === "object" && "newText" in diff
      ? diff.newText
      : input.data.Content;
  if (typeof text !== "string" || Buffer.byteLength(text) > 1024 * 1024) return;
  update.content = [
    ...content,
    {
      type: "content",
      content: {
        type: "resource",
        resource: {
          uri: pathToFileURL(path).href,
          mimeType: "text/markdown",
          text,
        },
      },
    },
  ];
}

const mcpCall = z.object({ ServerName: z.string(), ToolName: z.string().min(1), Arguments: z.record(z.string(), z.unknown()) });

/** agy names an MCP tool `mcp_<server>_<tool>` and reports its calls as kind
 * other; 1.6 calls each by `call_mcp_tool`, as kind execute. Mark one an MCP
 * call, titled by the server it reached as the shared reader spells it
 * (`mcp__<server>__<tool>`), so its row reads as one and a failed call earns
 * the chat's notice (B1). `servers`: the MCP servers this chat gave agy, by
 * name; the longest that fits wins. */
export function markAntigravityMcpCall(update: Record<string, unknown>, servers: readonly string[]): void {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
  const names = [...new Set([MCP_LOCAL_GATEWAY, ...servers])];
  const mark = (server: string, tool: string) => {
    update.kind = "mcp";
    update.title = `mcp__${mcpGatewayServerKey(server)}__${tool}`;
  };
  const call = update.name === "call_mcp_tool" ? mcpCall.safeParse(update.rawInput) : undefined;
  if (call?.success && names.includes(call.data.ServerName)) {
    mark(call.data.ServerName, call.data.ToolName);
    update.rawInput = call.data.Arguments;
    return;
  }
  if (typeof update.name !== "string" || !update.name.startsWith("mcp_")) return;
  const native = update.name.slice("mcp_".length);
  const server = names.sort((a, b) => b.length - a.length)
    .find((name) => native.length > name.length + 1 && native.startsWith(`${name}_`));
  if (server) mark(server, native.slice(server.length + 1));
}

// agy reports a turn it could not start as an ordinary agent message, e.g.
// "\n⚠ agent executor error: building toolbox: …" or "\n⚠ INVALID_ARGUMENT (code 400): …".
const NATIVE_FAILURE = /^\n?⚠ (agent executor error|failed to construct executor|([A-Z][A-Z_]+) \(code \d{3}\)):/;

function mcpToolLabel(native?: string): string | undefined {
  if (!native || !/^[\w.-]+$/.test(native)) return;
  const gateway = /^mcp_zeros-gateway_(.+?)__(.+)$/.exec(native);
  const tool = gateway?.[2] ?? native.replace(/^mcp_/, "");
  const server = gateway?.[1]?.replaceAll("_", " ");
  if (acpReason(tool) !== tool || (server && acpReason(server) !== server)) return;
  return server ? `"${tool}" from ${server}` : `"${tool}"`;
}

/** The error notice for a native message that reports a turn agy could not start. */
export function antigravityFailureNotice(update: Record<string, unknown>): ErrorNoticeUpdate | undefined {
  if (update.sessionUpdate !== "agent_message_chunk") return undefined;
  const content = update.content as { type?: unknown; text?: unknown } | undefined;
  if (content?.type !== "text" || typeof content.text !== "string") return undefined;
  const match = NATIVE_FAILURE.exec(content.text);
  if (!match) return undefined;
  const tool = mcpToolLabel(/tool "([^"]+)"/.exec(content.text)?.[1]);
  const conflict = mcpToolLabel(/tool name conflict: [^"]*"([^"]+)"/.exec(content.text)?.[1]);
  const reason = acpReason(content.text.slice(match[0].length));
  const message = conflict
    ? `Antigravity found two MCP tools named ${conflict}, so it stopped before replying. Turn one of them off in Settings → MCP.`
    : /building toolbox/.test(content.text) && tool
      ? `Antigravity couldn't load the MCP tool ${tool}, so it stopped before replying. Turn that tool or its server off in Settings → MCP.`
      : /function_declarations/.test(content.text)
        ? "Gemini rejected an MCP tool's description, so Antigravity stopped before replying. Turn recently added MCP tools off in Settings → MCP to find it."
        : reason || `Antigravity stopped before replying (${match[2] ?? match[1]}).`;
  return { sessionUpdate: "error_notice", noticeId: randomUUID(), severity: "error", message,
    ...(acpLimit(reason, match[2]) && { failureKind: "rate-limited" }) };
}
