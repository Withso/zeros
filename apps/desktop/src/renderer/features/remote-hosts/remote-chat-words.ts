import { REMOTE_ARCHIVE_FAILURES, type RemoteArchiveQuestion } from "@zeros/protocol/remote-archive";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import type { RemoteQueuedMessage, RemoteQueueView } from "../../platform/bridge/remote-chat-queues";
import { FILE_PROBLEMS, noSpaceOn } from "../../platform/bridge/remote-unavailable";

/** Every word a chat on another computer adds to the composer's own. */

export function pausedLabel({ paused, pausedHere }: Pick<RemoteQueueView, "paused" | "pausedHere">, host: string): string | undefined {
  if (!paused) return undefined;
  if (paused.reason === "away") return `Paused while ${host} was off`;
  return `Paused by ${pausedHere ? "you" : paused.by.name ?? "another device"}`;
}

export const senderLabel = ({ sender }: Pick<RemoteQueuedMessage, "sender">) => sender ? sender.name ?? "Another device" : "You";

/** Why what waits has not gone on: this device's own messages, or else what waits on that computer. */
export function waitingHere(view: Pick<RemoteQueueView, "messages" | "failed" | "problem" | "waitsForOthers">, host: string, connected: boolean, machine?: { reconnects?: true; paused?: true; local?: true; takenOff?: true }): string | undefined {
  if (connected && view.messages.some(message => message.joins)) return "The agent reads it after this step.";
  if (!view.messages.some(message => message.state !== "waiting" && message.state !== "starting")) return view.waitsForOthers && `Starts when other agents on ${host} are done.`;
  // Without its file it can't go by itself.
  if (view.problem === "file-gone") return refusalText(view.problem);
  // There is nothing to press, and somebody who waits looks for a button.
  if (!connected && machine?.takenOff) return `${host} isn’t added on this Mac any more.`;
  if (!connected) return !machine?.reconnects && !machine?.local ? `Sends when you connect ${host} again` : machine.paused ? "Sends by itself after the pause" : `Sends by itself when ${host} is back`;
  const held = view.messages.find(message => message.held)?.held;
  if (held) return held === "pairing-changed" ? `${host} was paired again. Remove this message and send it again.` : "This workspace changed. Remove this message and send it again.";
  // Said once, beside the one that came back.
  return view.problem === undefined || view.failed.length ? undefined : refusalText(view.problem, host);
}

/** Why the first message of a new chat can't go yet: its computer has to make the chat. */
export const firstWaits = (host: string, machine?: { reconnects?: true; paused?: true; local?: true }) =>
  machine?.paused ? PAUSED_BY_ZEROS : machine?.reconnects || machine?.local ? `You can send when ${host} is back` : `Connect ${host} first`;

export const AGENT_WROTE = "An agent wrote this, so it can only be removed.";
export const NOT_CONNECTED = "Connect to that computer first.";

export const refusalText = (reason: string | undefined, computer?: string) =>
  reason === "no-space" ? noSpaceOn(computer) : reason !== undefined && Object.hasOwn(REMOTE_AUTHORITY_REFUSALS, reason)
    ? REMOTE_AUTHORITY_REFUSALS[reason as keyof typeof REMOTE_AUTHORITY_REFUSALS]
    : REFUSALS[reason ?? ""] ?? "That didn’t work. Try again.";

const REFUSALS: Record<string, string> = {
  ...FILE_PROBLEMS,
  "capability-not-granted": "This device may not run agents there.",
  full: "Too many messages are saved on this device. Remove one, then try again.",
  "not-connected": NOT_CONNECTED,
  superseded: "That message was already sent.",
  "turn-ended": "The agent can’t take it now. It stays in line.",
  "attachment-missing": "A file isn’t on that computer any more. Attach it again.",
  "agent-choice-invalid": "That computer doesn’t offer this now. Choose another.",
  "agent-choice-unavailable": "There is nothing to choose for this chat now.",
  uncertain: "No answer came back. The message may have been sent.",
};

const RENAME_REFUSALS: Record<string, string> = {
  "capability-not-granted": "You may not change names there now.",
  "chat-not-in-workspace": "That chat isn’t there any more.",
  "invalid-params": "That name is too long.",
  uncertain: "No answer came back. The name may have changed.",
};
export const renameRefusal = (reason: string) => RENAME_REFUSALS[reason] ?? refusalText(reason);

const STATUS_REFUSALS: Record<string, string> = {
  "capability-not-granted": "You may not change the status there now.",
  uncertain: "No answer came back. The status may have changed.",
};
export const statusRefusal = (reason: string) => STATUS_REFUSALS[reason] ?? refusalText(reason);

const ARCHIVE_REFUSALS: Record<string, string> = {
  ...REMOTE_ARCHIVE_FAILURES,
  "capability-not-granted": "You may not archive or restore workspaces there now.",
  "unknown-workspace": "That workspace isn’t there any more.",
};
/** `host-changed`: it answered, but this device was let go of meanwhile. */
const unanswered = (reason: string) => reason === "uncertain" || reason === "outcome-unknown" || reason === "host-changed";
/** The workspace is archived there, or may be, though the archive didn't come back as done. */
export const mayBeArchived = (reason: string) => unanswered(reason) || reason === "archive-unfinished";
export const archiveRefusal = (reason: string) => unanswered(reason) ? "No answer came back. The workspace may have been archived." : ARCHIVE_REFUSALS[reason] ?? refusalText(reason);
export const restoreRefusal = (reason: string) => unanswered(reason) ? "No answer came back. The workspace may be back already." : ARCHIVE_REFUSALS[reason] ?? refusalText(reason);

/** Whose work an archive would stop. */
export function workingThere(people: Extract<RemoteArchiveQuestion, { kind: "people" }>["people"]): string {
  const [first, second] = people, name = (of: typeof first) => of?.person.name ?? "Somebody";
  if (!second) return `${name(first)}${first?.agent ? "’s agent" : ""} is working here.`;
  return `${name(first)} and ${people.length === 2 ? second.person.name ?? "somebody else" : `${people.length - 1} others`} are working here.`;
}

/** Which branch a workspace came back on, where it isn't the one it had. */
export const restoredOn = (why: "in-use" | "missing", before: string, now: string) => why === "missing"
  ? `Branch "${now}" was missing, so it was made again from its last commit.`
  : `${before && before !== now ? `Branch "${before}"` : "Its branch"} is in use in another workspace there, so this one is on a new branch "${now}".`;

/** Instead of "Offline" while Zeros has paused everybody's connections. The app connects again by itself, so nobody is asked to. */
export const PAUSED_BY_ZEROS = "Paused by Zeros";
export const offlineLine = (line: string, paused: boolean | undefined) => paused ? `${PAUSED_BY_ZEROS}.` : line;
/** Only right after the app's start, before the first answer. */
export const CONNECTING = "Connecting…";
export const CHATS_OFFLINE = "Offline. Connect to see its chats.";
export const CHAT_OFFLINE = "Offline. Connect to see this chat.";
export const FILES_OFFLINE = "Offline. Connect to see its files.";
export const CHANGES_OFFLINE = "Offline. Connect to see its changes.";
export const FILE_OFFLINE = "Offline. Connect to see this file.";
export const PANEL_OFFLINE = "Offline. Connect to that computer first.";
export const TOO_LONG = "That message is too long to send to another computer.";
export const DEFAULT_MODEL = "Default model";
