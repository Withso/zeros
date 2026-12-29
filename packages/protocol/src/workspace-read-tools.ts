/** The read-only workspace tools every Zeros agent gets on `zeros_workspace`,
 * Local and cloud alike: one contract (names, inputs, limits, results), with
 * each runtime supplying its own terminals and Git. */

import { redactLogSecrets } from "./scrub";
import { SYSTEM_INSTRUCTION_CLOSE, SYSTEM_INSTRUCTION_OPEN } from "./system-instructions/templates";

export type SetupReading = {
  state: "starting" | "running" | "passed" | "failed" | "stopped" | "not_run";
  exitCode?: number;
};
type SetupDetails = SetupReading | { repositories: (SetupReading & { repository: string })[] };
export type PromptSetup = SetupReading & { repository?: string; command?: string };

// Only describe the program and a plain subcommand. Never quote arguments after an option.
function commandLabel(command: string): string {
  const [first, second] = command.trim().split(/\s+/, 2);
  const word = /^(?!-)[a-zA-Z._/-]+$/;
  if (!word.test(first)) return "";
  return quotedData(second && word.test(second) ? first + " " + second : first);
}

export function isNativeCommand(prompt: readonly { type: string; text?: unknown }[]): boolean {
  const block = prompt.find(part => part.type === "text");
  return typeof block?.text === "string" && /^\/[^\s/]+(?:\s|$)/.test(block.text.trimStart());
}

function quotedData(value: string): string {
  const plain = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  if (!plain || redactLogSecrets(plain) !== plain) return "";
  return JSON.stringify(plain.length > 120 ? plain.slice(0, 119) + "…" : plain)
    .replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("\x60", "\\u0060");
}

const setupCheck = 'Before installing packages, building or testing, check GetTerminalOutput (source "setup").';
const restoredSetup = "hasn't run since this workspace came back. Installed packages may be missing.";

/** Native imports can replay the Local setup block alone or on its own line before the prompt. */
export function withoutSetupPromptNote(text: string): string {
  if (!text.startsWith(SYSTEM_INSTRUCTION_OPEN + " Setup ")) return text;
  const [line] = text.split(/\r?\n/, 1);
  if (!line.endsWith(" " + SYSTEM_INSTRUCTION_CLOSE) || !(line.includes(setupCheck) || line.includes(restoredSetup))) return text;
  return text.slice(line.length).replace(/^\r?\n/, "");
}

export function setupPromptNote(setups: PromptSetup[]): string {
  const lines: string[] = [];
  let pending = false;
  for (const { state, repository, command, exitCode } of setups) {
    if (state === "passed") continue;
    const name = repository && quotedData(repository);
    const subject = name ? "Setup for " + name : "Setup";
    if (state === "starting" || state === "running") {
      pending = true;
      const label = command && commandLabel(command);
      lines.push(subject + (state === "starting" ? " is about to start" : " is still running") +
        (label ? " (command " + label + ")" : "") + ".");
    } else if (state === "not_run") lines.push(subject + " " + restoredSetup);
    else lines.push(subject + (state === "stopped" ? " was stopped." : " failed" + (exitCode == null ? "" : " with exit code " + exitCode) + "."));
  }
  if (!lines.length) return "";
  if (pending) lines.push("Read and edit now.");
  if (setups.some(item => item.state !== "not_run" && item.state !== "passed"))
    lines.push(setupCheck);
  if (pending) lines.push("While pending, wait unless setup is a long-running server or watcher.");
  return [SYSTEM_INSTRUCTION_OPEN, ...lines, SYSTEM_INSTRUCTION_CLOSE].join(" ");
}

export type WorkspaceReadToolResult = { structuredContent?: SetupDetails; content: Array<{ type: "text"; text: string }>; isError?: boolean };
export type WorkspaceReadToolDefinition = { name: string; description: string; inputSchema: { type: "object"; [key: string]: unknown } };

/** The provider-visible server name; the renderer's tool rows key on it. */
export const WORKSPACE_TOOLS_SERVER = "zeros_workspace";
export const WORKSPACE_READ_TOOL_NAMES = ["GetTerminalOutput", "GetWorkspaceDiff"] as const;
export type WorkspaceReadToolName = typeof WORKSPACE_READ_TOOL_NAMES[number];
export const isWorkspaceReadTool = (name: string): name is WorkspaceReadToolName =>
  (WORKSPACE_READ_TOOL_NAMES as readonly string[]).includes(name);

export const WORKSPACE_READ_TOOL_LIMITS = {
  defaultLines: 1000,
  maxLines: 2000,
  idChars: 256,
  pathChars: 4096,
  /** Bytes of terminal text or diff one call returns. */
  outputBytes: 256 * 1024,
} as const;

/** Shared shells, run-script terminals and the setup output. */
export const TERMINAL_OUTPUT_SOURCES = ["auto", "terminal", "run_script", "setup"] as const;
export type TerminalSource = typeof TERMINAL_OUTPUT_SOURCES[number];

export interface WorkspaceReadToolPorts {
  assertCurrent(): void;
  /** Undefined when no terminal of that kind (or id) exists. */
  terminalOutput(input: { terminalId?: string; maxLines: number; source: TerminalSource }): Promise<{ setup?: SetupDetails; terminalId: string; lines: string[]; truncated: boolean } | undefined>;
  /** Throw an error with code VALIDATION_FAILED for a path outside the workspace. */
  diff(input: { stat?: boolean; file?: string }): Promise<{ text: string; truncated: boolean }>;
}

const { defaultLines: DEFAULT_LINES, maxLines: MAX_LINES, idChars: MAX_ID, pathChars: MAX_PATH } = WORKSPACE_READ_TOOL_LIMITS;
const SOURCES = TERMINAL_OUTPUT_SOURCES;

export const WORKSPACE_READ_TOOL_DEFINITIONS: readonly WorkspaceReadToolDefinition[] = [
  { name: "GetTerminalOutput", description: "Read the newest lines of a terminal in this workspace, read-only. Without terminalId, the most recently active one of the chosen source. Setup output begins with starting, running, passed, failed (with exit code when known), stopped or not_run.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      maxLines: { type: "integer", minimum: 1, maximum: MAX_LINES, default: DEFAULT_LINES, description: "Newest lines to return." },
      terminalId: { type: "string", minLength: 1, maxLength: MAX_ID, description: "A terminal's id; omit for the most recently active one." },
      source: { type: "string", enum: [...SOURCES], default: "auto",
        description: "auto: any terminal; terminal: a shell; run_script: a run script; setup: the workspace's setup output." },
    } } },
  { name: "GetWorkspaceDiff", description: "Read this branch's changes against its merge base, including uncommitted and untracked work (the Changes view's All). Read-only and size-bounded.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      stat: { type: "boolean", description: "Only list changed files with line counts." },
      file: { type: "string", minLength: 1, maxLength: MAX_PATH, description: "Limit the diff to one workspace path." },
    } } },
];

class ToolInputError extends Error { constructor(readonly code: string, message: string) { super(message); } }
function object(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  const value = raw ?? {};
  if (typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)))
    throw new ToolInputError("INVALID_INPUT", `Accepted fields: ${allowed.join(", ")}.`);
  return value as Record<string, unknown>;
}
const failure = (code: string, message: string): WorkspaceReadToolResult => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ code, message }) }] });
const truncatedNote = "\n[Output truncated to the tool's size limit.]";

/** Validate one call and run it against the runtime's ports. Input errors and
 * unavailable reads are tool results; a retired grant throws from assertCurrent. */
export async function callWorkspaceReadTool(name: WorkspaceReadToolName, raw: unknown, ports: WorkspaceReadToolPorts): Promise<WorkspaceReadToolResult> {
  try {
    if (name === "GetTerminalOutput") {
      const input = object(raw, ["maxLines", "terminalId", "source"]);
      const maxLines = input.maxLines ?? DEFAULT_LINES;
      if (typeof maxLines !== "number" || !Number.isInteger(maxLines) || maxLines < 1 || maxLines > MAX_LINES)
        throw new ToolInputError("INVALID_INPUT", `maxLines must be a whole number from 1 to ${MAX_LINES}.`);
      if (input.terminalId !== undefined && (typeof input.terminalId !== "string" || !input.terminalId || input.terminalId.length > MAX_ID))
        throw new ToolInputError("INVALID_INPUT", "terminalId must be a terminal's id.");
      const source = input.source ?? "auto";
      if (typeof source !== "string" || !(SOURCES as readonly string[]).includes(source))
        throw new ToolInputError("INVALID_INPUT", `source must be one of ${SOURCES.join(", ")}.`);
      if (source === "setup" && input.terminalId !== undefined) throw new ToolInputError("INVALID_INPUT", "The setup output has no terminalId.");
      const output = await ports.terminalOutput({ ...(input.terminalId === undefined ? {} : { terminalId: input.terminalId as string }), maxLines, source: source as TerminalSource });
      ports.assertCurrent();
      if (!output) return failure("TERMINAL_NOT_FOUND", source === "setup" ? "This workspace has no setup output."
        : input.terminalId === undefined ? "This workspace has no open terminal of that kind." : "No open terminal of that kind has that id.");
      const log = output.lines.join("\n") + (output.truncated ? truncatedNote : "");
      if (source === "setup" && output.setup)
        return { structuredContent: output.setup, content: [{ type: "text", text: JSON.stringify(output.setup) + (log ? "\n" + log : "") }] };
      return { content: [{ type: "text", text: log }] };
    }
    const input = object(raw, ["stat", "file"]);
    if (input.stat !== undefined && typeof input.stat !== "boolean") throw new ToolInputError("INVALID_INPUT", "stat must be true or false.");
    if (input.file !== undefined && (typeof input.file !== "string" || !input.file || input.file.length > MAX_PATH))
      throw new ToolInputError("INVALID_INPUT", "file must be a workspace path.");
    const diff = await ports.diff({ ...(input.stat === undefined ? {} : { stat: input.stat as boolean }), ...(input.file === undefined ? {} : { file: input.file as string }) });
    ports.assertCurrent();
    return { content: [{ type: "text", text: (diff.text || "No changes.") + (diff.truncated ? truncatedNote : "") }] };
  } catch (error) {
    if (error instanceof ToolInputError) return failure(error.code, error.message);
    const code = (error as { code?: unknown })?.code;
    if (code === "VALIDATION_FAILED") return failure("INVALID_INPUT", "That path is outside this workspace.");
    ports.assertCurrent();
    return failure("WORKSPACE_TOOL_UNAVAILABLE", "The workspace tool request could not complete.");
  }
}
