import { Clock3, Cloud, CloudOff, CircleStop, FolderX, MessageSquareOff, Moon, Power, Scissors, ShieldAlert, Sparkles, Timer, Unplug, UserCheck, Wallet, type LucideIcon } from "lucide-react";
import type { AgentErrorNoticeMessage } from "@zeros/protocol/agent-messages";
import { CURSOR_MCP_SERVERS_BLOCKED } from "@zeros/protocol/cursor-mcp-policy";
import { isOlderCliVersion } from "@zeros/protocol/provider-notice-policy";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { LOCAL_INTERRUPTION_PREFIX } from "../../../../../../shared/turn-failure";
import type { CloudTurnStopCause } from "../../cloud-turn-presentation";
import { isBackgroundFailure, WORKSPACE_START_FAILED, type TurnFailure } from "../../turn-failure";

/** What a button does. Who shows the words connects it, and leaves out what it has no way for. */
export type FailureDo =
  | "again" | "continue" | "new-chat" | "compact" | "resume" | "stop-waiting"
  | "model" | "sign-in" | "settings" | "account" | "reassign" | "terms";
export interface FailureAct {
  do: FailureDo;
  label: string;
  /** Not before then. */
  after?: number;
}
/** One grey line, for whoever can't do anything about it any more. */
export interface PastWords {
  sign?: LucideIcon;
  /** The agent was the reason, so its own logo stands there. */
  agent?: string;
  title: string;
  more?: string;
}
export interface FailureWords extends PastWords {
  /** Above the box: one reason and one button, about the next message. A card in the chat: the agent's own words, or more buttons. */
  place: "box" | "card";
  /** Something broke. A sign-in, a limit or a rule is grey. */
  red?: true;
  /** The agent's own words that Zeros doesn't know. They stand there openly, because they may be what helps. */
  words?: string;
  /** The same behind Details. */
  details?: string;
  /** The company's page that says how it is doing. */
  page?: string;
  main?: FailureAct;
  also?: FailureAct;
  /** What else can be done, behind Details. */
  behind?: FailureAct[];
  /** What stays once the chat went on. */
  past: PastWords;
}
export interface FailureContext {
  /** Which agent it is, such as "codex", and how it is called. */
  agent: string;
  name: string;
  /** The model of this chat, such as "Opus 5.6". */
  model?: string;
  /** The message runs in a Cloud workspace. */
  cloud?: boolean;
  /** Somebody else's sign-in is needed: who. */
  creator?: string | null;
  /** This person may give the workspace to somebody else. */
  mayReassign?: boolean;
  /** They signed in since. */
  signedIn?: boolean;
  /** The same thing happened to the try before this one. */
  again?: boolean;
  /** The agent can go on in its own saved answer. */
  goesOn?: boolean;
  /** It had already begun to work. */
  worked?: boolean;
  /** Whether the message goes out again by itself at the reset. */
  resume?: { waiting: boolean };
  /** The chat can be made shorter here, and that wasn't just tried. */
  compacts?: boolean;
  /** They looked at the company's new terms. */
  readTerms?: boolean;
  /** What the program calls it, when no notice of this answer says so. */
  code?: string;
  now?: number;
}

const AGAIN: FailureAct = { do: "again", label: "Try again" }, FRESH: FailureAct = { do: "new-chat", label: "In a new chat" },
  GO_ON: FailureAct = { do: "continue", label: "Continue" }, SETTINGS: FailureAct = { do: "settings", label: "Open Settings" };

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
/** When something goes on: "at 11:50 PM" today, the day before the time otherwise. */
export function atTime(at: number, now = Date.now()): string {
  const when = new Date(at), time = when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (sameDay(when, new Date(now))) return `at ${time}`;
  const day = when.toLocaleDateString(undefined, at - now < 6 * 86_400_000 && at > now ? { weekday: "long" } : { month: "short", day: "numeric" });
  return `${day} at ${time}`;
}

/** The plan has several limits. The agent's own words say which one. */
export function limitName(words: string): string {
  const name = /\b(opus|sonnet|haiku|fable)\b[^.·]{0,24}\blimit\b/i.exec(words)?.[1];
  const kind = /\bsession limit\b|\b(?:5|five)[- ]?h(?:ou)?r\b/i.test(words) ? "5-hour limit" : /\bweek(?:ly)?\b/i.test(words) ? "Weekly limit"
    : /\bdaily\b|\bper day\b/i.test(words) ? "Daily limit" : /\bmonth(?:ly)?\b/i.test(words) ? "Monthly limit" : undefined;
  return name && kind !== "5-hour limit" ? `${name[0]!.toUpperCase()}${name.slice(1).toLowerCase()} limit reached` : `${kind ?? "Usage limit"} reached`;
}
/** The plan is used up, and not only too many messages in a short time. */
const isPlanLimit = (words: string) => /\b(?:usage|session|week(?:ly)?|daily|month(?:ly)?|spend(?:ing)?|plan|(?:5|five)[- ]?h(?:ou)?r)\b[^.\n]{0,40}\blimit|\bquota\b|\bcredits?\b|\bbilling\b/i.test(words);

/** Programs say these when they have no reason. That there is none is never said, they stand behind Details. */
const NO_REASON = /^(?:the provider could not complete the request|(?:codex|claude|cursor) (?:turn|request|run) failed\b[^.]*|claude code process exited\b[^.]*|agent response failure|unknown error|internal error|[a-z]+ stopped before replying[^.]*|(?:codex |claude |cursor )?(?:agent )?run failed)[.!]?$/i;
/** A program's raw message, not a sentence for people. */
const isRaw = (words: string) => /[{[]"?\w|\bat \S+:\d+|\b(?:api error|http|status)\W{0,2}\s*\d{3}\b|\bexit(?:ed)?\b.{0,12}\bcode\b|\bE[A-Z]{4,}\b/i.test(words);

const START: Record<string, string> = {
  proxy_invalid: "Proxy isn’t valid",
  temp_dir_unusable: "Can’t use its temporary folder",
  cwd_unavailable: "Folder can’t be opened",
  shell_tool_missing: "No shell found",
  session_held_by_background: "Still at work in the background",
  cli_version_too_old: "Its version is too old",
  bypass_root: "Doesn’t run as root",
  sandbox_required_unavailable: "Sandbox not available",
  config_file_invalid: "Its settings file is broken",
};
/** Settings of an organization that keep Claude from starting. */
const ORGANIZATION = new Set(["gateway_access_denied", "org_pin_api_key_conflict", "provider_not_allowed", "org_verify_failed", "org_pin_mismatch",
  "managed_settings_invalid", "remote_settings_required_unavailable", "org_config_required_unavailable", "org_config_refused", "sideload_flags_disabled"]);
const BUDGETS = /reached its spending limit/;
const ACCOUNT_PAGES: Record<string, string> = { claude: "claude.ai", codex: "chatgpt.com", cursor: "cursor.com" };
/** Where somebody confirms their account with the agent's company. */
export const accountPage = (agent: string): string | undefined => ACCOUNT_PAGES[agent] && `https://${ACCOUNT_PAGES[agent]}`;

/** What a failed answer says, where, and which buttons solve it. */
export function failureWords(failure: TurnFailure, notice: AgentErrorNoticeMessage | undefined, context: FailureContext): FailureWords {
  const { agent, name, now = Date.now() } = context;
  // Only what the card shows today is shown. What a program said besides only tells which case it is.
  const own = failure.message, said = sanitizeProviderDisplayText([notice?.rawMessage, notice?.message, own].filter(Boolean).join("\n")), code = notice?.code ?? context.code ?? "";
  const reason = failure.cloud?.source === "provider" ? failure.cloud.reason : undefined, kind = failure.kind;
  const box = (words: Omit<FailureWords, "place" | "past"> & { past?: PastWords }): FailureWords =>
    ({ place: "box", past: { title: words.title, ...(words.sign ? { sign: words.sign } : { agent }), ...(words.past ?? {}) }, ...without(words) });
  const card = (words: Omit<FailureWords, "place" | "past"> & { past?: PastWords }): FailureWords =>
    ({ agent: words.sign ? undefined : agent, ...box(words), place: "card" });
  const signIn = (past = "Not signed in") => context.signedIn
    ? box({ agent, title: `Signed in to ${name}`, main: GO_ON, past: { title: past } })
    : box({ agent, title: `Sign in to ${name}`, main: { do: "sign-in", label: "Sign in" }, past: { title: past } });

  if (failure.contextFull) return tooLong(context);
  if (failure.terms) {
    const look: FailureAct = { do: "terms", label: failure.terms === "terminal" && !context.cloud ? "Open terminal" : "Read them" };
    return card({ title: "New terms from Anthropic", more: failure.terms === "terminal" && !context.cloud ? "Accept them in the terminal" : "Accept them first",
      ...(context.readTerms ? { also: look, main: AGAIN } : { main: look }), past: { title: "New terms not accepted" } });
  }
  if (notice?.id.startsWith(LOCAL_INTERRUPTION_PREFIX))
    return box({ sign: Power, title: "Answer not finished", more: "Zeros was closed", main: context.worked || context.goesOn ? GO_ON : AGAIN });
  if (isBackgroundFailure(notice)) return card({ title: "Background work failed", also: FRESH, main: AGAIN });
  if (code === CURSOR_MCP_SERVERS_BLOCKED) {
    const servers = /(?:servers?|connections?): (.+?)(?: \(|\. |\.$|$)/.exec(notice!.message)?.[1]?.trim(), several = !!servers && /,| and /.test(servers);
    return box({ sign: ShieldAlert, title: `${servers ?? "Connection"} not allowed`, more: `By your ${name} team`,
      main: { do: "again", label: several ? "Go on without them" : "Go on without it" } });
  }

  // Whose account, and what it may do.
  if (kind === WORKSPACE_START_FAILED) return box({ red: true, title: "Workspace didn’t start", details: own, main: AGAIN, past: { sign: FolderX, title: "Workspace didn’t start" } });
  if (kind === "creator-required" || reason === "creator-required")
    return box({ sign: UserCheck, title: "Workspace has no creator", ...(context.mayReassign ? { also: AGAIN, main: { do: "reassign", label: "Choose one" } } : { more: "An admin can choose one", main: AGAIN }) });
  if (failure.cloud?.source === "provider" && failure.cloud.loginRequiredFrom === "creator")
    return box({ sign: UserCheck, title: `Waiting for ${context.creator?.trim().split(/\s+/)[0] || "the creator"}`, more: "Has to sign in", main: AGAIN, past: { title: "Creator wasn’t signed in" } });
  if (reason === "credentials-unavailable" || kind === "cloud-credentials-unavailable" && !failure.remedy)
    return box({ red: true, title: "Couldn’t start", main: AGAIN, past: { sign: Cloud, title: "Sign-in didn’t arrive" } });
  if (kind === "verification-required" || reason === "verification-required")
    return box({ agent, title: "Confirm your account", main: accountPage(agent) ? { do: "account", label: `Open ${ACCOUNT_PAGES[agent]}` } : SETTINGS, past: { sign: UserCheck, title: "Account not confirmed" } });
  if (failure.ownAccount) return signIn();
  if (failure.remedy === "codex-policy") return BUDGETS.test(failure.message)
    ? box({ sign: Wallet, title: "Budget used up", more: "An admin can raise it", ...(context.cloud || failure.cloud ? {} : { main: SETTINGS }) })
    : card({ title: "Blocked by Codex", more: /biological/.test(failure.message) ? "Biology rules" : "A hook doesn’t allow it" });
  if (failure.remedy === "api-key") return /disabled Claude subscription/i.test(said) || /turned off/.test(failure.title ?? "")
    ? card({ title: "Claude subscriptions are off", more: "Turned off by your organization", main: { do: "settings", label: "Use API key" } })
    : box({ agent, title: "Key not accepted", main: { do: "settings", label: "Change key" } });
  if (failure.remedy === "bedrock") return /model/i.test(failure.title ?? "")
    ? box({ sign: Sparkles, title: `${context.model ?? "Model"} not available`, more: "Not turned on in AWS", details: own, main: { do: "model", label: "Choose another model" } })
    : card({ title: /\bexpired?\b|ExpiredToken/i.test(said) ? "AWS sign-in expired" : "AWS sign-in not accepted", also: AGAIN, main: SETTINGS });
  if (failure.remedy === "vertex-model")
    return box({ sign: Sparkles, title: `${context.model ?? "Model"} not available`, more: "Not turned on in Google Cloud", details: own, main: { do: "model", label: "Choose another model" } });
  if (failure.remedy === "vertex") {
    const words = /project missing/i.test(failure.title ?? "") ? { title: "Google Cloud project missing", more: "Add it in Settings" }
      : /refused/i.test(failure.title ?? "") ? { title: "Google Cloud refused", more: "Check your project’s rights" } : { title: "Google Cloud sign-in expired" };
    return card({ ...words, details: own, behind: [AGAIN], main: SETTINGS });
  }
  if (ORGANIZATION.has(code)) return card({ title: "Sign-in not allowed", more: "Set by your organization", ...(code === "org_config_refused" ? {} : { details: own, behind: [AGAIN] }), main: SETTINGS });
  if (failure.remedy === "sign-in") return signIn();

  // What is used up, and what isn't there.
  if (failure.outage) {
    const down = /overload|\b529\b|capacity|too busy/i.test(said), still = context.again ? "still " : "";
    return card({ title: down ? `${name} is ${still}overloaded` : `${name} ${still}can’t be reached`, ...(down ? { more: "Try again in a few minutes" } : {}), details: own,
      ...(failure.outage.statusPage ? { page: failure.outage.statusPage.url } : {}), behind: failure.newChatAllowed ? [FRESH] : undefined, main: AGAIN,
      past: { title: down ? `${name} was overloaded` : `${name} couldn’t be reached` } });
  }
  if (failure.remedy === "model") return box({ sign: Sparkles, title: `${context.model ?? "Model"} not available`, main: { do: "model", label: "Choose another model" } });
  if (failure.remedy === "usage" || kind === "rate-limited" || reason === "rate-limited") {
    const until = failure.limitResetsAt && failure.limitResetsAt > now ? failure.limitResetsAt : undefined, later = failure.retryAt && failure.retryAt > now ? failure.retryAt : undefined;
    const title = failure.limitResetsAt || isPlanLimit(said) || !failure.retryAt && !/too many requests|rate[ _-]?limit|\b429\b/i.test(said) ? limitName(said) : "Too many requests";
    const past = { sign: Clock3, title };
    if (until && context.resume?.waiting) return box({ sign: Clock3, title: `Resumes ${atTime(until, now)}`, ...(context.cloud ? {} : { more: "Keep Zeros open" }), also: { do: "stop-waiting", label: "Cancel" }, past });
    // The reset is always said, also where the message can't wait for it here.
    const details = title === "Too many requests" && later ? undefined : own;
    if (until && context.resume) return box({ ...past, details, main: { do: "resume", label: `Resume ${atTime(until, now)}` }, past });
    if (until) return box({ ...past, more: `Until ${atTime(until, now).replace(/^at /, "")}`, details, main: AGAIN, past });
    return box({ ...past, details, main: later ? { ...AGAIN, label: `Try again ${atTime(later, now)}`, after: later } : AGAIN, past });
  }

  // What broke.
  if (kind === "session-expired" || reason === "session-expired" || code === "resume_target_not_found") return conversationLost(agent);
  const binary = context.cloud || failure.cloud ? undefined : failure.customBinary;
  const older = binary && (!binary.version || !binary.bundledVersion ? "Your own copy was used" : isOlderCliVersion(binary.version, binary.bundledVersion) ? `Your copy is older: ${binary.version}` : undefined);
  if (kind === "transport-closed" && !older) return box({ red: true, title: "Connection lost", details: own, main: AGAIN, past: { sign: Unplug, title: "Connection lost" } });
  if (kind === "timeout") return box({ sign: Timer, title: "Took too long", details: own, main: AGAIN });
  if (kind === "design-protection-failed") return box({ red: true, title: "Design files not protected", details: own, main: AGAIN, past: { sign: FolderX, title: "Design files not protected" } });
  if (/^Antigravity acted without asking\b/m.test(said))
    return card({ title: "Stopped by Zeros", more: "Antigravity didn’t ask first", also: FRESH, main: AGAIN });
  const twins = /^Antigravity found two MCP tools named "([^"]+)"/m.exec(said)?.[1];
  if (twins) return card({ title: `Two tools named “${twins}”`, more: "Turn one off", main: SETTINGS, behind: [AGAIN], details: own });
  if (START[code] || kind === "spawn-failed")
    return card({ title: `${name} couldn’t start`, more: START[code], details: own, ...(binary ? { also: SETTINGS } : {}), main: AGAIN });
  const fresh = failure.newChatAllowed ? { also: FRESH } : {};
  if (kind === "subprocess-exited" || older)
    return card({ title: `${name} stopped`, more: older, details: own, ...(older ? { also: SETTINGS } : fresh), main: AGAIN });
  const title = `${name} couldn’t finish`, unreadable = /agent response failure/i.test(said);
  if (context.goesOn) return card({ title, details: NO_REASON.test(own) ? undefined : own, ...fresh, main: GO_ON });
  if (NO_REASON.test(own) || isRaw(own)) return card({ title, details: own, ...(isRaw(own) ? fresh : {}), main: AGAIN, past: unreadable ? { title: "Answer couldn’t be read" } : undefined });
  return card({ title, words: own, ...fresh, main: AGAIN });
}

const without = <T extends { past?: PastWords }>({ past: _past, ...words }: T): Omit<T, "past"> => words;

/** The conversation no longer fits the model. */
export const tooLong = ({ compacts }: Pick<FailureContext, "compacts">): FailureWords => ({
  place: "box", sign: Scissors, title: "Chat too long", past: { sign: Scissors, title: "Chat too long" },
  ...(compacts ? { also: FRESH, main: { do: "compact", label: "Compact and go on" } } : { main: FRESH }),
});
/** The agent doesn't know this conversation any more. Nothing in the chat is gone. */
export const conversationLost = (agent: string): FailureWords => ({
  place: "card", agent, title: "Conversation lost", more: "Everything here is kept", main: FRESH, past: { sign: MessageSquareOff, title: "Conversation lost" },
});

/** An answer that ended by itself, or because somebody stopped it. Its `main` stands only while it is the last one. */
export function stopWords(stop: string | null | undefined, cause: CloudTurnStopCause | undefined, words = ""): FailureWords | PastWords | null {
  const box = (sign: LucideIcon, title: string, more?: string): FailureWords => ({ place: "box", sign, title, more, main: GO_ON, past: { sign, title } });
  switch (stop) {
    case "cancelled": return cause === "worker_silent" ? { sign: CloudOff, title: "Workspace didn’t answer" } : cause === "idle_stop" ? { sign: Moon, title: "Workspace went to sleep" } : { sign: CircleStop, title: "Stopped" };
    case "max_tokens": return box(Scissors, "Answer cut off");
    // It may use the same amount once more, and that costs.
    case "budget_exhausted": return box(Wallet, "Budget used up", "Continuing costs more");
    case "blocking_limit": return { sign: Clock3, title: limitName(words) };
    default: return null;
  }
}
/** A grey line has neither a place nor a button. */
export const hasPlace = (words: FailureWords | PastWords): words is FailureWords => "place" in words;
