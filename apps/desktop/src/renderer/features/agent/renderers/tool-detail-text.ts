// The words of a tool's expanded detail, apart from how they are drawn. The row
// (event-row-renderer.tsx) shows them and find in chat searches them, so a step
// is searchable without being opened first.

import { embeddedMarkdownResource } from "./tool-markdown-resource";
import { toolRecord } from "./native-tool-presentation";
import { asDisplayString, commandResultOutput } from "./raw-output";
import { generatedImagePath, isCodexImageGenerationTool, structuredToolOutput } from "./tool-artifacts";
import { displayCommand } from "./tool-command";
import type { AgentToolMessage } from "../use-agent-session";

export function readPathOf(tool: AgentToolMessage): string | null {
  const input = (
    tool.rawInput && typeof tool.rawInput === "object" ? tool.rawInput : {}
  ) as Record<string, unknown>;
  for (const v of [
    input.file_path,
    input.path,
    input.filePath,
    input.target_file,
  ]) {
    if (typeof v === "string" && v) return v;
  }
  return null;
}

function capturedOutput(tool: AgentToolMessage): unknown {
  const raw = commandResultOutput(tool.rawOutput);
  const output = toolRecord(raw);
  if ("exitCode" in output || (tool.toolKind === "execute" && ("stdout" in output || "stderr" in output || typeof output.output === "string")))
    return (typeof output.output === "string" && output.output) ||
      [output.stdout, output.stderr].filter((v) => typeof v === "string" && v).join("\n");
  if (tool.toolKind === "web_search" && "results" in output) return output.results;
  if (tool.toolKind === "read") {
    const value = toolRecord(output.value ?? output.success);
    if (typeof value.content === "string") return value.content;
    if (typeof output.content === "string") return output.content;
  }
  return raw;
}

/** Meaningful operation text; transport metadata remains in the stored event. */
export function operationText(tool: AgentToolMessage): string | null {
  const input = toolRecord(tool.rawInput);
  if (
    tool.toolKind === "execute" ||
    (["list", "search"].includes(tool.toolKind ?? "") &&
      typeof input.command === "string")
  )
    return displayCommand(input) ?? asDisplayString(input);
  if (tool.toolKind === "read") return readPathOf(tool);
  if (["search", "list", "fetch", "web_search"].includes(tool.toolKind ?? "")) {
    const action = toolRecord(input.action);
    const values = [input.globPattern ?? input.pattern ?? input.query ?? input.regex ?? action.query ?? action.pattern,
      input.file_path ?? input.path ?? input.targetDirectory ?? input.url ?? action.url];
    const text = values.filter((value): value is string => typeof value === "string" && !!value).join("\n");
    if (text) return text;
  }
  return asDisplayString(tool.rawInput);
}

/** The text blocks of a tool's result. */
export function toolContentTexts(tool: AgentToolMessage): string[] {
  const texts: string[] = [];
  for (const block of tool.content ?? []) {
    const b = block as any;
    if (b.type === "content") {
      const c = b.content;
      if (c?.type === "text" && typeof c.text === "string") texts.push(c.text);
      else if (c?.type === "resource" && typeof c.resource?.text === "string" && !embeddedMarkdownResource(c)) {
        texts.push(c.resource.text);
      }
    } else if (b.type === "text" && typeof b.text === "string") {
      // Defensive: a FLAT (un-wrapped) text block from a non-conformant
      // adapter. The per-agent translators normalize these, but native/edge
      // shapes can still land here — never drop them silently.
      texts.push(b.text);
    } else if (b.type === "diff" && typeof b.newText === "string") {
      // A diff block on a NON-edit tool (EditCard owns the `edit` kind).
      // Surface the new content so it isn't invisible.
      texts.push((typeof b.path === "string" ? `--- ${b.path}\n` : "") + b.newText);
    }
    // `terminal` blocks carry no inline text here — the rawOutput
    // fallback below covers shell/terminal output.
  }
  return texts;
}

/** The structured result shown under a tool's own content, or null. */
export function structuredResultText(tool: AgentToolMessage): string | null {
  if (!tool.content?.length || ["read", "execute", "search", "list"].includes(tool.toolKind ?? "")) return null;
  const output = structuredToolOutput(tool.rawOutput);
  const record = toolRecord(output);
  // Hide only empty native metadata; sibling results and real failures
  // remain inspectable beside images from Codex or any other provider.
  const emptyFailure = isCodexImageGenerationTool(tool) && Object.keys(record).length === 1 && record.failure == null;
  return emptyFailure ? null : asDisplayString(output);
}

/** Captured output, for adapters that fill `rawOutput` (or send only a
 * terminal block) instead of canonical content blocks. */
export function capturedOutputText(tool: AgentToolMessage): string | null {
  const captured = capturedOutput(tool);
  const hasArtifacts = generatedImagePath(tool) || tool.content?.some(block => block.type === "content" && (block.content.type === "resource_link" || block.content.type === "resource"));
  return asDisplayString(hasArtifacts && tool.status !== "failed" && captured && typeof captured === "object" && !Array.isArray(captured)
    ? structuredToolOutput(captured) : captured);
}

// eslint-disable-next-line no-control-regex -- Match terminal OSC and CSI escape sequences.
const TERMINAL_ESCAPE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c|(?=[\x1b\r\n]|$))|(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x30-\x7e]/g;

export function cleanCommandOutput(text: string): string {
  const plain = text.replace(TERMINAL_ESCAPE, "").replaceAll("\r\n", "\n");
  if (!plain.includes("\r") && !plain.includes("\b")) return plain;
  return plain.split("\n").map((line) => {
    const end = line.endsWith("\r") ? line.length - 1 : line.length;
    const latest = line.slice(line.lastIndexOf("\r", end - 1) + 1, end);
    if (!latest.includes("\b")) return latest;
    const characters = [];
    for (const character of latest) {
      if (character === "\b") characters.pop();
      else characters.push(character);
    }
    return characters.join("");
  }).join("\n");
}
