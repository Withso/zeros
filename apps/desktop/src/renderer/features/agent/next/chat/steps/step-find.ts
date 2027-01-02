// The steps of a run as find in chat reads them: the same lines with the same
// words that the page draws, also while they're folded or not drawn yet.

import type { LocalLinkScheme } from "@zeros/protocol/local-orchestration";
import { patchText, reviewText, type FindPart } from "../../../find/find-message-text";
import { findPartKey, FindSource, joinFindText } from "../../../find/find-text";
import { editFallbackText, editMarkdownDocuments } from "../../../renderers/tool-edit";
import { partitionTurnSequence, type PartitionOptions } from "../../../turn-partition";
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { workingFeedEvents } from "../../../working-group";
import { editDetail, pathOf, stepDetail, surfaceDetail, type DetailPart, type DetailSection, type StepDetail } from "./step-detail";
import { editSteps, type EditStep } from "./step-edit";
import type { StepIs, StepRef } from "./step-is";
import { namesTask, taskNameOf, type StepsKnown } from "./step-known";
import { planTasks, planWords } from "./step-plan";
import { belowLine, callsLine, isStep, knownWords, looksLine, shownEvents, stepRows, type StepRow } from "./step-rows";
import { bringsWords, movesLine, surfaceAction, surfaceLine, surfaceRows } from "./step-surface";
import { stepWords, thoughtWords } from "./step-words";

/** One line, and the steps it belongs to: whatever is folded above one of them has to open. */
export interface StepFindRow { path: string[]; part: FindPart }

/** What a step says only with a number or a link, and the chat around it with a name. The same object as long as nothing in it changed. */
export interface FindStepNames {
  known: StepsKnown;
  place: (computer: string | null) => string;
  ref: (ref: StepRef) => string;
}

export interface FindStepsOptions extends PartitionOptions {
  baselines: ReadonlyMap<string, string>;
  names: FindStepNames;
  scheme: LocalLinkScheme | null;
}

/** What an agent did, in the order the chat shows it. Everything that is no step is handed back as it is. */
export type FindSteps = (events: AgentMessage[], options: Omit<FindStepsOptions, "names" | "scheme">) => (AgentMessage | StepFindRow)[];

const baseName = (path: string) => path.replace(/\/+$/, "").split("/").at(-1);

const sectionText = ({ values = [], words, lines, files = [], error }: DetailSection): string => joinFindText([
  ...values.flat(), words, lines,
  ...files.map((file) => { const path = file.text === undefined ? pathOf(file) : null; return path ? baseName(path) : file.text === undefined ? file.label : baseName(file.label); }),
  error,
]);

function partText(part: DetailPart, index: number): string {
  switch (part.kind) {
    case "printed": {
      const { command, text = "", error = "" } = part;
      return joinFindText([command !== undefined && `$ ${command}`, text && error && !text.endsWith("\n") ? `${text}\n${error}` : text + error]);
    }
    case "change": return joinFindText([index > 0 && baseName(part.path), patchText(part.patch)]);
    case "code": return part.code;
    case "both": return joinFindText([part.sent && sectionText(part.sent), part.back && sectionText(part.back)]);
    case "pictures": return "";
  }
}

/** The words of an open step, as its panel draws them. */
export const detailText = (detail: StepDetail | null): string => joinFindText(detail?.parts.map(partText) ?? []);

/** A change is long and its patch is work, so it's only made when the words are in the files. */
function editText(tool: AgentToolMessage, step: EditStep, alone: boolean): FindSource | null {
  const { source, is } = step;
  if (!source || source.missingDiff || (!source.patch && source.before === source.after)) {
    const text = detailText(editDetail(tool, step, alone));
    return text ? new FindSource(text) : null;
  }
  const files = is.state === "done" ? editMarkdownDocuments(tool, alone ? null : source.path) : [];
  return new FindSource(joinFindText([
    is.state === "failed" && editFallbackText(tool), ...files.map(({ label }) => label), source.patch ?? source.before, source.patch ? null : source.after,
  ]), () => detailText(editDetail(tool, step, alone)));
}

/** A step keeps its words, and how often find saw them in the page, until something about it changes. */
export function createFindSteps() {
  const held = new WeakMap<AgentMessage, Map<string, { from: unknown; rows: StepFindRow[] }>>();
  const keep = (of: AgentMessage, as: string, from: unknown, make: () => StepFindRow[]): StepFindRow[] => {
    const own = held.get(of) ?? new Map<string, { from: unknown; rows: StepFindRow[] }>(), before = own.get(as);
    if (before && before.from === from) return before.rows;
    const rows = make();
    own.set(as, { from, rows });
    held.set(of, own);
    return rows;
  };
  const row = (key: string, step: string, head: string, body?: string | FindSource | null): StepFindRow =>
    ({ path: [step], part: { key, head: new FindSource(head), ...(body ? { body: typeof body === "string" ? new FindSource(body) : body } : {}) } });

  return (events: AgentMessage[], { baselines, names, scheme, ...options }: FindStepsOptions): (AgentMessage | StepFindRow)[] => {
    const live = options.live ?? false;
    const line = (is: StepIs, opens: boolean) => joinFindText([
      is.name.replace("{computer}", () => names.place(is.computer ?? null)), ...(is.files ?? []).map(baseName), is.folder && baseName(is.folder),
      ...(is.refs ?? []).map(names.ref), is.link?.text, !opens && is.what,
    ]);
    const folded = (key: string, first: AgentMessage, is: StepIs) => {
      const head = line(is, true);
      return keep(first, `${key} ${head}`, null, () => [row(key, first.id, head)]);
    };

    const change = (tool: AgentToolMessage) => keep(tool, `edit ${live}`, baselines.get(tool.toolCallId), () => {
      const steps = editSteps(tool, baselines.get(tool.toolCallId), live), alone = steps.length === 1;
      return steps.map((step, index) => row(alone ? tool.id : findPartKey(tool.id, index), tool.id, line(step.is, true), editText(tool, step, alone)));
    });
    const step = (tool: AgentToolMessage, below: Parameters<typeof belowLine>[1] = null): StepFindRow[] => {
      if (tool.toolKind === "edit") return change(tool);
      const words = knownWords(tool, live, scheme), named = namesTask(tool);
      return keep(tool, `${below} ${live}`, named || words.refs || words.computer !== undefined ? names : null, () => {
        const is = belowLine(named ? stepWords(tool, { live, taskName: (id) => taskNameOf(names.known.started, id) }) : words, below);
        const body = reviewText(tool) ?? detailText(stepDetail(tool, is));
        return [row(tool.id, tool.id, line(is, !!body), body)];
      });
    };
    const surface = (run: Extract<StepRow, { kind: "surface" }>): StepFindRow[] => [
      ...folded(`${run.id}:surface`, run.events[0]!, surfaceLine(run)),
      ...surfaceRows(run.actions).flatMap(({ from, count, name }) => {
        const of = run.events.slice(from, from + count);
        return [...(name ? folded(`${of[0]!.id}:moves`, of[0]!, movesLine(of, name, live)) : []), ...of.flatMap((tool, index) => keep(tool, `action ${live}`, null, () => {
          const activity = run.actions[from + index]!, body = detailText(surfaceDetail(tool, bringsWords(activity)));
          return [row(tool.id, tool.id, line(surfaceAction(tool, activity, { live }), !!body), body)];
        }))];
      }),
    ];
    const plan = (calls: AgentToolMessage[]) => keep(calls.at(-1)!, `plan ${live} ${calls.length}`, names.known.plan, () => {
      const tasks = planTasks(calls, names.known.plan), last = calls.at(-1)!, is = planWords(calls, tasks, live);
      const opens = tasks.length > 0 && is.state !== "failed";
      return [row(last.id, last.id, line(is, opens), opens ? joinFindText(tasks.flatMap(({ say, is: at, more }) => [say, at === "now" && more])) : null)];
    });
    const event = (message: AgentMessage, last: boolean): (AgentMessage | StepFindRow)[] => {
      if (isStep(message)) return step(message);
      if (message.kind !== "text" || message.role !== "thought") return [message];
      const streaming = live && last;
      return keep(message, `thought ${streaming}`, null, () => [row(message.id, message.id, line(thoughtWords(message, { streaming }), !!message.text.trim()), joinFindText(message.text.split(/\n(?:[ \t]*\n)+/)))]);
    };

    const segments = partitionTurnSequence(shownEvents(events, live), options);
    return segments.flatMap((segment, index): (AgentMessage | StepFindRow)[] => {
      if (segment.kind === "output") return segment.events;
      const tail = index === segments.length - 1, run = shownEvents(workingFeedEvents(segment.events), live);
      return stepRows(run, { live, closed: !live || !tail, scheme }).flatMap((of) => {
        switch (of.kind) {
          case "event": return event(of.event, tail && of.event === run.at(-1));
          case "looks": return [...folded(`${of.id}:looks`, of.events[0]!, looksLine(of, live)), ...of.events.flatMap((tool) => step(tool, of.look === "read" ? "files" : "steps"))];
          case "calls": return [...folded(`${of.id}:calls`, of.events[0]!, callsLine(of, live).is), ...of.events.flatMap((tool) => step(tool, "connection"))];
          case "plan": return plan(of.events);
          case "surface": return surface(of);
        }
      });
    });
  };
}
