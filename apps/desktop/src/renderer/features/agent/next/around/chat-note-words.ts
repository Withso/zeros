import { AlarmClock, Check, Clock3, FileText, MessageSquareText, Package, PackageX, RotateCcw, Scissors, Shield, Shuffle, Target, Wallet } from "lucide-react";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import type { AgentSendFailureReason } from "../../agent-send-failure-toast";
import { CHAT_REPLY_SOURCE, CHAT_SELECTION_SOURCE } from "../../chat-selection";
import type { ChatNote, NoteAct } from "./chat-notes";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : typeof error === "string" ? error : "").trim();
/** Zeros' own reasons in five words at most. */
const KNOWN: readonly [RegExp, string][] = [
  [/frame context connection is unavailable|not connected to the zeros engine/i, "Zeros is still connecting"],
  [/frame (?:context )?changed|selected frame context/i, "The chosen frame changed"],
  [/too many selected design targets/i, "Too much chosen in Design"],
  [/cloud workspace identity is unavailable/i, "Open the workspace again"],
  [/not connected to the cloud workspace/i, "Cloud isn’t connected yet"],
  [/^choose a workspace before/i, "Choose a folder first"],
  [/^the file for .* is unavailable/i, "A file isn’t there"],
  [/^this agent (?:isn['’]t|is not) available|agent no longer available/i, "The agent isn’t available"],
];
/** Why it didn't work: in short where Zeros knows it, otherwise a program's own words behind Details. */
export function reasonOf(error: unknown): Pick<ChatNote, "more" | "details"> {
  const words = messageOf(error), known = KNOWN.find(([pattern]) => pattern.test(words))?.[1];
  return known ? { more: known } : words ? { details: sanitizeProviderDisplayText(words) } : {};
}
const LONGEST = 36;
/** A name keeps its beginning and its end. */
export const shortName = (name: string) => (name.length > LONGEST ? `${name.slice(0, LONGEST - 12)}…${name.slice(-11)}` : name);
/** "Larger than 20 MB", or nothing when the reason isn't its size. */
const sizeIn = (reason: string | undefined) => { const size = reason?.match(/(?:larger than|exceeds the) ([\d.,]+ ?[KMG]?B)\b/i)?.[1]; return size && `Larger than ${size}`; };

export const COSTS_MORE: ChatNote = { id: "costs", sign: Wallet, title: "Next answer costs more", more: "Reads the whole chat", closes: true, until: "answer" };
export const STILL_SENDING: ChatNote = { id: "send", sign: Clock3, title: "Still sending", more: "Try again in a moment", until: "over", over: (now) => !now.sending };
export const BACK_IN_BOX: ChatNote = { id: "send", red: true, title: "Not sent", more: "Back in the box", over: (now) => now.empty };
export const RESTARTED: ChatNote = { id: "restarted", place: "said", sign: RotateCcw, title: "Claude restarted" };
export const NOT_STARTED: ChatNote = { id: "restarted", sign: RotateCcw, title: "Nothing to restart yet", more: "Claude hasn’t started", closes: true };

/** The text is still in the box. */
export const notSent = (error: unknown, again?: NoteAct["run"]): ChatNote =>
  ({ id: "send", red: true, title: "Not sent", ...reasonOf(error), ...(again ? { main: { label: "Try again", run: again }, over: (now) => now.empty } : {}) });
const BECAUSE: Record<AgentSendFailureReason, string> = {
  history_unavailable: "The chat can’t be loaded", workspace_start_timeout: "Workspace is still starting", queued_timeout: "Workspace wasn’t ready in time", workspace_stopped: "Workspace stopped",
  user_stopped: "You stopped it", workspace_archived: "Workspace is archived", workspace_unavailable: "Workspace isn’t available", unknown: "Look at the chat first",
};
export const notSentBecause = (reason: AgentSendFailureReason, main?: NoteAct): ChatNote => ({ id: "send", red: true, title: "Not sent", more: BECAUSE[reason], ...(main ? { main } : { closes: true }), over: (now) => now.empty && now.waiting === 0 });
export const reconnecting = (again: NoteAct["run"]): ChatNote =>
  ({ id: "send", red: true, title: "Not sent", more: "The chat is reconnecting", main: { label: "Try again", run: again }, over: (now) => now.empty });
/** A reply goes out at once, and now it can't. Its text stays in its field. */
export const replyBlocked = (why: "sending" | "starting" | "asked"): ChatNote =>
  why === "sending" ? STILL_SENDING : why === "starting" ? { id: "send", sign: Clock3, title: "Workspace is still starting", more: "Add the reply to the box", closes: true }
    : { id: "send", sign: Clock3, title: "Answer the question first", more: "Then the reply can go", closes: true };
export const planNotStarted = (message: string): ChatNote =>
  ({ id: "plan", red: true, title: /leave plan mode/i.test(message) ? "Plan mode still on" : "Not sent", more: "The plan hasn’t started", closes: true });
/** A message that waits stays in its place. */
export const notSentNow = (): ChatNote => ({ id: "send-now", unlessSaid: true, red: true, title: "Not sent yet", more: "It still waits", until: "over", over: (now) => now.waiting === 0 });
/** What was changed is still in its field. */
export const changeNotSaved = (error: unknown): ChatNote => ({ id: "edit", red: true, title: "Change not saved", ...reasonOf(error) });
export const changeNotSent = (error: unknown): ChatNote =>
  /couldn['’]t undo the reset/i.test(String(error)) ? { id: "edit", red: true, title: "Reset not undone", closes: true } : { id: "edit", red: true, title: "Change not sent", ...reasonOf(error), closes: true };
export const noNewChat = (error: unknown): ChatNote => ({ id: "send", red: true, title: "No new chat", ...reasonOf(error), closes: true });

export const queueFull = (most: number): ChatNote => ({ id: "queue", sign: Clock3, title: `${most} messages wait`, more: "Send this one later", until: "over", over: (now) => now.waiting < most });
export const messagesWait = (): ChatNote => ({ id: "switch", sign: Shuffle, title: "Messages are waiting", more: "Send or delete them first", until: "over", over: (now) => now.waiting === 0 });
export const nextModel = (model: string): ChatNote => ({ id: "switch", sign: Shuffle, title: `${model} is next`, more: "After this answer", until: "over" });
export const agentNotChanged = (why: { more?: string; details?: string }, again?: NoteAct["run"]): ChatNote =>
  ({ id: "switch", red: true, title: "Agent not changed", ...why, closes: again ? undefined : true, ...(again && { main: { label: "Try again", run: again } }) });
export const agentStillWorks = (): ChatNote => ({ id: "switch", sign: Shuffle, title: "Agent not changed", more: "An answer is running", until: "over", over: (now) => !now.working && now.waiting === 0 });
/** What was chosen before counts on. */
export const optionNotChanged = (option: string, still: string | undefined, error: unknown, again: NoteAct["run"]): ChatNote => {
  const { more, details } = reasonOf(error);
  return { id: "option", red: true, title: `${option} not changed`, more: still ? `Still ${still}` : more, details, main: { label: "Try again", run: again }, closes: true };
};

export const goalNot = (done: "saved" | "paused" | "resumed" | "deleted", error: unknown, again: NoteAct["run"]): ChatNote =>
  ({ id: "goal", sign: Target, red: true, title: `Goal not ${done}`, ...reasonOf(error), main: { label: "Try again", run: again }, closes: true });
export const NO_GOALS: ChatNote = { id: "goal", sign: Target, title: "No goals here", more: "Cloud doesn’t have them yet", closes: true };

export const agentGone = (name: string, choose?: NoteAct["run"]): ChatNote =>
  ({ id: "send", sign: PackageX, title: `${name} not available`, ...(choose && { main: { label: "Choose another agent", run: choose } }) });
export const agentMissing = (name: string, settings: NoteAct["run"]): ChatNote => ({ id: "send", sign: Package, title: `${name} not installed`, main: { label: "Open Settings", run: settings } });

/** What hangs in the box as a chip, and what people call it. */
export interface Attached { source?: string; name: string; reason?: string }
const called = ({ source = "", name }: Attached) =>
  source.startsWith(CHAT_SELECTION_SOURCE) ? "Chosen words" : source.startsWith(CHAT_REPLY_SOURCE) ? "Reply" : source.startsWith("plan:") ? "Plan" : shortName(name);
/** It hangs in the box, but no agent would get it. */
export const tooLong = (chip: Attached, remove?: () => void): ChatNote => ({
  id: `chip:${chip.source ?? chip.name}`, sign: Scissors, title: `${called(chip)} too long`, more: "Won’t be sent",
  ...(remove && { main: { label: "Remove", run: remove } }), closes: remove ? undefined : true, over: ({ attached, empty }) => empty || !!chip.source && !attached.includes(chip.source),
});
/** They hold the message back, so it is still in the box. */
export function heldBack(files: readonly Attached[], remove?: () => void): ChatNote {
  const [first] = files, several = files.length > 1, size = sizeOf(files), name = shortName(first?.name ?? "");
  const more = several ? `${files.length} files ${files.every(({ reason }) => sizeIn(reason)) ? "are too large" : "can’t be attached"}` : size ? `${name} ${size.replace("Larger", "larger")}` : `${name} can’t be attached`;
  return {
    id: "send", red: true, title: "Not sent", more, ...(several || !size ? { details: reasonsOf(files) } : {}),
    ...(remove && { main: { label: several ? "Remove them" : "Remove", run: remove } }), over: (now) => now.empty,
  };
}
export function notAttached(files: readonly Attached[]): ChatNote {
  const [first] = files, one = files.length === 1, size = sizeOf(files), kind = files.every(({ reason }) => /^Archives,/.test(reason ?? "")) ? "Archives and programs aren’t supported" : undefined;
  return {
    id: one ? `file:${first!.name}` : "files", red: true, title: one ? `${shortName(first!.name)} not attached` : `${files.length} files not attached`, more: size ?? kind,
    ...(one && (size || kind || !first!.reason) ? {} : { details: size || kind ? files.map(({ name }) => name).join("\n") : reasonsOf(files) }), closes: true,
  };
}
const reasonsOf = (files: readonly Attached[]) => files.map(({ name, reason }) => (reason ? `${name}: ${reason}` : name)).join("\n");
/** The one size that none of them may have. */
const sizeOf = (files: readonly Attached[]) => { const size = sizeIn(files[0]?.reason); return files.every(({ reason }) => sizeIn(reason) === size) ? size : undefined; };
export const chatNotAttached = (what: "Chat" | "Plan", error: unknown, again: NoteAct["run"]): ChatNote => ({ id: "attach", red: true, title: `${what} not attached`, ...reasonOf(error), main: { label: "Try again", run: again }, closes: true });
export const NO_ANSWERS = (all: NoteAct["run"]): ChatNote => ({ id: "attach", sign: MessageSquareText, title: "No answers yet", main: { label: "Attach all of it", run: all } });
export const NOTHING_THERE: ChatNote = { id: "attach", sign: MessageSquareText, title: "That chat is empty", closes: true };
export const NO_PLAN: ChatNote = { id: "attach", sign: FileText, title: "No plan yet", more: "In that chat", closes: true };
/** Some of it is missing, and the agent doesn't know that by itself. */
export const onlyNewest = (source: string): ChatNote =>
  ({ id: `chip:${source}`, sign: Scissors, title: "Only the newest part attached", more: "The chat is too long", closes: true, over: ({ attached, empty }) => empty || !attached.includes(source) });
/** Some files of a folder are missing. */
export const onlyFirst = (count: number, folder: string): ChatNote => ({ id: `file:${folder}`, sign: Scissors, title: `Only ${count} files attached`, more: `${shortName(folder)} has more`, closes: true });
export const NO_OUTPUT: ChatNote = { id: "attach", sign: FileText, title: "No output yet", closes: true };
export const noPictures = (error: unknown): ChatNote => ({ id: "attach", red: true, title: "No pictures from the video", ...reasonOf(error), closes: true });
/** Its path stands in the box in its place. */
export const onlyPath = (name: string, error: unknown): ChatNote => ({ id: `file:${name}`, red: true, title: `${shortName(name)} not attached`, more: "Only its path is", ...pickDetails(error), closes: true });
const pickDetails = (error: unknown) => { const { more, details } = reasonOf(error); return details ? { details } : more ? { details: more } : {}; };
export const BOX_NOT_THERE: ChatNote = { id: "attach", red: true, title: "Not added to the box", more: "Try again in a moment", closes: true };

/** A message that waits, and the reason it couldn't go. */
export const queuedNotSent = (error: unknown, again: NoteAct["run"]): ChatNote =>
  ({ id: "send-now", red: true, title: "Not sent", ...reasonOf(error), main: { label: "Try again", run: again }, until: "over", over: (now) => now.waiting === 0 });
/** It may have arrived. Sent again, the agent could read it twice. */
export const NOT_SURE_SENT: ChatNote = { id: "send-now", red: true, title: "May not have arrived", more: "Look before you send again", closes: true };
export const CHANGED_MEANWHILE: ChatNote = { id: "edit", sign: Clock3, title: "Change not saved yet", more: "You wrote more since", closes: true };
export const ALREADY_SENT: ChatNote = { id: "edit", sign: Check, title: "Already sent", closes: true };
export const notTakenBack = (again?: NoteAct["run"]): ChatNote => ({ id: "edit", red: true, title: "Message not taken back", more: "It still goes out", ...(again ? { main: { label: "Try again", run: again } } : { closes: true }) });
export const NOT_BACK_YET: ChatNote = { id: "edit", red: true, title: "Message not back yet", more: "It’s kept", closes: true };
export const planAnswer = (state: string, still: boolean): ChatNote =>
  ({ id: "plan", red: true, title: state === "cancelled" || state === "interrupted" ? "Plan answer stopped" : "Plan answer not sent", ...(still ? { more: "Answer it again" } : {}), closes: true });
/** What comes from now on may be missing when the chat is opened again. */
export const notSaved = (why: "disk" | "workspace-disk" | "other"): ChatNote =>
  ({ id: "save", red: true, title: "Chat not saved", ...(why === "other" ? {} : { more: why === "disk" ? "Disk is full" : "The workspace’s disk is full" }), until: "answer", closes: true });

export const STAYS_AWAKE = (settings: NoteAct["run"]): ChatNote => ({ id: "awake", place: "said", sign: AlarmClock, title: "Claude stays awake", main: { label: "Open Settings", run: settings } });
export const CAME_LATE: ChatNote = { id: "late", place: "said", sign: MessageSquareText, title: "Answer came late, sent as a message", until: "answer" };
export const ALLOWED_ONCE: ChatNote = { id: "allowed", place: "said", sign: Check, title: "Allowed once, for your next message" };
export const notAllowed = (error: unknown): ChatNote => (/no longer available/i.test(messageOf(error)) ? { id: "allowed", place: "said", sign: Shield, title: "Allowed too late, the answer was over" }
  : { id: "allowed", place: "said", red: true, title: "Step not allowed", ...reasonOf(error) });
export const NOT_WAITING: ChatNote = { id: "late", place: "said", sign: Shield, title: "No longer waiting for your answer" };
