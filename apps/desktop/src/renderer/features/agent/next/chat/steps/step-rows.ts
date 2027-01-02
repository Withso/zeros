// Which lines a run of steps has. Looks of one kind in a row are one line, and
// so are the calls to one connection, the actions in one browser and every
// change of the plan. Nothing that changed something is ever put together: a
// command, a file, a message and a click each keep their own line.

import type { LocalLinkScheme } from "@zeros/protocol/local-orchestration";
import { browserToolActivity, groupBrowserToolActivity, type AgentControlSurface } from "../../../../browser/browser-tool-activity";
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { isInBetweenMessage } from "../../../turn-partition";
import { hasPlanBody, isCursorPlan } from "../../../renderers/plan-body";
import { matchSubagent } from "../../../renderers/subagent";
import { isAcpTaskList } from "../../../renderers/task-tool-record";
import { isHtmlArtifact, isVisualization } from "../../../renderers/visualization-result";
import { stepEnd } from "./step-end";
import type { StepIs, StepLook } from "./step-is";
import type { SurfaceRun } from "./step-surface";
import { capital, looksName, stepWords } from "./step-words";

export type StepRow =
  | { kind: "event"; id: string; event: AgentMessage }
  | { kind: "looks"; id: string; look: StepLook; events: AgentToolMessage[] }
  | { kind: "calls"; id: string; name: string; events: AgentToolMessage[] }
  | { kind: "plan"; id: string; events: AgentToolMessage[] }
  | ({ id: string } & SurfaceRun);

/** What has a part of its own in the chat and is no line among the steps. */
const OWN_PART = new Set(["question", "compaction", "model_switch", "budget_stop", "harness_switch", "subagent"]);

export function isStep(event: AgentMessage): event is AgentToolMessage {
  if (event.kind !== "tool" || OWN_PART.has(event.toolKind ?? "")) return false;
  if (event.toolKind === "task" && !isAcpTaskList(event)) return false;
  if ((event.toolKind === "switch_mode" || isCursorPlan(event)) && hasPlanBody(event.rawInput)) return false;
  return matchSubagent(event) === null && !isVisualization(event) && !isHtmlArtifact(event);
}

// A step keeps its object until something about it changes, so its words are read once.
const known = new WeakMap<AgentToolMessage, Map<string, StepIs>>();
export function knownWords(tool: AgentToolMessage, live: boolean, scheme?: LocalLinkScheme | null): StepIs {
  const key = `${live ? 1 : 0}${scheme ?? ""}`, held = known.get(tool) ?? new Map<string, StepIs>();
  let is = held.get(key);
  if (!is) {
    is = stepWords(tool, { live, scheme });
    held.set(key, is);
    known.set(tool, held);
  }
  return is;
}

/** The events somebody gets to see. Steps about the agent itself show only when
 * one of them failed, and work on a chart only until the chart is there. */
export function shownEvents(events: AgentMessage[], live: boolean): AgentMessage[] {
  const shown = events.filter((event, index) => {
    if (!isStep(event)) return true;
    const { itself, chart, state } = knownWords(event, live);
    if (itself) return state === "failed";
    return !chart || state !== "done" || (live && index === events.length - 1);
  });
  return shown.length === events.length ? events : shown;
}

/** What makes one line: a step, a thought, or anything else an agent did. A notice doesn't. */
export const isLine = (event: AgentMessage): boolean => event.kind === "tool" || (event.kind === "text" && event.role === "thought");

/** The line this event belongs to together with the ones around it, or null when it has its own. */
function lineOf(event: AgentMessage): string | null {
  if (event.kind !== "tool") return null;
  const activity = browserToolActivity(event);
  if (activity) return `surface ${activity.surface ?? "browser"}`;
  if (!isStep(event)) return null;
  const is = knownWords(event, true);
  return is.plan ? "plan" : is.look ? folds(is) ? `look ${is.look}` : null : is.connection ? `connection ${is.connection.server}` : null;
}
const folds = ({ look, state, why }: StepIs): boolean => !!look && !why && (state === "done" || state === "works");

/** Two lines make a group with its time above it. Several steps that are one line, such as the ones in one browser, don't. */
export function isStepGroup(events: AgentMessage[]): boolean {
  let first: string | null | undefined;
  for (const event of events) {
    if (isInBetweenMessage(event)) return true;
    if (!isLine(event)) continue;
    const line = lineOf(event);
    if (first === undefined) first = line;
    else if (line === null || line !== first) return true;
  }
  return false;
}

/** Such a line can be opened, so it stays in its place also while the agent works, and the last line, which is only to read, isn't drawn then. */
export function isOwnLine(events: AgentMessage[]): boolean {
  const lines = events.filter(isLine);
  return !isStepGroup(events) && (lines.length > 1 || (lines[0]?.kind === "tool" && browserToolActivity(lines[0]) !== null));
}

export interface StepRowsOptions {
  /** The turn still runs. */
  live: boolean;
  /** Something came after this run, so nothing is added to its end. */
  closed: boolean;
  /** These wait for the person and keep a line of their own. */
  keep?: ReadonlySet<string>;
  scheme?: LocalLinkScheme | null;
}

export function stepRows(events: AgentMessage[], { live, closed, keep, scheme }: StepRowsOptions): StepRow[] {
  const rows: StepRow[] = [];
  let plan: Extract<StepRow, { kind: "plan" }> | undefined;
  for (const item of groupBrowserToolActivity(events, { closeTail: !live || closed })) {
    if (item.kind === "browser-activity") {
      const works = live && (!item.closed || item.events.some((event) => stepEnd(event).state === "works"));
      rows.push({ kind: "surface", id: item.id, surface: item.surface, events: item.events, actions: item.actions, live: works });
      continue;
    }
    const { event } = item, last = rows.at(-1);
    if (!isStep(event) || keep?.has(event.id)) {
      rows.push({ kind: "event", id: event.id, event });
      continue;
    }
    const is = knownWords(event, live, scheme);
    if (is.plan) {
      if (plan) plan.events.push(event);
      else rows.push(plan = { kind: "plan", id: event.id, events: [event] });
    } else if (folds(is)) {
      if (last?.kind === "looks" && last.look === is.look) last.events.push(event);
      else rows.push({ kind: "looks", id: event.id, look: is.look!, events: [event] });
    } else if (is.connection) {
      if (last?.kind === "calls" && knownWords(last.events[0]!, live, scheme).connection?.server === is.connection.server) last.events.push(event);
      else rows.push({ kind: "calls", id: event.id, name: is.connection.name, events: [event] });
    } else rows.push({ kind: "event", id: event.id, event });
  }
  return rows.map((row) => (row.kind === "looks" || row.kind === "calls") && row.events.length === 1
    ? { kind: "event", id: row.id, event: row.events[0]! } : row);
}

export const filesRead = (events: readonly AgentToolMessage[], live = true): string[] =>
  [...new Set(events.flatMap((event) => knownWords(event, live).files ?? []))];

/** Several looks in one line: "Read 4 files". The same file twice is that file. */
export function looksLine({ look, events }: Pick<Extract<StepRow, { kind: "looks" }>, "look" | "events">, live: boolean, now = false): StepIs {
  const first = knownWords(events[0]!, live), files = look === "read" ? filesRead(events, live) : [];
  const state = now || events.some((event) => knownWords(event, live).state === "works") ? "works" as const : "done" as const;
  return files.length === 1 && events.every((event) => knownWords(event, live).files?.length) ? { ...first, state }
    : { Icon: first.Icon, name: looksName(look, files.length || events.length, state), state };
}

/** Several calls to one connection: its name, and behind it what was called. */
export function callsLine({ name, events }: Pick<Extract<StepRow, { kind: "calls" }>, "name" | "events">, live: boolean, now = false): { is: StepIs; calls: string } {
  const known = events.map((event) => knownWords(event, live)), broke = known.filter(({ state }) => state === "failed").length;
  return {
    is: { Icon: known[0]!.Icon, name, state: now || known.some(({ state }) => state === "works") ? "works" : broke ? "failed" : "done", ...(broke && { why: `${broke} of ${events.length} failed` }) },
    calls: capital([...new Set(known.map(({ connection }) => connection!.tool))].join(", ")),
  };
}

/** Below such a line stands only what it doesn't say already: the tool of a connection, or the file that was read. */
export const belowLine = (is: StepIs, line: "steps" | "connection" | "files" | null): StepIs =>
  line === "connection" && is.connection ? { ...is, name: is.connection.tool } : line === "files" && is.files?.length ? { ...is, name: "" } : is;

const times = (count: number) => (count > 1 ? ` ${count} times` : "");
const some = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
const LOOKED: Record<Exclude<StepLook, "read" | "page">, (count: number) => string> = {
  folder: (count) => `looked in ${some(count, "folder")}`,
  files: (count) => `looked for files${times(count)}`,
  search: (count) => `searched${times(count)}`,
  web: (count) => `searched the web${times(count)}`,
  "in-page": (count) => `searched a page${times(count)}`,
  design: () => "looked at the design",
  terminal: () => "read the terminal",
  changes: () => "looked at the changes",
  comments: () => "read the comments",
};
const SURFACES: Record<AgentControlSurface, string> = { browser: "used the browser", computer: "used the computer", simulator: "used the simulator" };

/** What a run did, in words and in the order it began: "Read 2 files, searched,
 * changed 1 file, ran 1 command". It comes on pointing at the time. */
export function whatRunDid(events: AgentMessage[]): string {
  const counts = new Map<string, { count: number; files?: Set<string>; say: (count: number) => string }>();
  const add = (key: string, say: (count: number) => string, file?: string) => {
    const held = counts.get(key) ?? { count: 0, say };
    if (file) (held.files ??= new Set()).add(file);
    held.count = held.files?.size ?? held.count + 1;
    counts.set(key, held);
  };
  for (const item of groupBrowserToolActivity(events, { closeTail: true })) {
    if (item.kind === "browser-activity") {
      add(item.surface, () => SURFACES[item.surface]);
      continue;
    }
    const { event } = item;
    if (event.kind !== "tool") continue;
    if (event.toolKind === "subagent" || event.toolKind === "task" || matchSubagent(event)) {
      if (!isAcpTaskList(event)) { add("agent", (count) => `started ${some(count, "agent")}`); continue; }
    }
    if (!isStep(event)) continue;
    const { look, connection, plan, refs, itself, chart, files } = knownWords(event, false);
    if (itself || chart) continue;
    if (plan) add("plan", () => "made a plan");
    else if (look === "read") (files?.length ? files : [event.id]).forEach((file) => add("read", (count) => `read ${some(count, "file")}`, file));
    else if (look === "page") add("page", (count) => `read ${some(count, "page")}`);
    else if (look) add(look, LOOKED[look]);
    else if (connection) add(`connection ${connection.server}`, () => `used ${connection.name}`);
    else if (event.toolKind === "edit") editedFiles(event).forEach((file) => add("edit", (count) => `changed ${some(count, "file")}`, file));
    else if (event.toolKind === "delete") add("delete", (count) => `deleted ${some(count, "file")}`, files?.[0] ?? event.id);
    else if (refs?.some(({ kind }) => kind !== "helper")) add("chats", () => "worked with other chats");
    else if (event.toolKind === "execute") add("command", (count) => `ran ${some(count, "command")}`);
    else add("tool", (count) => `used ${some(count, "tool")}`);
  }
  const words = [...counts.values()].map(({ count, say }) => say(count)).join(", ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The files of a change, without reading the change itself: this runs over a whole run of steps. */
function editedFiles(tool: AgentToolMessage): string[] {
  const input = tool.rawInput as { changes?: unknown } | undefined;
  const paths = Array.isArray(input?.changes)
    ? input.changes.flatMap((change: { path?: unknown } | null) => typeof change?.path === "string" ? [change.path] : []) : [];
  if (paths.length) return paths;
  const { files } = knownWords(tool, false);
  return files?.length ? [...files] : [tool.id];
}

/** How many steps of a run broke. */
export const failedSteps = (events: AgentMessage[]): number => events.filter((event) => {
  if (event.kind !== "tool") return false;
  return matchSubagent(event) !== null ? event.status === "failed" : isStep(event) && knownWords(event, false).state === "failed";
}).length;
