// How a step ended. Only a step that broke is red. Stopped, said no and
// interrupted aren't: nothing broke, and the words come on pointing.

import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import type { AgentToolMessage } from "../../../use-agent-session";
import { mcpErrorLine } from "../../../renderers/mcp-tool-presentation";
import { toolRecord } from "../../../renderers/native-tool-presentation";
import { commandResultOutput, toolCompletionUnreported } from "../../../renderers/raw-output";
import { toolResultText } from "../../../renderers/workspace-tool-presentation";
import { pendingChecksMessage } from "../../../renderers/tool-pending-checks";

export type StepState = "works" | "done" | "failed" | "refused";

export interface StepEnd {
  state: StepState;
  /** Said only on pointing at the sign. */
  why?: string;
}

/** The words each agent leaves when the person said no to a step. */
const SAID_NO = /^(?:User denied this |The user doesn't want to (?:proceed|take this action)|The user (?:rejected|denied)|User rejected)/i;
const INTERRUPTED = /^\[?Request interrupted by user/i;

const ENDINGS: Record<string, StepEnd> = {
  declined: { state: "refused", why: "You said no" },
  cancelled: { state: "done", why: "Stopped" },
  interrupted: { state: "done", why: "Interrupted" },
};

/** `live`: the turn still runs. A step that never ended in a turn that is over doesn't work any more. */
export function stepEnd(tool: AgentToolMessage, live = true): StepEnd {
  const output = toolRecord(tool.rawOutput);
  if (toolCompletionUnreported(tool.rawOutput)) return { state: "done", why: "Nobody knows if it worked" };
  if (tool.status === "pending" || tool.status === "in_progress")
    return live ? { state: "works" } : { state: "done", why: "Nobody knows if it worked" };
  if (output._zerosToolCompletion === "stopped") return { state: "done", why: "Stopped" };
  const result = toolRecord(commandResultOutput(tool.rawOutput));
  const native = ENDINGS[String(result.status ?? output.status)];
  if (native) return native;
  if (tool.status === "completed") return { state: "done" };
  if (pendingChecksMessage(tool)) return { state: "done", why: "Checks are still running" };
  const said = toolResultText(tool).trim();
  if (SAID_NO.test(said)) return { state: "refused", why: "You said no" };
  if (INTERRUPTED.test(said)) return { state: "done", why: "Interrupted" };
  return { state: "failed", why: failure(tool, result) };
}

/** Why it broke, in one short line. What the agent's company or a program wrote is cleaned first. */
function failure(tool: AgentToolMessage, result: Record<string, unknown>): string {
  if (tool.toolKind === "execute")
    return typeof result.exitCode === "number" && result.exitCode !== 0 ? `Ended with code ${result.exitCode}` : "Failed";
  if (tool.toolKind === "mcp") return mcpErrorLine(tool) ?? "Failed";
  const line = sanitizeProviderDisplayText(toolResultText(tool)).split(/\r?\n/).map((part) => part.trim()).find(Boolean);
  const plain = line?.replace(/^error\s*:\s*/i, "");
  if (!plain || /^[[{<]/.test(plain)) return "Failed";
  return plain.length > 120 ? `${plain.slice(0, 119)}…` : plain;
}
