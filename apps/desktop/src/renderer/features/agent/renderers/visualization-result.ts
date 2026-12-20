import { DESIGN_MCP_SERVER } from "@zeros/protocol/composer-mode";
import type { AgentToolMessage } from "../use-agent-session";
import { toolRecord } from "./native-tool-presentation";
import { productToolCall, workspaceToolCall } from "./workspace-tool-presentation";

function operation(tool: AgentToolMessage) {
  return (workspaceToolCall(tool) ?? productToolCall(tool, DESIGN_MCP_SERVER))?.name;
}

export function visualizationLabel(tool: AgentToolMessage) {
  switch (operation(tool)) {
    case "visualize_create": return "Prepare visualization";
    case "visualize_compile": return "Validate visualization";
    case "visualize_present": return "Show visualization";
    case "artifact_present": return "Show HTML artifact";
    default: return null;
  }
}

export function isVisualization(tool: AgentToolMessage) {
  return tool.toolKind === "mcp" && tool.status === "completed" && !tool.resultRetracted &&
    operation(tool) === "visualize_present";
}

export function isHtmlArtifact(tool: AgentToolMessage) {
  return tool.toolKind === "mcp" && tool.status === "completed" && !tool.resultRetracted &&
    operation(tool) === "artifact_present";
}

export function visualizationSnapshot(tool: AgentToolMessage): string {
  const text = tool.content?.find(item => item.type === "content" && item.content.type === "text");
  if (text?.type === "content" && text.content.type === "text") return text.content.text;
  if (typeof tool.rawOutput === "string") return tool.rawOutput;
  const blocks = Array.isArray(tool.rawOutput) ? tool.rawOutput : toolRecord(tool.rawOutput).content;
  const value = Array.isArray(blocks) ? toolRecord(blocks[0]).text : null;
  return typeof value === "string" ? value : "";
}
