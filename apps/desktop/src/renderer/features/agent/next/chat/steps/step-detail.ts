// What an opened step shows: what it sent and what came back. The panel draws it
// (step-panel.tsx) and find in chat searches it, so both read it here.

import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { mcpToolErrorText } from "../../../../../../../shared/mcp-tool-identity";
import { fileRefPath } from "../../../markdown-file-path";
import type { AgentToolMessage } from "../../../use-agent-session";
import { comparisonCommand, printedFile, splitCommandOutput } from "../../../renderers/command-output";
import { hasTransportTruncation, isImagePath } from "../../../renderers/event-meta";
import { nativeAgentWait, toolRecord } from "../../../renderers/native-tool-presentation";
import { commandResultOutput } from "../../../renderers/raw-output";
import { parseReadBody } from "../../../renderers/read-lines";
import { readToolText } from "../../../renderers/read-output";
import { cursorSearchOutput } from "../../../renderers/search-output";
import { isImageGenerationTool, structuredToolOutput } from "../../../renderers/tool-artifacts";
import { capturedOutputText, cleanCommandOutput, readPathOf, toolContentTexts } from "../../../renderers/tool-detail-text";
import { embeddedMarkdownResource } from "../../../renderers/tool-markdown-resource";
import { localCommandCall, toolResultText, workspaceToolCall } from "../../../renderers/workspace-tool-presentation";
import { editFallbackText, editMarkdownDocuments, editPatch } from "../../../renderers/tool-edit";
import type { EditStep } from "./step-edit";
import { stepEnd } from "./step-end";
import { commandOf, field, readFiles } from "./step-input";
import type { StepIs } from "./step-is";
import { dataIn, valuesOf, type StepValue } from "./step-values";

/** A file, a page or a document that came back. */
export interface DetailFile { label: string; uri: string; /** Its words came with it. */ text?: string }

export interface DetailSection {
  values?: StepValue[];
  words?: string;
  /** What a program said, line by line. */
  lines?: string;
  files?: DetailFile[];
  sounds?: string[];
  error?: string;
  /** In grey: what there is can't be shown. */
  missing?: string;
}

export type DetailPart =
  | { kind: "printed"; command?: string; text?: string; error?: string }
  | { kind: "change"; path: string; patch: string }
  | { kind: "code"; path: string | null; code: string; startLine: number }
  | { kind: "both"; sent?: DetailSection; back?: DetailSection }
  | { kind: "pictures"; sources: string[] };

export interface StepDetail {
  parts: DetailPart[];
  /** The agent's company cut it before it came here. */
  cut: boolean;
}

const LONGEST = 20_000;
const clip = (text: string) => (text.length > LONGEST ? `${text.slice(0, LONGEST)}…` : text);
const clean = (text: string) => sanitizeProviderDisplayText(text.slice(0, LONGEST)).trim();
const some = (section: DetailSection): DetailSection | undefined =>
  Object.values(section).some((held) => Array.isArray(held) ? held.length > 0 : !!held) ? section : undefined;

const known = new WeakMap<AgentToolMessage, StepDetail | null>();

/** Null when there is nothing to say, and then the step doesn't open. */
export function stepDetail(tool: AgentToolMessage, is: StepIs): StepDetail | null {
  const held = known.get(tool);
  if (held !== undefined) return held;
  const parts = partsOf(tool, is).filter((part) => part.kind !== "both" || part.sent || part.back);
  const detail = parts.length ? { parts, cut: hasTransportTruncation(tool) } : null;
  known.set(tool, detail);
  return detail;
}

/** What changed in one file, and above it why it didn't work. */
export function editDetail(tool: AgentToolMessage, { source, is }: EditStep, alone: boolean): StepDetail | null {
  const said = is.state === "failed" || !source ? editFallbackText(tool)?.trim() : undefined;
  const files = source && is.state === "done" ? editMarkdownDocuments(tool, alone ? null : source.path) : [];
  const patch = source && !source.missingDiff ? editPatch(source) : "";
  const back = some({ ...(is.state === "failed" ? { error: said && clean(said) } : { words: said && clip(said) }), files });
  const parts: DetailPart[] = [...(back ? [{ kind: "both" as const, back }] : []), ...(patch && source ? [{ kind: "change" as const, path: source.path, patch }] : [])];
  return parts.length ? { parts, cut: hasTransportTruncation(tool) } : null;
}

/** What one action in a browser, on the computer or on a phone brought back.
 * What it typed is never shown: it can be a password. */
export function surfaceDetail(tool: AgentToolMessage, read: boolean): StepDetail | null {
  const broke = failure(tool), text = read && !broke ? wordsOf(tool).trim() : "", data = text ? dataIn(text) : null;
  const back = broke ?? (text ? some(data === null ? { words: clip(text) } : { values: valuesOf(data) }) : undefined);
  const parts: DetailPart[] = [...(back ? [{ kind: "both" as const, back }] : []), ...pictures(tool)];
  return parts.length ? { parts, cut: hasTransportTruncation(tool) } : null;
}

/** Whether a click opens it. While a command runs its panel has at least the command, so its output isn't read for that. Nor is a long answer: every closed line asks this. */
export const stepOpens = (tool: AgentToolMessage, is: StepIs): boolean =>
  (!is.refs && !is.itself && ((is.state === "works" && tool.toolKind === "execute") || (is.state !== "failed" && longAnswer(tool)))) || stepDetail(tool, is) !== null;
const LONG_ANSWER = 2_000;
const longAnswer = (tool: AgentToolMessage): boolean => typeof tool.rawOutput === "string" && tool.rawOutput.length > LONG_ANSWER && /\S/.test(tool.rawOutput)
  || !!tool.content?.some((block) => block.type === "content" && block.content.type === "text" && block.content.text.length > LONG_ANSWER && /\S/.test(block.content.text));

function partsOf(tool: AgentToolMessage, is: StepIs): DetailPart[] {
  const input = toolRecord(tool.rawInput);
  const mac = localCommandCall(tool);
  if (mac) return macCommand(tool, mac.command);
  if (is.refs?.length || is.itself || (is.Icon && is.name.includes("{computer}"))) return [{ kind: "both", sent: written(tool, is), back: failure(tool) }];
  const wait = nativeAgentWait(tool);
  if (wait) return wait.result ? [{ kind: "both", back: { words: clip(wait.result) } }] : [];
  if (isImageGenerationTool(tool)) return madePicture(tool, input);
  switch (tool.toolKind) {
    case "execute": return command(tool);
    case "read": return reading(tool);
    case "search":
    case "list": return [{ kind: "both", sent: some({ values: pick(input, ["pattern", "query", "regex", "globPattern", "glob", "path", "targetDirectory", "directory"]) }), back: found(tool) }].filter(({ back }) => back) as DetailPart[];
    case "web_search": {
      const back = pages(tool);
      const action = toolRecord(input.action);
      return back ? [{ kind: "both", sent: some({ values: [...pick(input, ["query", "q"]), ...pick(action, ["query", "pattern", "url"])].slice(0, 3) }), back }] : [];
    }
    case "fetch": {
      const back = answer(tool);
      return back ? [{ kind: "both", sent: some({ values: pick(input, ["url", "prompt"]) }), back }, ...pictures(tool)] : pictures(tool);
    }
    default: break;
  }
  // The app's own tools send nothing to anybody, so there is only what came back.
  const own = workspaceToolCall(tool) ?? (is.look && !is.connection ? {} : null);
  if (own) return ownTool(tool);
  const behind = tool.toolKind === "background_task";
  const values = valuesOf(behind ? pickOut(input, ["taskId", "taskType", "toolUseId"]) : sentIn(input));
  // One sentence says itself what it is.
  const sent = some(values.length === 1 && /^(?:text|message|prompt|content)$/.test(values[0]![0]) ? { words: values[0]![1] } : { values });
  const back = answer(tool);
  // What stands on the line already isn't a reason to open it.
  return back || (sent && (values.length > 1 || !is.what)) || pictures(tool).length ? [{ kind: "both", sent, back }, ...pictures(tool)] : [];
}

/** The same sentence or message that stands behind the name, whole. */
function written(tool: AgentToolMessage, is: StepIs): DetailSection | undefined {
  const input = toolRecord(tool.rawInput), asked = toolRecord(toolRecord(input.arguments ?? input.args ?? input).input);
  const words = field(asked, "text", "prompt", "message") ?? field(input, "message", "content", "prompt") ?? is.what;
  return words ? { words: clip(words.trim()) } : undefined;
}

const failure = (tool: AgentToolMessage): DetailSection | undefined => {
  if (stepEnd(tool).state !== "failed") return undefined;
  const text = toolResultText(tool), data = dataIn(text), said = data !== null ? field(toolRecord(data).error, "message") ?? field(data, "message", "error") : text;
  return said?.trim() ? { error: clean(said) } : undefined;
};

const pick = (input: Record<string, unknown>, names: string[]): StepValue[] =>
  valuesOf(Object.fromEntries(names.flatMap((name) => typeof input[name] === "string" && input[name] ? [[name, input[name]]] : [])));
const pickOut = (input: Record<string, unknown>, names: string[]) => Object.fromEntries(Object.entries(input).filter(([name]) => !names.includes(name)));

/** What was sent, without the envelope each agent puts around it. */
function sentIn(input: Record<string, unknown>): unknown {
  if ("arguments" in input || "args" in input) return input.arguments ?? input.args;
  return "server" in input || "toolName" in input ? {} : input;
}

// ── a command ────────────────────────────────────────────
/** Above this a line can't hold the command, so it opens although nothing came back. */
const LONG_COMMAND = 60;

function command(tool: AgentToolMessage): DetailPart[] {
  const typed = commandOf(tool), end = stepEnd(tool);
  const result = toolRecord(commandResultOutput(tool.rawOutput));
  const errors = typeof result.stderr === "string" && result.stderr.trim() ? result.stderr : undefined;
  const texts = toolContentTexts(tool), text = cleanCommandOutput((texts.length ? texts.join("\n") : capturedOutputText(tool)) ?? "");
  const images = pictures(tool);
  if (!text.trim()) {
    const alone = end.state === "works" || (typed && (typed.length > LONG_COMMAND || typed.includes("\n")));
    return alone && typed ? [{ kind: "printed", command: typed }, ...images] : images;
  }
  const broke = end.state === "failed" && !(result.exitCode === 1 && comparisonCommand(tool.rawInput));
  if (broke) {
    const split = errors && typeof result.stdout === "string" ? { text: cleanCommandOutput(result.stdout), error: cleanCommandOutput(errors) } : errorLines(text);
    return [{ kind: "printed", command: typed, text: clip(split.text), error: clip(split.error) }, ...images];
  }
  const file = end.state === "done" && readFiles(tool).length < 2 ? printedFile(tool.rawInput) : null;
  const printed = splitCommandOutput(text);
  if (file && !printed.some(({ kind }) => kind === "diff"))
    return [{ kind: "printed", command: typed }, { kind: "code", path: file.path, code: clip(text), startLine: file.startLine ?? 1 }, ...images];
  const [first, ...rest] = printed;
  const head: DetailPart = first?.kind === "text" ? { kind: "printed", command: typed, text: clip(first.text) } : { kind: "printed", command: typed };
  return [head, ...(first?.kind === "text" ? rest : printed).map((part): DetailPart => part.kind === "diff"
    ? { kind: "change", path: part.path, patch: part.patch } : { kind: "printed", text: clip(part.text) }), ...images];
}

/** Many programs say good and bad in one stream. The words of the error begin where the first line names one. */
const BROKE = /\b(?:error|errors|err!|fail(?:ed|ure|s)?|fatal|exception|panic(?:ked)?|traceback|denied|not found|no such|cannot|can't|couldn't|unable to|invalid|refused|timed out|aborted)\b/i;
function errorLines(text: string): { text: string; error: string } {
  const lines = text.split("\n"), from = lines.findIndex((line) => BROKE.test(line) && !/\b(?:0|no) (?:errors?|fail(?:ed|ures?))\b/i.test(line));
  return from < 0 ? { text, error: "" } : { text: lines.slice(0, from).join("\n"), error: lines.slice(from).join("\n") };
}

/** A command on the person's Mac, another computer or in another workspace: its answer has a part for each stream. */
function macCommand(tool: AgentToolMessage, typed: string | undefined): DetailPart[] {
  const raw = toolContentTexts(tool).join("\n") || toolResultText(tool);
  const [head = "", streams = ""] = raw.split(/^--- stdout ---$/m), [text = "", error = ""] = streams.split(/^--- stderr ---$/m);
  const broke = stepEnd(tool).state === "failed" || /^exit code: [1-9]/m.test(head);
  const alone = streams ? error : raw.split(/^--- stderr ---$/m)[1] ?? "";
  const printed = { text: cleanCommandOutput(text).trim(), error: cleanCommandOutput(alone).trim() };
  const why = !printed.text && !printed.error && !/^outcome: completed$/m.test(head) ? head.split("\n").filter((line) => line.trim() && !/^[a-z ]+: /.test(line)).join("\n").trim() : "";
  if (!typed && !printed.text && !printed.error && !why) return [];
  if (!printed.text && !printed.error && !why && stepEnd(tool).state !== "works" && (typed?.length ?? 0) <= LONG_COMMAND) return [];
  return [{ kind: "printed", command: typed, text: clip([printed.text, broke ? "" : printed.error, broke ? "" : why].filter(Boolean).join("\n")), error: broke ? clip([printed.error, why].filter(Boolean).join("\n")) : "" }];
}

// ── files, folders and the web ───────────────────────────
function reading(tool: AgentToolMessage): DetailPart[] {
  const files = readFiles(tool), broke = failure(tool), path = files[0] ?? readPathOf(tool);
  if (broke) return [{ kind: "both", back: broke }];
  const images = pictures(tool);
  if (images.length || isImagePath(path)) return images;
  const text = readToolText(tool);
  if (!text?.trim()) return [];
  if (files.length > 1) return [{ kind: "printed", command: commandOf(tool), text: clip(text) }];
  const { code, startLine } = parseReadBody(text, tool.rawInput);
  return [{ kind: "code", path, code, startLine }];
}

const wordsOf = (tool: AgentToolMessage): string => {
  const texts = toolContentTexts(tool);
  return texts.length ? texts.join("\n") : capturedOutputText(tool) ?? "";
};

function found(tool: AgentToolMessage): DetailSection | undefined {
  const broke = failure(tool);
  if (broke) return broke;
  const lines = cursorSearchOutput(tool.rawOutput) ?? wordsOf(tool);
  return lines.trim() ? { lines: clip(lines.trimEnd()) } : undefined;
}

/** The pages a search found, each with its title and where it is. */
function pages(tool: AgentToolMessage): DetailSection | undefined {
  const results = toolRecord(tool.rawOutput).results;
  if (Array.isArray(results)) {
    const hits = results.slice(0, 40).flatMap((result): StepValue[] => {
      const title = field(result, "title", "name"), url = field(result, "url", "link");
      return title || url ? [[title ?? "Page", (url ?? "").replace(/^https?:\/\//, "")]] : [];
    });
    return hits.length ? { values: hits } : undefined;
  }
  return answer(tool);
}

// ── whatever else came back ──────────────────────────────
function answer(tool: AgentToolMessage): DetailSection | undefined {
  if (stepEnd(tool).state === "failed") {
    const said = tool.toolKind === "mcp" ? mcpToolErrorText(tool) : toolResultText(tool);
    return said.trim() ? { error: clean(said) } : undefined;
  }
  const { files, sounds } = things(tool), text = wordsOf(tool).trim();
  const structured = tool.content?.length ? structuredToolOutput(tool.rawOutput) : undefined;
  const data = dataIn(text) ?? (structured && Object.keys(toolRecord(structured)).length ? structured : null);
  const values = data === null ? [] : valuesOf(data);
  return some({ values, words: data === null || (!values.length && !dataIn(text)) ? clip(text) : undefined, files, sounds });
}

function things(tool: AgentToolMessage): { files: DetailFile[]; sounds: string[] } {
  const files = new Map<string, DetailFile>(), sounds: string[] = [];
  const last = (uri: string) => uri.replace(/\/+$/, "").split("/").at(-1) || uri;
  for (const block of tool.content ?? []) {
    if (block.type !== "content") continue;
    const content = block.content;
    if (content.type === "resource_link") files.set(content.uri, { uri: content.uri, label: content.title ?? content.name });
    else if (content.type === "resource") {
      const words = embeddedMarkdownResource(content);
      if (!files.has(content.resource.uri)) files.set(content.resource.uri, { uri: content.resource.uri, label: last(content.resource.uri), ...(words ? { text: words.text } : {}) });
    } else if (content.type === "audio" && content.data && /^audio\//.test(content.mimeType)) sounds.push(`data:${content.mimeType};base64,${content.data}`);
  }
  for (const link of tool.resourceLinks ?? []) files.set(link.uri, { uri: link.uri, label: link.title ?? link.name });
  return { files: [...files.values()], sounds };
}

function pictures(tool: AgentToolMessage): DetailPart[] {
  const sources = (tool.content ?? []).flatMap((block) => {
    if (block.type !== "content" || block.content.type !== "image") return [];
    const image = block.content as { data?: string; mimeType?: string; uri?: string };
    return image.data && image.mimeType ? [`data:${image.mimeType};base64,${image.data}`] : image.uri ? [image.uri] : [];
  });
  return sources.length ? [{ kind: "pictures", sources }] : [];
}

/** What it was asked stands there once, and below it the picture. */
function madePicture(tool: AgentToolMessage, input: Record<string, unknown>): DetailPart[] {
  const words = field(toolRecord(input.arguments ?? input.args), "prompt") ?? field(input, "prompt", "revisedPrompt", "description");
  const sent = words ? { words: clip(words) } : undefined, shown = pictures(tool), broke = failure(tool);
  if (broke) return [{ kind: "both", sent, back: broke }];
  if (shown.length) return [{ kind: "both", sent }, ...shown];
  return stepEnd(tool).state === "works" ? sent ? [{ kind: "both", sent }] : [] : [{ kind: "both", sent, back: { missing: "Can’t be shown here" } }];
}

function ownTool(tool: AgentToolMessage): DetailPart[] {
  const broke = failure(tool);
  if (broke) return [{ kind: "both", back: broke }];
  const text = wordsOf(tool), data = dataIn(text);
  if (data !== null) {
    const values = valuesOf(data);
    return [...(values.length ? [{ kind: "both" as const, back: { values } }] : []), ...pictures(tool)];
  }
  const printed = text.trim() ? splitCommandOutput(cleanCommandOutput(text)).map((part): DetailPart => part.kind === "diff"
    ? { kind: "change", path: part.path, patch: part.patch } : { kind: "printed", text: clip(part.text.trimEnd()) }) : [];
  return [...printed, ...pictures(tool)];
}

/** What Copy gives: the command's output, the file's words, or the data as it came. */
export function stepRaw(tool: AgentToolMessage): string {
  const text = wordsOf(tool);
  if (tool.toolKind === "execute" || tool.toolKind === "read" || workspaceToolCall(tool)) return text;
  return JSON.stringify({ sent: sentIn(toolRecord(tool.rawInput)), cameBack: dataIn(text) ?? text }, null, 2);
}

/** The path behind a file that came back, or null for a page on the web. */
export const pathOf = (file: DetailFile): string | null => fileRefPath(file.uri, true);
