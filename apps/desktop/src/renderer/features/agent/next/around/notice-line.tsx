import { useMemo, useState, type ReactNode } from "react";
import { AGENT_PROVIDERS, isAgentProviderId } from "@zeros/protocol/agent-providers";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { useComputerName } from "../../../remote-hosts/remote-interruption";
import { useReconnectPhase } from "../../reconnecting-notice";
import type { RendererContext } from "../../renderers/types";
import { useAgentSessions } from "../../sessions-hooks";
import type { AgentMessage } from "../../use-agent-session";
import { Card, Said, type Action } from "../look";
import { noticeLine, type NoticeDo, type NoticeLine } from "./notice-words";

/** What the notices of one turn need to know of it. Only the new agent chat sets it. */
export interface TurnNotices {
  agent: string;
  name: string;
  /** Nothing came after it. */
  last: boolean;
  /** The end of the answer says what went wrong. */
  failed: boolean;
  /** Sends the message that opened this part once more, when it was written in the middle of an answer. */
  sendAgain?: () => Promise<void>;
}

/** A notice in the chat as the new side draws it. Null: nothing is said here. Undefined: it is no notice, or this is today's chat. */
export function nextNotice(message: AgentMessage, ctx: RendererContext): ReactNode | undefined {
  const turn = ctx.notices;
  if (!turn) return undefined;
  const name = isAgentProviderId(turn.agent) ? AGENT_PROVIDERS[turn.agent].name : turn.name;
  const words = noticeLine(message, { ...turn, name, now: ctx.isStreaming && !ctx.offline && ctx.lastMessageId === message.id, reads: !!ctx.transcriptReadOnly, remote: !!parseRemoteScopedId(ctx.chatId ?? "") });
  if (!words) return words;
  const line = "remoteGap" in message ? <FarGap message={message} ctx={ctx} turn={turn} /> : words.place === "now" ? <Now id={message.id} words={words} /> : words.main?.do === "send-again" ? <NotRead message={message} words={words} ctx={ctx} turn={turn} />
    : <NoticeWords words={words} ctx={ctx} turn={turn} />;
  return <div data-find-row={message.id} data-chat-notice="" className="min-w-0">{line}</div>;
}

/** Something that goes on right now. It is gone when it's over, and nothing stays. */
function Now({ id, words }: { id: string; words: NoticeLine }) {
  // A short break isn't worth a word, and after a minute the agent plainly works again.
  const phase = useReconnectPhase(words.title.startsWith("Reconnecting") ? id : null);
  if (phase && phase !== "shown") return null;
  return <Said icon={<ZerosSpinner size={14} label="" />}>{words.title}</Said>;
}

function FarGap({ message, ctx, turn }: { message: AgentMessage; ctx: RendererContext; turn: TurnNotices }) {
  const hostId = useMemo(() => parseRemoteScopedId(ctx.chatId ?? "")?.hostId, [ctx.chatId]), computer = useComputerName(hostId ?? "", !!hostId);
  const name = isAgentProviderId(turn.agent) ? AGENT_PROVIDERS[turn.agent].name : turn.name;
  const words = noticeLine(message, { ...turn, name, now: false, reads: false, remote: true, computer });
  return words ? <NoticeWords words={words} ctx={ctx} turn={turn} /> : null;
}

/** The agent took one of the messages written in the middle of its answer. With several nobody knows which one, so none is offered. */
function NotRead({ message, words, ctx, turn }: { message: AgentMessage; words: NoticeLine; ctx: RendererContext; turn: TurnNotices }) {
  const sessions = useAgentSessions(), messages = ctx.chatId ? sessions.getSession(ctx.chatId)?.messages : undefined;
  const alone = messages?.filter((each) => each.kind === "text" && each.role === "user" && !!each.steeredTurnId && each.steeredTurnId === message.turnId).length === 1;
  return <NoticeWords words={words} ctx={ctx} turn={alone ? turn : { ...turn, sendAgain: undefined }} />;
}

/** One line or one card. */
export function NoticeWords({ words, ctx, turn }: { words: NoticeLine; ctx?: RendererContext; turn?: TurnNotices }) {
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState<string | null>(null);
  const acts: Partial<Record<NoticeDo, () => Promise<void> | void>> = ctx && !ctx.transcriptReadOnly ? {
    manual: ctx.setMode ? () => ctx.setMode!("default") : undefined,
    chrome: ctx.openBrowserSettings,
    "send-again": turn?.sendAgain,
  } : {};
  const act = words.main && acts[words.main.do];
  const press = async () => {
    setBusy(true); setFailed(null);
    try { await act!(); }
    catch (error) { setFailed(error instanceof Error && error.message ? error.message : "Could not send it. Try again."); }
    finally { setBusy(false); }
  };
  // What already went on can't be helped any more.
  const main: Action | undefined = act && turn?.last ? { label: words.main!.label, busy, onClick: () => void press() } : undefined;
  if (words.place === "card") return <Card agent={words.agent} sign={words.sign} title={words.title} more={words.more && <>{words.more}{words.second && <span className="block">{words.second}</span>}</>} />;
  return (
    <Said agent={words.agent} sign={words.sign} red={words.red} more={words.more} main={main} words={failed ?? words.words}>
      {words.title}{words.code && <> <code className="font-code text-fg1">{words.code}</code></>}{words.loud && <span className="text-fg1">{words.title && " "}{words.loud}</span>}
      {failed && <span className="text-red-text"> Not sent</span>}
    </Said>
  );
}
