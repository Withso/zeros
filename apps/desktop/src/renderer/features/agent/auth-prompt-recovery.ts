import type { LocalMessageNote } from "@zeros/protocol/agent-messages";
import type { AgentMessage, AgentTextMessage } from "./use-agent-session";
import type { SessionsActions } from "./sessions-context";
import { claudeOrganizationStartupCode, claudeOrganizationStartupMessage } from "@zeros/protocol/claude-startup-notice";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { isAuthenticationFailureText, isLegacyAuthenticationNotice, isProviderWorkEvent } from "./transcript-notices";
import { CloudProviderFailureSchema, cloudFailureMessage, type CloudFailure, type CloudProviderFailure } from "@zeros/protocol/cloud-v2-relay";

type PromptArgs = Parameters<SessionsActions["sendPrompt"]>;
export class AuthPromptRecovery {
  private entries = new Map<
    string,
    { chatId: string; agentId: string; args: PromptArgs }
  >();
  remember(
    chatId: string,
    agentId: string,
    messageId: string,
    args: PromptArgs,
  ): void {
    this.entries.delete(messageId);
    this.entries.set(messageId, { chatId, agentId, args });
    while (this.entries.size > 32)
      this.entries.delete(this.entries.keys().next().value!);
  }
  read(
    chatId: string,
    agentId: string,
    messageId: string,
  ): PromptArgs | undefined {
    const entry = this.entries.get(messageId);
    return entry?.agentId === agentId && entry.chatId === chatId
      ? entry.args
      : undefined;
  }
  delete(chatId: string): void {
    for (const [id, entry] of this.entries)
      if (entry.chatId === chatId) this.entries.delete(id);
  }
  clear(): void {
    this.entries.clear();
  }
}

/** Written by Zeros about a failed check. Only Auto-fix sends it, and it asks before every send whether it still counts. */
export const isAutoFixNote = (message: AgentMessage | undefined): message is AgentTextMessage & { localNote: LocalMessageNote } =>
  message?.kind === "text" && message.localNote?.event === "check";
/** In the middle of a turn, the message that opened the turn stays the one to send again. */
const joinedAsNote = (message: AgentTextMessage): boolean => isAutoFixNote(message) && !!message.steeredTurnId;

const isSentPrompt = (message: AgentMessage | null | undefined): message is AgentTextMessage =>
  message?.kind === "text" && message.role === "user" && !message.queued;

/** The newest user row, also when it is another chat's note that joined the running turn. Auto-fix's own never counts there. */
export function newestUserRow(messages: readonly AgentMessage[]): AgentTextMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (isSentPrompt(message) && !joinedAsNote(message)) return message;
  }
  return undefined;
}

/** The message Retry and Resume send again. A turn that another chat's note joined still belongs to the person's own
 * message in it, or to Auto-fix's note that opened it. `opening`: the turn's first message, when it lies outside `messages`. */
export function lastUserPrompt(
  messages: readonly AgentMessage[],
  opening?: AgentMessage | null,
): AgentTextMessage | undefined {
  const newest = newestUserRow(messages);
  if (!newest) return isSentPrompt(opening) ? opening : undefined;
  const turnId = newest.localNote && newest.steeredTurnId;
  if (!turnId) return newest;
  const isOwn = (message: AgentMessage | null | undefined): message is AgentTextMessage =>
    isSentPrompt(message) && !message.localFrom && !joinedAsNote(message) && (!message.localNote || isAutoFixNote(message)) &&
    (message.steeredTurnId ?? message.id) === turnId;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (isOwn(message)) return message;
  }
  return isOwn(opening) ? opening : newest;
}

// Compatibility for already-persisted provider failures. Ordinary assistant
// discussion of OAuth/keys is not an authentication gate.
export function isAuthenticationNotice(message: AgentMessage): boolean {
  return isLegacyAuthenticationNotice(message);
}
export function authenticationTurn(
  events: readonly AgentMessage[],
  failureKind?: string,
): boolean {
  // A typed provider failure outranks legacy notice wording. A model or rate
  // error can quote sign-in advice without requiring authentication.
  const kind = failureKind ?? latestTurnFailureKind(events);
  if (kind) return kind === "auth-required";
  return events.some(isAuthenticationNotice);
}

function latestTurnFailureKind(events: readonly AgentMessage[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind === "error_notice" && !isQuietTranscriptNotice(event) && !event.parentToolId &&
        !event.recoverable && event.severity === "error" && event.turnFailure) return event.turnFailure.kind;
  }
  return undefined;
}
export function authenticationTurnOutput(
  events: AgentMessage[],
): AgentMessage[] {
  return events.filter(
    (event) =>
      !isAuthenticationNotice(event) &&
      !(event.kind === "error_notice" && !event.parentToolId &&
        !event.recoverable && (event.turnFailure?.kind === "auth-required" ||
          (!event.turnFailure && isAuthenticationFailureText(event.message)))) &&
      !(
        event.kind === "tool" &&
        event.toolKind === "model_switch" &&
        (event.rawInput as { toModel?: string } | undefined)?.toModel ===
          "<synthetic>"
      ),
  );
}

export function cloudAuthenticationFailure(events: readonly AgentMessage[], failure?: { cloud?: CloudFailure } | null): CloudProviderFailure | undefined {
  const current = CloudProviderFailureSchema.safeParse(failure?.cloud);
  if (current.success && current.data.reason === "auth-required") return current.data;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind !== "error_notice" || event.parentToolId || event.recoverable) continue;
    const cloud = CloudProviderFailureSchema.safeParse(event.cloud);
    if (cloud.success && cloud.data.reason === "auth-required") return cloud.data;
  }
}

/** The product Sign in notice owns this explanation outside the activity feed.
 * Legacy and other providers retain their existing generic sign-in copy. */
export function authenticationFailureMessage(
  events: readonly AgentMessage[],
  failure?: { advice?: string; cloud?: CloudFailure } | null,
): string | undefined {
  const cloud = cloudAuthenticationFailure(events, failure);
  if (cloud) return cloudFailureMessage(cloud);
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind === "error_notice" && !event.parentToolId && !event.recoverable && event.code === "org_config_refused")
      return claudeOrganizationStartupMessage(event.code);
  }
  const code = claudeOrganizationStartupCode(failure?.advice);
  return code === "org_config_refused" ? claudeOrganizationStartupMessage(code) : undefined;
}

/** A later prompt alone does not prove sign-in. Historical auth notices become
 * resolved only after this conversation receives real parent model work. */
export function authenticationTurnState(input: {
  userPrompt: AgentTextMessage | null | undefined;
  events: readonly AgentMessage[];
  failureKind?: string;
  isTail: boolean;
  inFlight: boolean;
  recovered?: boolean;
  readOnly?: boolean;
}): "sign-in" | "stopped" | "signed-in" | null {
  if (!input.userPrompt) return null;
  const kind = (input.isTail ? input.failureKind : undefined) ?? latestTurnFailureKind(input.events);
  const blocked = kind ? kind === "auth-required" : !!input.userPrompt.authRecovery || authenticationTurn(input.events);
  if (!blocked) return null;
  if (!input.isTail || input.readOnly) return input.recovered ? "signed-in" : "stopped";
  return input.inFlight ? null : "sign-in";
}

export function latestAuthenticationRecoveryTurn(
  turns: readonly { events: readonly AgentMessage[] }[],
): number {
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index].events.some(isProviderWorkEvent)) return index;
  }
  return -1;
}

/** These messages remain in Zeros history but may never have reached the
 * provider. Carry them as context on the next ordinary send, once. The next
 * unblocked user message becomes the boundary, so later sends do not replay
 * them again. The current admission placeholder is excluded by identity. */
export function pendingAuthenticationPrompts(
  messages: readonly AgentMessage[],
  currentMessageId?: string,
): AgentTextMessage[] {
  const pending: AgentTextMessage[] = [];
  let legacyFailure = false;
  let terminal: { turnId: string; kind: string } | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.kind === "error_notice" && !message.parentToolId && !message.recoverable && message.severity === "error") terminal ??= message.turnFailure;
    if (isAuthenticationNotice(message)) legacyFailure = true;
    if (
      message.kind !== "text" ||
      message.role !== "user" ||
      message.queued ||
      joinedAsNote(message) ||
      message.id === currentMessageId
    )
      continue;
    const blocked = terminal?.turnId === message.id
      ? terminal.kind === "auth-required"
      : !!message.authRecovery || legacyFailure;
    if (!blocked) break;
    if (!isAutoFixNote(message)) pending.push(
      message.authRecovery
        ? message
        : {
            ...message,
            authRecovery: { text: message.text },
          },
    );
    legacyFailure = false;
    terminal = undefined;
  }
  return pending.reverse();
}
