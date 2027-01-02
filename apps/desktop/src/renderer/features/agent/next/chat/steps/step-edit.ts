// What happened to a file. "Created" and "Deleted" stand there only when it's
// sure, because they say something about somebody's file. An agent that writes a
// whole file and doesn't tell whether it was there "Wrote" it, without numbers:
// every line of it would count as new.

import { FileEdit } from "lucide-react";
import type { AgentToolMessage } from "../../../use-agent-session";
import { toolRecord } from "../../../renderers/native-tool-presentation";
import { editRowPath, extractDiffSources, resolveEditCounts, type DiffSource } from "../../../renderers/tool-edit";
import { editedPath } from "./step-input";
import { stepEnd } from "./step-end";
import { say, type StepIs, type Verb } from "./step-is";

const CHANGED: Verb = ["Changed", "Changing", "Change"];
const CREATED: Verb = ["Created", "Creating", "Create"];
const WROTE: Verb = ["Wrote", "Writing", "Write"];
const DELETED: Verb = ["Deleted", "Deleting", "Delete"];
const MOVED: Verb = ["Moved", "Moving", "Move"];

export interface EditStep {
  is: StepIs;
  /** Its full path. */
  path?: string;
  /** What changed. None while the agent didn't say it. */
  source: DiffSource | null;
  /** The numbers of a change that happened. */
  counts?: { added: number; removed?: number };
}

/** One line for each file. Codex can change several with one step. */
export function editSteps(tool: AgentToolMessage, baseline?: string, live = true): EditStep[] {
  const sources = extractDiffSources(tool, baseline), end = stepEnd(tool, live);
  const deleted = deletedFiles(tool);
  const of = (source: DiffSource | null, alone: boolean): EditStep => {
    const path = source?.path ?? editedPath(tool) ?? editRowPath(tool, null);
    const verb = verbOf(tool, source, alone ? baseline : undefined, !!path && deleted.has(path));
    const counted = end.state === "done" && !end.why && source && verb !== WROTE && verb !== DELETED
      ? resolveEditCounts(alone ? tool : { ...tool, rawOutput: undefined }, source, alone ? baseline : undefined) : null;
    return {
      is: { ...end, Icon: FileEdit, name: say(verb, end.state), ...(path ? { files: [path] } : {}) },
      path,
      source,
      ...(counted && (counted.added || counted.removed) ? { counts: verb === CREATED ? { added: counted.added } : counted } : {}),
    };
  };
  return sources.length ? sources.map((source) => of(source, sources.length === 1)) : [of(null, true)];
}

function verbOf(tool: AgentToolMessage, source: DiffSource | null, baseline: string | undefined, deleted: boolean): Verb {
  if (deleted) return DELETED;
  if (!source) return CHANGED;
  // A whole file. Claude says which of both it was, or sends what changed in it.
  if (source.write) {
    const said = toolRecord(tool.rawOutput).type;
    if (said === "create") return CREATED;
    return said === "update" || source.patch || baseline !== undefined ? CHANGED : WROTE;
  }
  return source.previousPath ? MOVED : CHANGED;
}

/** Codex says it for each file of a step. */
function deletedFiles(tool: AgentToolMessage): Set<string> {
  const changes = toolRecord(tool.rawInput).changes;
  return new Set((Array.isArray(changes) ? changes : []).flatMap((change) => {
    const { kind, path } = toolRecord(change);
    return toolRecord(kind).type === "delete" && typeof path === "string" ? [path] : [];
  }));
}
