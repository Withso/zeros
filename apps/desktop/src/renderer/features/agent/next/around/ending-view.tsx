import { useEffect, useRef, useState, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { AgentNoticeText } from "../../agent-notice";
import { Act, Card, InFrame, Logo, Notice, Said, Site, useFrame, type Action, type NoticeProps } from "../look";
import { hasPlace, isRaw, type FailureAct, type FailureDo, type FailureWords, type PastWords } from "./failure-words";

/** What a person can do here. What is missing gets no button. */
export type EndingWays = Partial<Record<FailureDo, () => Promise<void> | void>>;

/** False until then. One timer, so it is drawn again once. */
export function usePassed(at: number | undefined): boolean {
  const [passed, setPassed] = useState(() => at === undefined || at <= Date.now());
  useEffect(() => {
    const left = at === undefined ? 0 : at - Date.now();
    setPassed(left <= 0);
    if (left <= 0) return;
    // A timer can't be longer than 2^31-1 ms.
    const timer = setTimeout(() => setPassed(at! <= Date.now()), Math.min(left + 50, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [at]);
  return passed;
}

/** One press at a time. A way that failed says why, in place of what stood there. */
function useWays(ways: EndingWays) {
  const running = useRef(false);
  const [busy, setBusy] = useState<FailureDo | null>(null), [failed, setFailed] = useState<{ way: FailureDo; why: string } | null>(null);
  const press = async (way: FailureDo) => {
    if (running.current) return;
    running.current = true;
    setFailed(null);
    // Most of them are over at once, and then nothing turns.
    const turning = setTimeout(() => setBusy(way), 150);
    try { await ways[way]?.(); }
    catch (error) { setFailed({ way, why: error instanceof Error && error.message ? error.message : "Could not do it. Try again." }); }
    finally { clearTimeout(turning); running.current = false; setBusy(null); }
  };
  return { press, busy, failed };
}

const logos = new Map<string, (props: { size?: number | string }) => ReactNode>();
/** The agent's logo as the sign of a small button. The same function each time, so the button isn't drawn again. */
function logoSign(agent: string) {
  let sign = logos.get(agent);
  if (!sign) logos.set(agent, sign = ({ size }) => <Logo agent={agent} size={Number(size) || 14} />);
  return sign;
}

const Words = ({ words, page, children }: { words?: string; page?: string; children?: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-1">
    {words && <div className="max-h-60 min-w-0 overflow-y-auto"><AgentNoticeText message={words} /></div>}
    {page && <a href={page} target="_blank" rel="noopener noreferrer" className="text-fg1 min-w-0 no-underline hover:underline"><Site at={page} /></a>}
    {children}
  </div>
);

/** How an answer ended. `last`: nothing came after it, and this person can write here. */
export function EndingView({ id, words, ways, last }: { /** The answer it belongs to. */ id: string; words: FailureWords | PastWords; ways: EndingWays; last: boolean }) {
  const { hasBox } = useFrame();
  const place = last && hasPlace(words) ? words : null;
  if (!place || place.place === "box" && !hasBox) return <PastLine words={words} ways={ways} />;
  return <Placed key={place.title} id={id} words={place} ways={ways} />;
}

function PastLine({ words, ways }: { words: FailureWords | PastWords; ways: EndingWays }) {
  const placed = hasPlace(words) ? words : null, past = placed?.past ?? words, own = placed?.words ?? placed?.details;
  const { press, busy } = useWays(ways);
  return (
    <Said agent={past.agent} sign={past.sign} more={past.more} words={own && <Words words={own} page={placed?.page} />}
      main={ways.again && { label: "Try again", busy: busy === "again", onClick: () => void press("again") }}>{past.title}</Said>
  );
}

function Placed({ id, words, ways }: { id: string; words: FailureWords; ways: EndingWays }) {
  const { press, busy, failed } = useWays(ways);
  const due = usePassed(words.main?.after);
  const action = (act: FailureAct | undefined): Action | undefined => act && ways[act.do] && {
    label: act.after && due ? "Try again" : act.label, disabled: !!busy && busy !== act.do || !!act.after && !due, busy: busy === act.do, onClick: () => void press(act.do),
  };
  const main = action(words.main), also = action(words.also), behind = (words.behind ?? []).flatMap((act) => action(act) ?? []);
  const details = failed ? <Words words={failed.why} /> : (words.details || words.page) ? (
    <Words words={words.details} page={words.page}>
      {behind.length > 0 && <div className="-ml-1.5 flex flex-wrap gap-1">{behind.map(({ label, busy: turning, ...act }) => <Act key={label} tone="grey" disabled={act.disabled} loading={turning} onClick={act.onClick}>{label}</Act>)}</div>}
    </Words>
  ) : undefined;
  const look: NoticeProps = { agent: words.agent, sign: words.sign, red: words.red, title: words.title, more: words.more, details, code: !failed && !!words.details && isRaw(words.details), also, main };
  const shown: NoticeProps = failed ? { ...look, agent: undefined, sign: TriangleAlert, red: true, title: FAILED[failed.way] ?? "Didn’t work", more: undefined, code: false } : look;
  if (words.place === "card") return <Card {...shown} words={failed ? undefined : words.words && <Words words={words.words} />} />;
  return (
    <InFrame key={id} id={`ending:${id}`} rank={words.main?.do === undefined ? "information" : "wrong"}
      button={{ say: shown.title, sign: shown.agent ? logoSign(shown.agent) : shown.sign ?? TriangleAlert }}>
      {() => <Notice {...shown} />}
    </InFrame>
  );
}
/** What it says when a way didn't work. The reason stands behind Details. */
const FAILED: Partial<Record<FailureDo, string>> = {
  again: "Not sent", continue: "Not sent", "new-chat": "No new chat", compact: "Chat not compacted", resume: "Can’t wait for it", terms: "Page didn’t open", account: "Page didn’t open",
};
