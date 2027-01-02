import { useEffect, useRef, useState } from "react";
import { EyeOff, MessageCircleQuestionMark, Text, TriangleAlert } from "lucide-react";
import { isCloudWorkspace } from "../../../../platform/bridge/cloud-workspace-key";
import type { ChatTurnsProps } from "../../chat-turns";
import { useStatusNoteOf } from "../../chat-status-note";
import { InFrame, Notice, Said, useFrame } from "../look";
import { TurnEnding } from "./turn-ending";

const SECOND = 1_000;
/** Whole seconds until then, and none any more once it is there. */
function useSecondsUntil(at: number | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (at === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const time = Date.now(), left = at - time;
      setNow(time);
      if (left > 0) timer = setTimeout(tick, left % SECOND || SECOND);
    };
    tick();
    return () => clearTimeout(timer);
  }, [at]);
  return Math.max(0, Math.ceil(((at ?? 0) - now) / SECOND));
}

/** The saved chat didn't come. Nothing of it is gone. */
export function ChatNotLoaded({ error, retryAt, retry }: { error: string | null | undefined; /** It tries again by itself then. */ retryAt?: number; retry: () => Promise<void> }) {
  const seconds = useSecondsUntil(retryAt), unreadable = !!error && /saved history is unreadable/.test(error);
  const main = { label: "Try again", onClick: () => { void retry().catch(() => {}); } };
  if (unreadable) return <Said red more="Nothing was deleted" main={main}>Chat can’t be read</Said>;
  // A screen reader isn't told every second.
  return <Said red more={seconds > 0 ? <span aria-hidden="true">Again in {seconds}s</span> : undefined} main={seconds > 0 ? undefined : main}>Chat not loaded</Said>;
}

/** A line that only a newer Zeros can draw. */
export const LineNotShown = () => <Said sign={EyeOff} more="Needs a newer Zeros">Line not shown</Said>;

/** The last lines of a chat: what the agent says it does, that it couldn't be made ready, and a Stop that didn't work. */
export function ChatEnd({ chatId, chat, session, interactive, transcriptReadOnly, readOnly, surfaceActive, preparation }: Pick<ChatTurnsProps, "chatId" | "chat" | "session" | "interactive" | "transcriptReadOnly" | "readOnly" | "surfaceActive" | "preparation">) {
  const folder = session.cwd ?? chat?.folder ?? null, stop = session.cloudStop?.state;
  return (<>
    {!readOnly && isCloudWorkspace(session.cwd) && (stop === "unconfirmed" || stop === "failed") && <StillRunning stop={interactive ? session.cancel : undefined} />}
    {preparation && chatId && (
      <TurnEnding turnId={`prepare:${chatId}`} chatId={chatId} folder={folder} events={NONE} turn={null} last live={false} failure={preparation.failure} signIn={null}
        agentId={session.agentId ?? chat?.agentId} active={surfaceActive} reads={!interactive || transcriptReadOnly}
        onRetry={preparation.onRetry && (async () => { await preparation.onRetry!(); })} onStartNewSession={preparation.onStartNewSession} onChooseModel={preparation.onChooseModel} />
    )}
    {chatId && <StatusLine chatId={chatId} />}
  </>);
}
const NONE: [] = [];

/** Stop didn't work, or nobody knows whether it did. Until that is known, it counts as running. */
function StillRunning({ stop }: { stop?: () => Promise<void> | void }) {
  const { hasBox } = useFrame(), [busy, setBusy] = useState(false), running = useRef(false);
  const again = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try { await stop!(); }
    catch { /* The same notice stays, because it still runs. */ }
    finally { running.current = false; setBusy(false); }
  };
  if (!hasBox || !stop) return <Said red>Still running</Said>;
  return (
    <InFrame id="still-running" rank="wrong" button={{ say: "Still running", sign: TriangleAlert }}>
      {() => <Notice red title="Still running" main={{ label: "Stop again", busy, onClick: () => void again() }} />}
    </InFrame>
  );
}

/** The agent's own words for what it does, never a line of its history. */
function StatusLine({ chatId }: { chatId: string }) {
  const note = useStatusNoteOf([chatId]);
  if (!note) return null;
  return <div data-chat-status-line={note.waiting ? "waiting" : "working"}><Said sign={note.waiting ? MessageCircleQuestionMark : Text}>{note.waiting && <span className="sr-only">Waits for you: </span>}{note.text}</Said></div>;
}
