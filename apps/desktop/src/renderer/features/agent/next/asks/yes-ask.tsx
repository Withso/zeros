import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { cn } from "@/renderer/shared/ui";
import { Kbd } from "@/renderer/shared/ui/primitives/kbd";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";
import { useSendKey } from "../../../settings/send-key";
import { useCardArming } from "../../card-arming";
import { McpChatLogo } from "../../mcp-chat-logo";
import { isInFocusedPane } from "../../pane-focus";
import { Asks, Choice, Choices, Grey, InFrame, Logo, Thing } from "../look";
import { answerFor, answerHint, type Answer, type Answers, type Hint } from "./answers";
import { useBoxAsk, type AskDesk, type Written } from "./ask-desk";
import type { AskView } from "./ask-view";
import { Line, useTimeLeft, What, type RunsOut } from "./parts";

// Everything that asks for a yes or a no: a permission, a command for another
// place, work that is handed on, a pull request.

export interface YesAskProps {
  /** The same as long as it's the same request (askId). */
  id: string;
  view: AskView;
  answers: Answers;
  /** Whom the words in the box reach. */
  agent: string;
  /** The chat is on screen. */
  live?: boolean;
  /** "1 of 2", when more of the same kind waits. */
  count?: string;
  runsOut?: RunsOut;
  /** An agent of the agent wants it. */
  from?: { agent: string; name: string };
  /** Why the last answer didn't count. */
  red?: string;
  /** It can't be answered here now, and what the box says about it. */
  closed?: string;
  /** What was chosen, while it is on its way. */
  sending?: string;
  /** `text`: what is written in the box, only ever with a No. `taken`: call once it counts, so the text leaves the box. */
  onAnswer: (answer: Answer, text: string, taken: () => void) => void;
}

const LETTER = { key: "a", target: null, metaKey: false, ctrlKey: false };
const SPOKEN: Record<Hint, string> = { "↵": "Enter", "⌘↵": "Meta+Enter", "⇧⌘↵": "Meta+Shift+Enter", "⌫": "Backspace" };
const NEVER: RunsOut = { at: undefined, verb: "Stops" };

/** The answers by key. They count where nothing else has the keyboard: on the card, on the page, and in the empty box. */
function useAnswerKeys({ root, live, answers, sends, arming, desk, id, answer }: {
  root: React.RefObject<HTMLElement>; live: boolean; answers: Answers; sends: "enter" | "mod-enter"; arming: Arming; desk: AskDesk | null; id: string; answer: (answer: Answer) => void;
}) {
  const latest = useRef({ answers, sends, answer, id });
  latest.current = { answers, sends, answer, id };
  useEffect(() => {
    if (!live) return;
    const onKey = (event: KeyboardEvent) => {
      const card = root.current, target = event.target instanceof Element ? event.target : null, { answers, sends, answer, id } = latest.current;
      if (!card || event.defaultPrevented) return;
      const button = !!target && card.contains(target) && !!target.closest("button"), presses = event.key === "Enter" || event.key === " ";
      if (!isInFocusedPane(card)) {
        // A pane behind keeps its focused button for a moment.
        if (button && presses) event.preventDefault();
        return;
      }
      const inBox = !!target && !!desk?.box()?.contains(target);
      // Around the card stands nothing that wants a key: the page, or the frame that was just opened.
      if (target && !inBox && !card.contains(target) && !target.contains(card)) return;
      const mine = desk?.view().asked?.id === id, written: Written = mine ? desk!.view().written : null;
      if (inBox && (written || !mine) || event.isComposing || event.keyCode === 229) return;
      const press = { key: event.key, meta: event.metaKey || event.ctrlKey, shift: event.shiftKey, alt: event.altKey }, takes = !arming.tooEarly(event) && !event.repeat;
      if (button) {
        // The button that has the focus is what is meant, also when Enter means another answer.
        if (!presses) return;
        if (!takes || press.meta || press.shift || press.alt) event.preventDefault();
        return;
      }
      const sendsText = event.key === "Enter" && !press.shift && !press.alt && press.meta === (sends === "mod-enter");
      const chosen = written === "text" ? sendsText ? "text" : null : written ? null : answerFor(answers, press, sends);
      if (!chosen) return;
      event.preventDefault();
      event.stopPropagation();
      if (!takes) return;
      if (chosen === "text") desk!.submit(); else answer(chosen);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [root, live, arming, desk]);
}

/** One line in a narrow chat. What is cut, pointing at it shows. */
function Said({ children, text }: { children: ReactNode; text: string }) {
  const ref = useRef<HTMLSpanElement>(null), [cut, setCut] = useState(false);
  const words = <span ref={ref} className="block truncate" onPointerEnter={() => { const box = ref.current; if (box) setCut(box.scrollWidth > box.clientWidth); }}>{children}</span>;
  return <Tooltip label={text} open={cut ? undefined : false}>{words}</Tooltip>;
}

type Arming = ReturnType<typeof useCardArming>;
/** Whatever can be read on it. A card that keeps its id and asks for something else, or asks again, is a new one too. */
function useAskArming({ id, view, answers, red, open = true }: Pick<CardProps, "id" | "view" | "answers" | "red" | "open">) {
  return useCardArming(open ? id : undefined, open && [view, answers, red]);
}

type CardProps = Omit<YesAskProps, "agent" | "runsOut" | "onAnswer"> & {
  open?: boolean; fold?: () => void; clock?: ReactNode; answer: (answer: Answer) => void;
};
/** Where there is no box. */
export const YesCard = (card: CardProps) => <Drawn {...card} arming={useAskArming(card)} />;

function Drawn({ view, answers, live = true, open = true, fold, written = null, desk = null, id, count, clock, from, red, closed, sending, answer, arming }: CardProps & { arming: Arming; written?: Written; desk?: AskDesk | null }) {
  const root = useRef<HTMLDivElement>(null), [details, setDetails] = useState(false), sends = useSendKey() === "enter" ? "enter" : "mod-enter";
  const off = !!closed || sending !== undefined, wrote = useRef(written);
  // The box was emptied letter by letter, and the hand is still on that key.
  useLayoutEffect(() => { if (wrote.current && !written) arming.tooEarly(LETTER); wrote.current = written; }, [arming, written]);
  const give = (row: Answer) => { if (!off) answer(row); };
  useAnswerKeys({ root, live: live && open && !off, answers, sends, arming, desk, id, answer: give });
  const { title, sign, thing, line, details: more } = view;
  return (
    <div ref={root} className="min-w-0"><Asks role="group" aria-label={title} data-ask={id} title={title} icon={sign && <McpChatLogo name={sign.name} url={sign.url} />} count={count} tools={clock} onFold={fold}>
      {thing && <Thing><What thing={thing} /></Thing>}
      {(line || from || more.length > 0) && <Line details={more.length > 0 ? { open: details, onToggle: () => setDetails(now => !now) } : undefined}>{from ? <span className="flex min-w-0 items-center gap-2"><Logo agent={from.agent} />{from.name}</span> : line}</Line>}
      {more.length > 0 && details && <Thing><What thing={{ kind: "values", values: more }} /></Thing>}
      {red && <Grey red>{red}</Grey>}
      <Choices>
        {answers.rows.map(row => {
          const hint = off ? null : answerHint(answers, row, { written: written === "text", sends }), none = written === "files", withText = row.no && written === "text";
          return (
            <Choice key={row.id} on={off && row.id === sending} enter={!off && (hint === "↵" && !none || withText)} aria-keyshortcuts={hint && !none ? SPOKEN[hint] : undefined} disabled={off} className={cn(off && row.id !== sending ? "opacity-50" : "disabled:opacity-100")}
              say={<Said text={row.name}>{row.name}{withText && <span className="text-fg2"> with your text</span>}</Said>} end={hint && !none ? <Kbd>{hint}</Kbd> : undefined}
              onClick={arming.click(() => give(row))} />
          );
        })}
      </Choices>
    </Asks></div>
  );
}

/** In the frame around the box. */
export function YesAsk({ agent, runsOut = NEVER, onAnswer, ...card }: YesAskProps) {
  const { id, answers, closed, sending } = card, time = useTimeLeft(runsOut), no = answers.rows.find(row => row.no);
  return (
    <InFrame id={id} rank="permission" button={{ say: "Needs approval", needsYou: true, ...time.button }}>
      {({ open, fold }) => <Framed {...card} open={open} fold={fold} clock={time.card} placeholder={closed ?? `Tell ${agent} what to do instead`} no={no} sendable={!closed && sending === undefined} onAnswer={onAnswer} />}
    </InFrame>
  );
}

function Framed({ placeholder, no, sendable, onAnswer, ...card }: Omit<CardProps, "answer"> & { placeholder: string; no: Answer | undefined; sendable: boolean; onAnswer: YesAskProps["onAnswer"] }) {
  const { id, open = true } = card, arming = useAskArming(card);
  const { written, desk } = useBoxAsk(id, open ? { placeholder, asked: "text", closed: !sendable || !no, send: { label: no ? `${no.name} with your text` : "Send", ready: sendable && !!no } } : null,
    (text, taken, press) => arming.click(() => { if (text && no && sendable) onAnswer(no, text, taken); })(press as ReactMouseEvent));
  return <Drawn {...card} arming={arming} written={written} desk={desk} answer={row => onAnswer(row, "", () => {})} />;
}
