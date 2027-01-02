import { chatApprovalName } from "@zeros/protocol/agent-approvals";
import { GO_ON, GO_ON_NOT } from "../../../../../../shared/agent-handover";
import { shownText } from "../../../../../../shared/machine-text";
import type { PermissionOption, RequestPermissionRequest } from "../../../../platform/bridge/agent-events";
import { providerRejectOption } from "../../permission-card";
import { curly, isGrave } from "./ask-view";

/** `once`: ↵. `lasts`: ⌘↵. `project`: ⇧⌘↵. `no`: ⌫. */
export type AnswerKey = "once" | "lasts" | "project" | "no";
export interface Answer {
  id: string;
  name: string;
  /** It takes what is written in the box along. Only ever the first No. */
  no: boolean;
  /** Without a text. */
  key?: AnswerKey;
}
export interface Answers {
  rows: Answer[];
  /** The No is chosen from the start, ↵ means it, and no key says yes. */
  startsOnNo: boolean;
}
/** What stands at the end of a row and what the same key does. */
export type Hint = "↵" | "⌘↵" | "⇧⌘↵" | "⌫";

const KEYS: Record<PermissionOption["kind"], AnswerKey> = { allow_once: "once", allow_always: "lasts", allow_always_project: "project", reject_once: "no", reject_always: "no" };

/** The agent's own answers, in its order and with its words, as permission-card.tsx has them. */
export function permissionAnswers(request: RequestPermissionRequest): Answers {
  const raw = request.toolCall.rawInput as { approvalKind?: string; command?: unknown } | null | undefined, must = request.requiresExplicitApproval === true;
  // Codex workers that predate `approveOnce` mark only the raw command.
  const once = must && (request.approveOnce === true || raw?.approvalKind === "humanCommand"), own = must && request.ownAnswers === true, names = !must && request.useOptionNames === true;
  const options = must ? request.options.filter(({ kind }) => kind === "allow_once" || kind === "reject_once" || (request.offersAlways === true && kind === "allow_always")) : request.options;
  const reject = providerRejectOption(options, names), of = (kind: PermissionOption["kind"]) => options.find(option => option.kind === kind);
  const yes = of("allow_once"), always = of("allow_always"), project = of("allow_always_project");
  const list: [PermissionOption | undefined, string][] = names ? options.map(option => [option, option.name]) : [
    [yes, own ? yes!.name : once ? "Approve once" : "Yes"], [always, must ? always?.name ?? "" : chatApprovalName(request.toolCall.title, raw?.command)], [project, project?.name ?? ""], [reject, own ? reject!.name : "No"]];
  const taken = new Set<AnswerKey>(), grave = isGrave(request);
  return {
    startsOnNo: must,
    rows: list.flatMap(([option, name]) => {
      if (!option) return [];
      const key = KEYS[option.kind], first = !taken.has(key);
      taken.add(key);
      return [{ id: option.optionId, name: curly(name), no: option === reject, ...(first && !must && !(grave && key !== "no") && { key }) }];
    }),
  };
}

/** A command for another place: Deny first, nothing chosen, and no key answers. */
export const placeCommandAnswers = (always: boolean): Answers => ({
  startsOnNo: false,
  rows: [{ id: "deny", name: "Deny", no: true }, { id: "yes", name: "Yes", no: false }, ...(always ? [{ id: "always", name: "Yes always", no: false }] : [])],
});

/** Work for another place, as permission-card.tsx has it: No is chosen. `always`: the project that can be allowed for good. */
export const handoverAnswers = (always?: string): Answers => ({
  startsOnNo: true,
  rows: [{ id: "allow", name: "Approve once", no: false }, ...(always ? [{ id: "always", name: `Always allow in ${shownText(always)}`, no: false }] : []), { id: "deny", name: "No", no: true }],
});
export const GO_ON_ANSWERS: Answers = { startsOnNo: true, rows: [{ id: "allow", name: GO_ON, no: false }, { id: "deny", name: GO_ON_NOT, no: true }] };

const HINTS: Record<AnswerKey, Hint> = { once: "↵", lasts: "⌘↵", project: "⇧⌘↵", no: "⌫" };

/** `written`: the box holds a text for this ask, so ↵ means "No with your text" and every other key belongs to the text.
 * `sends`: what sends a message. When it's ⌘↵, that press must not grant something that lasts. */
export function answerHint({ startsOnNo }: Answers, { key, no }: Answer, { written, sends }: { written: boolean; sends: "enter" | "mod-enter" }): Hint | null {
  if (written) return no ? sends === "enter" ? "↵" : "⌘↵" : null;
  if (startsOnNo) return no ? "↵" : null;
  if (key === "lasts" && sends !== "enter") return null;
  return key ? HINTS[key] : null;
}

export interface Press { key: string; meta: boolean; shift: boolean; alt: boolean }
/** The answer that a key gives while nothing is written, or null. Whether it may answer yet is for the caller (card-arming.ts). */
export function answerFor(answers: Answers, { key, meta, shift, alt }: Press, sends: "enter" | "mod-enter"): Answer | null {
  const of = (wanted: AnswerKey) => answers.rows.find(row => row.key === wanted) ?? null;
  if (alt) return null;
  const no = answers.startsOnNo ? answers.rows.find(row => row.no) ?? null : of("no");
  if (key === "Backspace" || key === "Delete") return meta || shift ? null : no;
  if (answers.startsOnNo) return key === "Enter" && !meta && !shift ? no : null;
  if (key !== "Enter") return null;
  if (meta && shift) return of("project") ?? of("lasts");
  if (meta) return sends === "enter" ? of("lasts") : null;
  return shift ? null : of("once");
}
