import {
  AlarmClock, EyeOff, FolderX, HandHelping, LifeBuoy, MemoryStick, MessageCircleQuestionMark, MessageSquareText, Plug, Puzzle, RotateCcw,
  Scissors, Shield, ShieldAlert, ShieldCheck, Shuffle, TriangleAlert, Unplug, Wallet, type LucideIcon,
} from "lucide-react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import type { ModelFallbackInfo, WakeupNoticeInfo } from "@zeros/protocol/agent-events";
import { modelSettingsText } from "@zeros/protocol/agent-messages";
import { CLAUDE_APPROVAL_UNAVAILABLE_CODE, CLAUDE_AUTO_UNCHECKED_CODE } from "@zeros/protocol/claude-auto-mode";
import type { CodexModeration } from "@zeros/protocol/codex-chat";
import { CloudMcpFailureSchema, mcpServerNameFromNote } from "@zeros/protocol/cloud-v2-relay";
import type { RemoteHostNotice, RemoteWentBack } from "../../../../platform/bridge/remote-transcripts";
import type { ChatEffort } from "../../../../state/store";
import { displayNameForModelValue, effortLabel } from "../../model-catalog";
import { isTransientConnectionNotice, isUsageNotice } from "../../transcript-notices";
import type { AgentMessage } from "../../use-agent-session";
import { stopsForWord } from "./host-notes";

/** What a person can do about it. */
export type NoticeDo = "manual" | "chrome" | "send-again";
/** One thing that only happened, in the chat. */
export interface NoticeLine {
  /** `now`: it goes on right now, so its sign moves. `card`: a grey card, until the chat goes on. */
  place: "line" | "card" | "now";
  sign?: LucideIcon;
  /** The agent's logo in place of a sign. */
  agent?: string;
  red?: boolean;
  title: string;
  /** A command or a name, in the letters of code behind the title. */
  code?: string;
  more?: string;
  /** Below it, on the card. */
  second?: string;
  /** Never folded and never shortened. */
  loud?: string;
  /** A click shows them: the words it was made from, where they say more. */
  words?: string;
  main?: { do: NoticeDo; label: string };
}
export interface NoticeFacts {
  agent: string;
  name: string;
  /** Its answer is still coming, and this is the newest thing in it. */
  now: boolean;
  /** Nothing came after its answer. */
  last: boolean;
  /** The end of the answer says what went wrong. */
  failed: boolean;
  /** This person only reads here, so nothing stands above a box. */
  reads: boolean;
  /** The chat runs on another computer, which sends the texts without their codes. */
  remote: boolean;
  /** That computer, when its name is known. */
  computer?: string;
  locales?: string;
  timeZone?: string;
}

const line = (sign: LucideIcon, title: string, rest: Partial<NoticeLine> = {}): NoticeLine => ({ place: "line", sign, title, ...rest });
const step = (count: string) => (count === "1" ? "1 step" : `${count} steps`);

/**
 * The words of a notice in the chat. Null: it isn't said here, because it is
 * over or stands above the box or at the end of the answer. Undefined: it is no
 * notice, and is drawn as the text or step it is.
 */
export function noticeLine(message: AgentMessage, facts: NoticeFacts): NoticeLine | null | undefined {
  if (message.kind === "error_notice") return errorNotice(message, facts);
  if (message.kind !== "text" || message.role === "user" || message.role === "thought") return undefined;
  if (message.moderation && message.moderation.mode !== "show") return moderation(message.moderation, facts.last);
  if (message.wakeupNotice) return wakeUp(message.wakeupNotice, facts);
  if (message.modelFallback) return fallback(message.modelFallback);
  if ((message as RemoteWentBack).wentBack) return line(RotateCcw, message.text);
  if ((message as { remoteGap?: boolean }).remoteGap) return line(Scissors, facts.computer ? `A part of this answer is missing. ${facts.computer} didn’t record it.` : "A part of this answer is missing. The other computer didn’t record it.");
  // The end of the answer says it.
  if ((message as RemoteHostNotice).hostNotice) return null;
  const spoken = (message.messageId ?? message.id).startsWith("claude-feedback-") || facts.remote;
  return spoken ? spokenNotice(message.text.trim(), facts.name) : undefined;
}

/** The one below an answer that is shown, and always in full. */
export const helpline = (moderation: CodexModeration | undefined): NoticeLine | null =>
  moderation?.mode === "show" && moderation.annotation ? { place: "line", sign: LifeBuoy, title: "", loud: "Codex recommends contacting a wellbeing helpline." } : null;

function errorNotice(message: Extract<AgentMessage, { kind: "error_notice" }>, facts: NoticeFacts): NoticeLine | null {
  const { code, message: text } = message, { name, now } = facts;
  if (isTransientConnectionNotice(message)) return now ? { place: "now", title: `Reconnecting to ${name}` } : null;
  if (stopsForWord(code, text)) return null;
  // What a connection needs stands above the box, with the button that helps.
  if (code === "mcp_sign_in") return null;
  const connection = CloudMcpFailureSchema.safeParse(message.cloud);
  if (connection.success) return facts.reads ? line(Unplug, `${mcpServerNameFromNote(connection.data, text) ?? "Connection"} not connected`) : null;
  if (isUsageNotice(message)) {
    // A cost stands above the box until somebody closes it, and from the next message on also here.
    if (isExtraUsage(text)) return facts.last && !facts.reads ? null : line(Wallet, "Extra usage", { more: "Costs extra from now on" });
    return facts.failed ? null : line(TriangleAlert, "Usage limit reached");
  }
  switch (code) {
    case CLAUDE_AUTO_UNCHECKED_CODE: {
      const many = /couldn't check (\d+) actions?,/.exec(text)?.[1], one = /couldn't check (.+), so Claude didn't run it\.$/s.exec(text)?.[1];
      const main = { do: "manual", label: "Switch to Manual" } as const;
      return many || !one || one === "an action" ? line(Shield, `Auto couldn’t check ${step(many ?? "1")}`, { main }) : line(Shield, "Auto couldn’t check", { code: one, main });
    }
    case CLAUDE_APPROVAL_UNAVAILABLE_CODE: {
      const many = /^(\d+) actions needed approval/.exec(text)?.[1], one = /^(.+) needed approval and nobody/s.exec(text)?.[1];
      return line(Shield, `${step(many ?? "1")} skipped, nobody to approve`, { ...(!many && one && one !== "an action" && { words: one }) });
    }
    case "claude-chrome-setup": return line(Plug, "Chrome isn’t set up", { main: { do: "chrome", label: "Open Settings" } });
    case "model_safety_buffering": return now ? { place: "now", title: `${name} checks its answer` } : null;
    case "strict_safety_review": return line(ShieldCheck, `${name} checks more closely now`);
    case "review_unavailable": return line(ShieldAlert, `Safety check failed, so ${name} asks`);
    case "subagent_folder_hidden": return line(FolderX, "Agent stopped, folder not allowed");
    case "codex_hook_blocked": return hook(text) ?? line(HandHelping, "Stopped by a hook");
    case "cloud-question-unsupported": return line(MessageCircleQuestionMark, "Questions don’t work in Cloud yet");
    case "cloud-mcp-elicitation-unsupported": return /link/.test(text) ? line(Unplug, "Link can’t open in Cloud") : line(Unplug, "Tool can’t ask you in Cloud yet");
  }
  const known = spokenNotice(text, name);
  if (known) return known;
  // The end of the answer says what ended it.
  if (facts.failed && message.severity === "error" && !message.recoverable && !message.parentToolId) return null;
  const [title, rest] = split(text);
  return line(TriangleAlert, title, { ...rest, red: message.severity === "error" && !message.recoverable });
}

/** Notices that come as a plain sentence, known by all of it. */
function spokenNotice(text: string, name: string): NoticeLine | undefined {
  const found = hook(text);
  if (found) return found;
  if (/^Claude couldn't save this rule, so it applies to this chat only\.$/.test(text)) return line(Shield, "Rule not saved, only for this chat");
  const plugin = /^Couldn't install (?:the (.{1,160}) plugin|a Claude plugin)\.$/.exec(text);
  if (plugin) return line(Puzzle, `${plugin[1] ?? "Plug-in"} not installed`);
  const ended = /^Zeros stopped (.{1,80}) \([^()]*\) because the workspace was almost out of memory\.$/.exec(text);
  if (ended) return line(MemoryStick, `${ended[1]} stopped, memory full`);
  switch (text) {
    case "The agent did not apply your follow-up.": return line(MessageSquareText, "Not read", { main: { do: "send-again", label: "Send again" } });
    case HOST_START.resumed: return line(MessageSquareText, "Started a new conversation");
    case HOST_START.mode: return line(Shield, `Permission not available, ${name} asks`);
    case HOST_START.asks: return line(Shield, `Needs full access there, so ${name} asks`);
    case HOST_START.model: return line(Shuffle, "Model not available there, default used");
    case HOST_START.settings: return line(Shuffle, "Effort or speed not available there, left out");
  }
  return undefined;
}
/** What the other computer says before it begins (engine/host/agent-sessions.ts). */
export const HOST_START = {
  resumed: "The agent couldn't resume this chat's earlier session on the host, so it started a new one.",
  mode: "This chat's permission mode isn't available on the host, so the agent asks before acting.",
  asks: "This chat's mode acts without asking, which needs full access to this computer. For you the agent asks.",
  model: "This chat's model isn't available on the host now, so the agent uses its default model.",
  settings: "This chat's model no longer has the chosen effort or speed on the host, so it runs without it.",
};

function hook(text: string): NoticeLine | undefined {
  const own = /^A hook stopped Claude(?:: (.+?))?\.?$/s.exec(text);
  if (own) {
    const [why, rest] = own[1] ? split(own[1]) : [];
    return line(HandHelping, why ? `Stopped by a hook: ${why}` : "Stopped by a hook", rest);
  }
  if (text === "A hook gave no usable answer, so it didn't check this action.") return line(HandHelping, "Hook failed, nothing checked");
  // Codex names the moment it runs at, and nothing else.
  const codex = /^The ([A-Za-z0-9]{1,120}) hook (blocked this action|failed|stopped the agent)\.$/.exec(text);
  return codex ? line(HandHelping, codex[2] === "failed" ? "Hook failed, nothing checked" : "Stopped by a hook", { words: text }) : undefined;
}

const PAST_LENGTH = 120;
/** A long or many-lined text stays one line, and a click shows all of it. */
function split(text: string): [string, { words?: string }] {
  const whole = text.trim(), first = whole.split("\n", 1)[0]!.trim();
  if (first === whole && whole.length <= PAST_LENGTH) return [whole.replace(/\.$/, ""), {}];
  const cut = first.length > PAST_LENGTH ? `${first.slice(0, PAST_LENGTH - 1).replace(/\s+\S*$/, "")}…` : first.replace(/[.:]$/, "");
  return [cut, { words: whole }];
}

export const isExtraUsage = (text: string) => text === "Claude has reached its included usage limit. Extra usage is available." || text === "Claude is using extra usage.";

function moderation(display: Exclude<CodexModeration, { mode: "show" }>, last: boolean): NoticeLine {
  if (display.mode === "hide") return line(EyeOff, display.replacement ? "Answer hidden by Codex." : "Answer hidden by Codex", { ...(display.replacement && { loud: "It recommends contacting a wellbeing helpline." }) });
  const more = display.reason === "cyber" ? "Cybersecurity rules" : display.reason === "protection" ? "Protection rules" : undefined;
  const second = display.reason === "cyber" && display.trustedAccess === false ? "Your admin can ask for access" : display.reason === "protection" ? display.protectionType : undefined;
  return { place: last ? "card" : "line", agent: "codex", title: "Blocked by Codex", more, second, ...(!last && second && { words: second }) };
}

function wakeUp({ source, reason, scheduledFor }: WakeupNoticeInfo, { locales, timeZone }: NoticeFacts): NoticeLine {
  const what = reason?.trim();
  if (source === "provider_activity" || !what) return line(AlarmClock, "Woke up and went on.");
  const due = typeof scheduledFor === "number" && scheduledFor > 0 && scheduledFor <= 8.64e15
    ? new Intl.DateTimeFormat(locales, { hour: "numeric", minute: "2-digit", timeZone }).format(scheduledFor) : undefined;
  return line(AlarmClock, source === "loop_wakeup" ? `Woke up for “${what}”.` : `Woke up for its task “${what}”.`, { more: due });
}

function fallback(info: ModelFallbackInfo): NoticeLine {
  const named = (model: string) => displayNameForModelValue(info.provider, model), to = named(info.toModel), from = info.fromModel ? named(info.fromModel) : null;
  const effort = (value: string) => effortLabel(info.provider, value as ChatEffort);
  const why = info.reason === "cybersecurity" ? "because of a safety check"
    : info.reason === "unavailable" ? from && `because your account can’t use ${from}`
    : info.reason === "overloaded" ? from && `because ${from} was overloaded`
    : info.reason === "refusal" ? from && `because ${from} refused`
    : info.reason === "settings" ? `because ${AGENT_PROVIDERS[info.provider].name} refused ${modelSettingsText(info.fromSettings, effort) ?? "the chosen settings"}` : null;
  const who = info.reason === "settings" ? `${to} ${modelSettingsText(info.toSettings, effort) ?? "with its default settings"}` : to;
  return line(Shuffle, why ? `${who} took over, ${why}.` : `${who} took over.`);
}
