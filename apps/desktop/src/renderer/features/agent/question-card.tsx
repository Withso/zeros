// ──────────────────────────────────────────────────────────
// QuestionCard — the ONE user-input card (composer slot)
// ──────────────────────────────────────────────────────────
//
// The agent asked a blocking question (Claude AskUserQuestion / Codex
// requestUserInput). Unlike the transcript tool card (read-only record), THIS
// is the interactive surface: it takes the composer's slot (like PermissionCard)
// so the user can't miss it, and answering resolves the parked engine turn —
// no queued next-turn prompt.
//
// ONE card covers every shape:
//   • single-select  → highlighted row (one at a time)
//   • multi-select   → checkbox rows (many)
//   • free-text      → the "0  Type something…" last row
//   • N questions    → a `‹ ● ● ● ›` carousel (answer each, then submit once)
//
// Emits a canonical QuestionResponse; the engine adapter reshapes it per provider.
// ──────────────────────────────────────────────────────────

import { createCardArming } from "./card-arming";
import { DOCK_CARD_CLS } from "./composer-shell";
import { QuestionMarkdown } from "./question-markdown";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Globe2,
  X,
} from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import { Button } from "@/renderer/shared/ui/primitives/button";
import {
  ButtonShortcut,
  Checkbox,
  IconButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  Tooltip,
} from "@/renderer/shared/ui/primitives";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { MAX_QUESTION_FREE_TEXT_CODE_UNITS } from "@zeros/protocol/schemas";
import { MCP_OPTIONAL_OMIT_ID } from "@zeros/protocol/mcp-elicitation";
import { McpChatLogo } from "./mcp-chat-logo";
import { ArgumentLines, namedArgumentLines } from "./permission-card";
import { hasShortcutPriorityClaim } from "./shortcut-priority";
import { createImeEnterGuard } from "../../shared/lib/use-ime-enter-guard";
import { escapeBelongsElsewhere, isInFocusedPane } from "./pane-focus";
import { enterSends, getSendKey, useSendKeyNames } from "../settings/send-key";
import { cachedBrowserFavicon } from "../browser/browser-session-activity-store";
import type {
  QuestionAnswer,
  QuestionRequest,
  QuestionResponse,
  QuestionSpec,
} from "../../platform/bridge/agent-events";

interface QuestionCardProps {
  request: QuestionRequest;
  onRespond: (response: QuestionResponse) => void;
  /** Stops the agent, as the chat's Stop button does. Left out where the chat can't stop it. */
  onStop?: () => void;
  /** The agent is stopped when the time runs out, instead of going on by itself. */
  expiryStops?: boolean;
  /** Why no answer can be given now. Only the structured card shows it. */
  disabledReason?: string;
}

/** Per-question working answer. */
interface QState {
  selected: string[]; // option ids
  otherActive: boolean; // the free-text row is chosen
  freeText: string;
}

function takesNote(question: QuestionSpec): boolean {
  return question.allowOther && !question.secret && !question.mcpField && question.options.length > 0 &&
    !question.options.some(option => option.exclusive || option.externalAction);
}

function isMulti(q: QuestionSpec): boolean {
  return q.multiSelect ?? q.options.length > 0;
}

/** How close to the engine's auto-skip (request.expiresAt) the countdown
 *  becomes visible. The full wait is 30 min (PERMISSION_RESPONSE_TIMEOUT_MS)
 *  — a clock ticking the whole time would read as pressure; the final
 *  5 minutes is the "answer now or the agent proceeds without you" window. */
const SKIP_COUNTDOWN_WINDOW_MS = 5 * 60_000;
const STOPS_AT_EXPIRY = "Stops the agent when it runs out";

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Remaining ms until `expiresAt`, ticking once per second — but only inside
 *  the countdown window. Until then a single timeout sleeps (no 25 minutes of
 *  1s re-renders); null = no deadline / not yet in the window. */
function useSkipCountdown(expiresAt: number | undefined): number | null {
  const [remaining, setRemaining] = useState<number | null>(() => {
    if (typeof expiresAt !== "number") return null;
    const left = expiresAt - Date.now();
    return left <= SKIP_COUNTDOWN_WINDOW_MS ? left : null;
  });
  useEffect(() => {
    if (typeof expiresAt !== "number") return;
    let interval: ReturnType<typeof setInterval> | null = null;
    let starter: ReturnType<typeof setTimeout> | null = null;
    const start = () => {
      setRemaining(expiresAt - Date.now());
      interval = setInterval(() => setRemaining(expiresAt - Date.now()), 1000);
    };
    const untilWindow = expiresAt - SKIP_COUNTDOWN_WINDOW_MS - Date.now();
    if (untilWindow <= 0) start();
    else starter = setTimeout(start, untilWindow);
    return () => {
      if (starter) clearTimeout(starter);
      if (interval) clearInterval(interval);
    };
  }, [expiresAt]);
  return remaining;
}

/** Mouse clicks on card buttons must not leave focus behind: a later keyboard
 *  shortcut (←/→ paging) flips the browser into keyboard modality and reveals
 *  a :focus-visible ring on whatever button held focus — after paging that
 *  ring lands on the new question's option row and reads as an automatic
 *  selection. Suppressing focus on mousedown keeps clicks ring-free while
 *  Tab navigation still works. */
function suppressFocusOnClick(e: ReactMouseEvent) {
  e.preventDefault();
}

function blankState(q: QuestionSpec): QState {
  const defaultFreeText = q.defaultFreeText ?? "";
  return {
    selected: [...(q.defaultOptionIds ?? [])],
    otherActive: q.options.length === 0 || q.defaultFreeText !== undefined,
    freeText: defaultFreeText,
  };
}

export function isQuestionFreeTextAnswered(
  question: QuestionSpec,
  value: string,
): boolean {
  if (question.allowEmptyFreeText === true) return true;
  return question.preserveFreeText === true
    ? value.length > 0
    : value.trim().length > 0;
}

export function questionFreeTextValue(
  question: QuestionSpec,
  active: boolean,
  value: string,
): string | undefined {
  if (!active || !isQuestionFreeTextAnswered(question, value)) {
    return undefined;
  }
  return question.preserveFreeText === true ? value : value.trim();
}

function isAnswered(q: QuestionSpec, s: QState): boolean {
  if (s.selected.length > 0) return true;
  if (s.otherActive && isQuestionFreeTextAnswered(q, s.freeText)) {
    return true;
  }
  return false;
}

function nextUnanswered(answered: boolean[], index: number): number {
  const next = answered.indexOf(false, index + 1);
  return next === -1 ? answered.indexOf(false) : next;
}

export function QuestionCard({ request, onRespond, onStop, expiryStops: stops, disabledReason }: QuestionCardProps) {
  const approval = oneClickApproval(request);
  // No turn waits for an optional question, so its end stops nothing.
  const expiryStops = stops && request.blocking;
  return approval ? (
    <OneClickApprovalCard
      request={request}
      question={approval}
      onRespond={onRespond}
      expiryStops={expiryStops}
    />
  ) : isMcpForm(request) ? (
    <McpFormCard request={request} onRespond={onRespond} expiryStops={expiryStops} />
  ) : (
    <StructuredQuestionCard request={request} onRespond={onRespond} expiryStops={expiryStops} disabledReason={disabledReason}
      // A tool's own request (sign-in, a link) keeps its Cancel, and an optional question isn't waited for.
      onStop={request.blocking && !request.allowDecline ? onStop : undefined} />
  );
}

/** An MCP server's form whose every field the card can show as a labelled
 * field. Any other question, MCP's URL and unsupported requests included,
 * keeps the question card. */
function isMcpForm(request: QuestionRequest): boolean {
  // Only buildMcpElicitationQuestion sets mcpForm. The tool-call id is not a
  // test: Local Codex readdresses it to the durable row's id.
  return Boolean(request.mcpForm) &&
    request.questions.length > 0 && request.questions.every((question) => question.mcpField);
}

/** A field's choices as the card offers them. An optional single choice keeps
 * Skip, so a default it picked can be undone; elsewhere an empty optional
 * field is skipped. */
export function mcpFieldChoices(question: QuestionSpec): QuestionSpec["options"] {
  return isMulti(question) ? question.options.filter((option) => option.id !== MCP_OPTIONAL_OMIT_ID) : question.options;
}

interface McpFieldValue {
  selected: string[];
  text: string;
}

/** A field's answer as the elicitation mapping reads it: the chosen options,
 * else the typed text, else Skip for an optional field. Null while a required
 * field is empty. */
export function mcpFieldAnswer(question: QuestionSpec, value: McpFieldValue): QuestionAnswer | null {
  const optional = question.options.some((option) => option.id === MCP_OPTIONAL_OMIT_ID);
  if (value.selected.length > 0) return { questionId: question.id, selectedOptionIds: value.selected };
  if (question.allowOther && (value.text.length > 0 || !optional) && isQuestionFreeTextAnswered(question, value.text)) {
    return { questionId: question.id, selectedOptionIds: [], freeText: questionFreeTextValue(question, true, value.text) };
  }
  return optional ? { questionId: question.id, selectedOptionIds: [MCP_OPTIONAL_OMIT_ID] } : null;
}

/** Cust-MCP-Chat #4 (D47): the server's logo, its message, "Asked during this
 * turn · <server>", one labelled field per form field, then Decline / Send.
 * Escape cancels the request, as the question card's dismiss does. */
function McpFormCard({ request, onRespond, expiryStops }: QuestionCardProps) {
  const questions = request.questions;
  const server = request.mcpForm?.server ?? questions[0]?.header;
  // The server's site, from its configured address (Cust-MCP-Chat #4).
  const host = request.mcpForm?.host;
  const title = request.mcpForm?.message ?? `${server ?? "An MCP server"} needs some information`;
  const [values, setValues] = useState<Record<string, McpFieldValue>>(() =>
    Object.fromEntries(questions.map((question) => [question.id, {
      selected: (question.defaultOptionIds ?? []).filter((id) => id !== MCP_OPTIONAL_OMIT_ID),
      text: question.defaultFreeText ?? "",
    }])),
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const respondedRef = useRef(false);
  const [arming] = useState(createCardArming);
  const imeRef = useRef<ReturnType<typeof createImeEnterGuard> | null>(null);
  const ime = imeRef.current ??= createImeEnterGuard();
  const answers = questions.map((question) => mcpFieldAnswer(question, values[question.id] ?? { selected: [], text: "" }));
  const ready = answers.every((answer) => answer !== null);
  const skipRemainingMs = useSkipCountdown(request.expiresAt);
  const showCountdown = skipRemainingMs !== null && skipRemainingMs > 0;

  const settle = useCallback((response: QuestionResponse) => {
    if (respondedRef.current) return;
    respondedRef.current = true;
    onRespond(response);
  }, [onRespond]);
  const send = useCallback(() => {
    if (!ready) return;
    settle({ outcome: { outcome: "answered", answers: answers as QuestionAnswer[] } });
  }, [answers, ready, settle]);
  const decline = useCallback(() => settle({ outcome: { outcome: "declined" } }), [settle]);
  const dismiss = useCallback(() => settle({ outcome: { outcome: "dismissed" } }), [settle]);
  const set = (id: string, next: Partial<McpFieldValue>) =>
    setValues((current) => ({ ...current, [id]: { ...(current[id] ?? { selected: [], text: "" }), ...next } }));
  const toggle = (question: QuestionSpec, optionId: string) => {
    const current = values[question.id]?.selected ?? [];
    const exclusive = new Set(question.options.filter((option) => option.exclusive).map((option) => option.id));
    set(question.id, {
      selected: current.includes(optionId)
        ? current.filter((id) => id !== optionId)
        : exclusive.has(optionId) ? [optionId] : [...current.filter((id) => !exclusive.has(id)), optionId],
    });
  };

  useEffect(() => arming.arm(), [arming]);
  // The send key in a field sends (Shift+Enter is a new line, and the Enter that
  // confirms an IME composition is the IME's); Escape cancels. Keys aimed
  // outside the card (the composer, another pane, an open menu) are theirs.
  const actionsRef = useRef({ send, dismiss });
  actionsRef.current = { send, dismiss };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (respondedRef.current || hasShortcutPriorityClaim() || !isInFocusedPane(rootRef.current)) return;
      const active = document.activeElement;
      const inCard = !!active && !!rootRef.current?.contains(active);
      if (!inCard && active instanceof HTMLElement && active !== document.body && active !== document.documentElement) return;
      if (arming.tooEarly(event) || event.repeat) return;
      // The guard sees composing keys too, so it knows the Enter a browser
      // replays after the composition ends.
      if (inCard ? ime.shouldIgnoreKeyDown(event) : event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        actionsRef.current.dismiss();
      } else if (event.key === "Enter" && !event.shiftKey && enterSends(event) && active instanceof HTMLTextAreaElement && inCard) {
        event.preventDefault();
        actionsRef.current.send();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [arming, ime]);

  return (
    <div ref={rootRef} className="flex w-full min-w-0 flex-col gap-1.5">
      <div data-question-card="" data-question-mcp-form="" className={cn(DOCK_CARD_CLS, "flex max-h-[min(36rem,50vh)] w-full min-w-0 flex-col")}>
        <div data-question-header="" className="flex shrink-0 items-start gap-2.5 px-3.5 pt-3">
          {server ? (
            <span className="mt-px flex shrink-0">
              <McpChatLogo name={server} url={host ? `https://${host}/` : undefined} />
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="text-fg1 text-xs leading-4.5 font-medium select-text">{title}</div>
            {server ? (
              <div data-question-mcp-source="" className="text-fg3 truncate text-xs leading-4.5">
                Asked during this turn · {host ?? server}
              </div>
            ) : null}
          </div>
          {showCountdown ? (
            <Tooltip label={expiryStops ? STOPS_AT_EXPIRY : "Cancels when it runs out"}>
              <span
                className={cn(
                  "text-xxs flex shrink-0 items-center gap-1 pt-0.5 font-mono tracking-wide uppercase tabular-nums",
                  skipRemainingMs <= 60_000 ? "text-yellow-text" : "text-fg2",
                )}
                role="timer"
                aria-live="off"
              >
                <Clock className="size-2.5" aria-hidden="true" />
                {expiryStops ? "Stops" : "Skips"} in {formatCountdown(skipRemainingMs)}
              </span>
            </Tooltip>
          ) : null}
        </div>
        <div data-question-mcp-fields="" className="flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain px-3.5 pt-2.5">
          {questions.map((question) => {
            const label = question.mcpField!.label;
            const value = values[question.id] ?? { selected: [], text: "" };
            const choices = mcpFieldChoices(question);
            const fieldId = `mcp-field-${request.questionId}-${question.id}`;
            return (
              <div key={question.id} data-question-mcp-field={question.id} className="flex min-w-0 items-start gap-3">
                <label htmlFor={fieldId} className="text-fg2 w-24 shrink-0 truncate pt-1.5 text-xs leading-4.5">
                  {label}
                </label>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  {choices.every((option) => option.id === MCP_OPTIONAL_OMIT_ID) ? (
                    // A string may hold several lines: Shift+Enter adds one.
                    <Textarea
                      id={fieldId}
                      rows={1}
                      value={value.text}
                      spellCheck={false}
                      className="min-h-7 max-h-32 max-w-80 font-mono"
                      onCompositionStart={ime.onCompositionStart}
                      onCompositionEnd={ime.onCompositionEnd}
                      onKeyUp={(event) => ime.onKeyUp(event.nativeEvent)}
                      onChange={(event) => set(question.id, { text: event.target.value })}
                    />
                  ) : isMulti(question) ? (
                    <div id={fieldId} role="group" aria-label={label} className="flex flex-col gap-1 pt-1">
                      {choices.map((option) => (
                        <Checkbox
                          key={option.id}
                          checked={value.selected.includes(option.id)}
                          onChange={() => toggle(question, option.id)}
                          label={option.label}
                        />
                      ))}
                    </div>
                  ) : (
                    <Select value={value.selected[0] ?? ""} onValueChange={(id) => set(question.id, { selected: [id] })}>
                      <SelectTrigger id={fieldId} width="fixed">
                        <SelectValue placeholder="Choose…" />
                      </SelectTrigger>
                      <SelectContent>
                        {choices.map((option) => (
                          <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  {question.mcpField!.description ? (
                    <span className="text-fg3 text-xs leading-4.5">{question.mcpField!.description}</span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
        <div data-question-footer="" className="border-border1 mt-3 flex shrink-0 items-center justify-between border-t px-2.5 py-2">
          <Button type="button" variant="ghost" onMouseDown={suppressFocusOnClick} onClick={decline}>
            Decline
          </Button>
          <Button type="button" variant="primary" onMouseDown={suppressFocusOnClick} onClick={send} disabled={!ready}>
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}

function StructuredQuestionCard({ request, onRespond: respond, onStop, expiryStops, disabledReason }: QuestionCardProps) {
  const onRespond = useCallback((response: QuestionResponse) => { if (!disabledReason) respond(response); }, [disabledReason, respond]);
  const questions = request.questions;
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, QState>>(() => {
    const init: Record<string, QState> = {};
    for (const q of questions) init[q.id] = blankState(q);
    return init;
  });
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const imeRef = useRef<ReturnType<typeof createImeEnterGuard> | null>(null);
  const ime = imeRef.current ??= createImeEnterGuard();

  const sendKey = useSendKeyNames();

  const current = Math.min(index, questions.length - 1);
  const q = questions[current];
  const qs = answers[q.id] ?? blankState(q);
  const multi = isMulti(q);
  const answered = questions.map(question => isAnswered(question, answers[question.id] ?? blankState(question)));
  const next = nextUnanswered(answered, current);
  const showNext = questions.length > 1 && next !== -1;
  const canContinue = answered[current] && !disabledReason;
  const written = qs.otherActive && !q.secret;
  const shortcut = written ? sendKey.glyph : "↵";

  const patch = useCallback((qid: string, next: Partial<QState>) => {
    setAnswers((a) => ({
      ...a,
      [qid]: {
        ...(a[qid] ?? { selected: [], otherActive: false, freeText: "" }),
        ...next,
      },
    }));
  }, []);

  const notesAllowed = !request.allowDecline && !request.mcpForm;
  const toggleOption = useCallback(
    (question: QuestionSpec, optionId: string, isMultiSelect: boolean) => {
      setAnswers((a) => {
        const cur = a[question.id] ?? {
          selected: [],
          otherActive: false,
          freeText: "",
        };
        const chosen = question.options.find(
          (option) => option.id === optionId,
        );
        const exclusiveIds = new Set(
          question.options
            .filter((option) => option.exclusive)
            .map((option) => option.id),
        );
        const keepNote = notesAllowed && takesNote(question);
        if (isMultiSelect) {
          const has = cur.selected.includes(optionId);
          return {
            ...a,
            [question.id]: {
              ...cur,
              otherActive: keepNote && cur.otherActive,
              selected: has
                ? cur.selected.filter((x) => x !== optionId)
                : chosen?.exclusive
                  ? [optionId]
                  : [
                      ...cur.selected.filter((id) => !exclusiveIds.has(id)),
                      optionId,
                    ],
            },
          };
        }
        return {
          ...a,
          [question.id]: {
            ...cur,
            otherActive: keepNote && cur.otherActive,
            selected: keepNote && cur.selected.includes(optionId) ? [] : [optionId],
          },
        };
      });
    },
    [notesAllowed],
  );

  const chooseOther = useCallback((question: QuestionSpec) => {
    patch(question.id, {
      otherActive: true,
      ...(!isMulti(question) && !(notesAllowed && takesNote(question)) && { selected: [] }),
    });
    queueMicrotask(() => inputRef.current?.focus());
  }, [notesAllowed, patch]);

  const submit = useCallback(() => {
    if (!canContinue) return;
    if (next !== -1) {
      setIndex(next);
      return;
    }
    const values = questions.map((question) => {
      const state = answers[question.id] ?? blankState(question);
      const freeText = questionFreeTextValue(question, state.otherActive, state.freeText);
      return { questionId: question.id, selectedOptionIds: state.selected, freeText };
    });
    if (notesAllowed && values.some(({ selectedOptionIds, freeText }, i) => {
      const question = questions[i];
      if (!freeText || !takesNote(question)) return false;
      if (isMulti(question)) return freeText.length > MAX_QUESTION_FREE_TEXT_CODE_UNITS;
      const labels = selectedOptionIds.map(id => question.options.find(option => option.id === id)?.label ?? id);
      return [...labels, freeText].join(", ").length > MAX_QUESTION_FREE_TEXT_CODE_UNITS;
    })) {
      toast.error("Couldn't send your answer", { description: `Keep it under ${MAX_QUESTION_FREE_TEXT_CODE_UNITS.toLocaleString("en")} characters.` });
      return;
    }
    onRespond({ outcome: { outcome: "answered", answers: values } });
  }, [answers, canContinue, next, notesAllowed, onRespond, questions]);

  const dismiss = useCallback(() => {
    onRespond({ outcome: { outcome: "dismissed" } });
  }, [onRespond]);

  const decline = useCallback(() => {
    onRespond({ outcome: { outcome: "declined" } });
  }, [onRespond]);

  // × and Esc. Stop is sent alone: a dismissal beside it would tell the agent to go on.
  const close = useCallback(() => {
    if (!onStop) dismiss();
    else if (!disabledReason) onStop();
  }, [disabledReason, dismiss, onStop]);
  const closeLabel = onStop ? "Stop agent" : request.allowDecline ? "Cancel request"
    : request.blocking ? "Dismiss (agent proceeds with its default)" : "Dismiss (agent keeps working)";

  // "Skips in m:ss" (in Cloud "Stops in") — visible for the last stretch before
  // the engine settles the question, so the timeout is never a surprise. At
  // zero AGENT_QUESTION_SETTLED evicts this card.
  const skipRemainingMs = useSkipCountdown(request.expiresAt);
  const showCountdown = skipRemainingMs !== null && skipRemainingMs > 0;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const optionsRef = useRef<HTMLDivElement | null>(null);
  const [optionsCut, setOptionsCut] = useState({ top: false, bottom: false });
  const measureOptionsCut = useCallback(() => {
    const list = optionsRef.current;
    if (!list) return;
    const top = list.scrollTop > 0;
    const bottom = list.scrollTop + list.clientHeight < list.scrollHeight - 1;
    setOptionsCut((cut) => (cut.top === top && cut.bottom === bottom ? cut : { top, bottom }));
  }, []);
  useLayoutEffect(() => {
    const list = optionsRef.current;
    if (!list) return;
    measureOptionsCut();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureOptionsCut);
    observer.observe(list);
    for (const child of list.children) observer.observe(child);
    return () => observer.disconnect();
  }, [measureOptionsCut, index, q.options.length, qs.otherActive]);
  // Each question starts at its first option; choosing "Other" (0 or a
  // click) brings its answer field into view.
  useEffect(() => {
    if (optionsRef.current) optionsRef.current.scrollTop = 0;
  }, [index]);
  // Only when the user turns "Other" on: a question that opens (or is paged
  // back to) with it already chosen still starts at its first option.
  const otherShownFor = useRef<{ index: number; active: boolean }>({ index, active: qs.otherActive });
  useEffect(() => {
    const previous = otherShownFor.current;
    otherShownFor.current = { index, active: qs.otherActive };
    if (previous.index !== index || previous.active || !qs.otherActive) return;
    optionsRef.current?.querySelector("[data-question-other]")?.scrollIntoView({ block: "nearest" });
  }, [qs.otherActive, index]);
  const [arming] = useState(createCardArming);
  useEffect(() => arming.arm(), [arming]);
  const stateRef = useRef({ q, multi, questionsLen: questions.length });
  stateRef.current = { q, multi, questionsLen: questions.length };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // An overlay that owns the keyboard (the composer's agent-model menu —
      // digits typed into its search must not toggle options here) takes
      // precedence while open — capture order alone would let this
      // longer-mounted listener win.
      if (hasShortcutPriorityClaim()) return;
      // Split panes: only the focused pane's card owns these window-level
      // keys — digits must not toggle options in every pane at once.
      if (!isInFocusedPane(rootRef.current)) return;
      const el = document.activeElement;
      // Optional questions coexist with the composer. Their preselection must
      // never submit from a global Enter/Escape outside the question itself.
      if (!request.blocking && !rootRef.current?.contains(el)) return;
      const inCardInput = el === inputRef.current;
      // Its target too: a menu that closed on this key is already gone, and focus with it.
      const aimedElsewhere = [el, e.target].some((at) =>
        at instanceof HTMLElement &&
        at !== document.body &&
        at !== document.documentElement &&
        !rootRef.current?.contains(at));
      if (aimedElsewhere || arming.tooEarly(e) || e.repeat) return;
      if (ime.shouldIgnoreKeyDown(e)) return;
      if (e.key === "Escape") {
        if (escapeBelongsElsewhere()) return;
        e.preventDefault();
        // A half-typed answer outlives the first Esc: Stop takes the card away.
        if (onStop && inCardInput && inputRef.current?.value) inputRef.current.blur();
        else close();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        // Let the browser activate focused controls such as Skip. Options use the primary action.
        if (el instanceof HTMLButtonElement && !optionsRef.current?.contains(el)) return;
        // A secret is one value, so Enter still ends it.
        if (inCardInput && !stateRef.current.q.secret && !enterSends(e)) return;
        e.preventDefault();
        submit();
        return;
      }
      const { q: cq, multi: cmulti, questionsLen } = stateRef.current;
      if (!inCardInput && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        if (questionsLen <= 1) return;
        e.preventDefault();
        // Paging must not leave a focus ring on a card button (it would read
        // as an auto-selected option on the new question).
        if (el instanceof HTMLElement && el !== inputRef.current) el.blur();
        setIndex((i) =>
          e.key === "ArrowLeft"
            ? Math.max(0, i - 1)
            : Math.min(questionsLen - 1, i + 1),
        );
        return;
      }
      if (inCardInput) return;
      if (/^[0-9]$/.test(e.key)) {
        const n = Number(e.key);
        if (n === 0) {
          if (cq.allowOther) {
            e.preventDefault();
            chooseOther(cq);
          }
          return;
        }
        const opt = cq.options[n - 1];
        if (opt) {
          e.preventDefault();
          toggleOption(cq, opt.id, cmulti);
          optionsRef.current?.querySelectorAll("[data-question-option]")[n - 1]?.scrollIntoView({ block: "nearest" });
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [arming, chooseOther, close, ime, onStop, submit, toggleOption, request.blocking]);

  return (
    <div ref={rootRef} className="flex w-full min-w-0 flex-col gap-1.5">
      {/* No header row above the card (2026-07-04): the awaiting status is
        the transcript tool row's job — a second "User input · AWAITING
        RESPONSE" line here duplicated it right above the card. */}

      {/* The card */}
      {/* Capped at half the window (at most 36rem): the question and the
        footer stay put while a long list of options scrolls between them. */}
      <div data-question-card className={cn(DOCK_CARD_CLS, "flex max-h-[min(36rem,50vh)] w-full min-w-0 flex-col gap-3 px-3.5 py-3")}>
        <div data-question-header className="flex shrink-0 items-start gap-2">
          {/* Scope/header chip (e.g. COMPONENT SOURCE) intentionally not
            rendered. A very long question scrolls within six lines. */}
          <div className="min-w-0 flex-1">
            <QuestionMarkdown
              text={q.prompt}
              className="text-fg1 max-h-30 min-w-0 overflow-y-auto overscroll-contain font-medium"
            />
            {/* An MCP server's own ask mid-turn (D47) names the server. */}
            {request.toolCallId?.startsWith("mcp-elicitation:") && q.header ? (
              <div data-question-mcp-source="" className="text-fg2 mt-0.5 text-xs leading-4.5">
                Asked during this turn · {q.header}
              </div>
            ) : null}
          </div>
          {showCountdown ? (
            <Tooltip label={expiryStops ? STOPS_AT_EXPIRY : "Skips to default"}>
              <span
                className={cn(
                  "text-xxs flex shrink-0 items-center gap-1 pt-0.5 font-mono tracking-wide uppercase tabular-nums",
                  skipRemainingMs <= 60_000
                    ? "text-yellow-text"
                    : "text-fg2",
                )}
                role="timer"
                aria-live="off"
              >
                <Clock className="size-2.5" aria-hidden="true" />
                {expiryStops ? "Stops" : "Skips"} in {formatCountdown(skipRemainingMs)}
              </span>
            </Tooltip>
          ) : null}
          <Tooltip label={onStop && disabledReason ? disabledReason : closeLabel} shortcut={request.blocking && !disabledReason ? "Esc" : undefined}>
            <IconButton
              size="compact"
              onMouseDown={suppressFocusOnClick}
              onClick={close}
              label={closeLabel}
              aria-disabled={!!disabledReason || undefined}
              className="hover:bg-bg1-raised-hover -my-1 -mr-1.5"
            >
              <X />
            </IconButton>
          </Tooltip>
        </div>

        {/* Option rows: the card's main scroller (only a very long question
          also scrolls), full card width so its scrollbar sits at the card's edge. While options are cut off above
          or below, a hairline marks that edge (an idle overlay scrollbar
          shows nothing). */}
        <div
          ref={optionsRef}
          data-question-options
          data-cut-top={optionsCut.top || undefined}
          data-cut-bottom={optionsCut.bottom || undefined}
          onScroll={measureOptionsCut}
          className={cn(
            "-mx-3.5 flex min-h-0 scroll-py-1 flex-col gap-1 overflow-y-auto overscroll-contain border-y border-transparent px-3.5",
            optionsCut.top && "border-t-border1",
            optionsCut.bottom && "border-b-border1",
          )}
        >
          {q.options.map((opt, i) => {
            const selected = qs.selected.includes(opt.id);
            return (
              <button
                key={opt.id}
                data-question-option={i}
                type="button"
                onMouseDown={suppressFocusOnClick}
                onClick={() => toggleOption(q, opt.id, multi)}
                // 34px rows (taller when they wrap or carry a description)
                // that highlight with the card surface's own hover; 4px
                // between rows keeps wrapped options apart.
                className={cn(
                  "group flex min-h-8 w-full shrink-0 items-start gap-3 rounded-md px-2 py-2 text-left transition-colors",
                  selected ? "bg-bg1-raised-hover" : "hover:bg-bg1-raised-hover",
                )}
              >
                <span className="text-fg2 w-4 shrink-0 text-right font-mono text-xs leading-4.5">
                  {i + 1}
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-fg1 text-xs leading-4.5 wrap-anywhere">{opt.label}</span>
                  {opt.description ? (
                    <span className="text-fg2 text-xs leading-4.5 wrap-anywhere">{opt.description}</span>
                  ) : null}
                </span>
                {multi ? (
                  <span
                    className={cn(
                      "mt-px flex size-4 shrink-0 items-center justify-center rounded-sm border",
                      selected
                        ? "border-inverted-bg bg-inverted-bg"
                        : "border-border4",
                    )}
                    aria-hidden="true"
                  >
                    {selected ? (
                      <Check
                        className="text-inverted-fg size-3"
                        strokeWidth={2}
                      />
                    ) : null}
                  </span>
                ) : null}
              </button>
            );
          })}

          {/* Free-text "Other" row */}
          {q.allowOther ? (
            <div
              data-question-other
              className={cn(
                "flex min-h-8 shrink-0 flex-col rounded-md px-2 py-2 transition-colors",
                qs.otherActive ? "bg-bg1-raised-hover" : "hover:bg-bg1-raised-hover",
              )}
            >
              <button
                type="button"
                onMouseDown={suppressFocusOnClick}
                onClick={() => chooseOther(q)}
                className="flex w-full items-center gap-3 text-left"
              >
                <span className="text-fg2 w-4 shrink-0 text-right font-mono text-xs">
                  0
                </span>
                <span
                  className={cn(
                    "text-xs leading-4.5",
                    qs.otherActive ? "text-fg1" : "text-fg2",
                  )}
                >
                  {q.secret ? "Enter a value…" : notesAllowed && takesNote(q) && qs.selected.length ? "Add a note…" : "Type something…"}
                </span>
              </button>
              {qs.otherActive ? (
                <textarea
                  ref={inputRef}
                  rows={2}
                  value={qs.freeText}
                  onCompositionStart={ime.onCompositionStart}
                  onCompositionEnd={ime.onCompositionEnd}
                  onKeyUp={event => ime.onKeyUp(event.nativeEvent)}
                  onChange={(e) => patch(q.id, { freeText: e.target.value })}
                  {...(q.secret ? { spellCheck: false } : {})}
                  // A bg1 well with a border1 edge; focusing changes nothing.
                  className="text-fg1 placeholder:text-fg3 border-border1 bg-bg1 mt-1.5 ml-7 resize-none rounded-md border px-2 py-1.5 text-xs leading-4.5 outline-none"
                  placeholder={
                    q.secret ? "Value (hidden from logs)" : "Your answer…"
                  }
                  style={
                    q.secret
                      ? ({ WebkitTextSecurity: "disc" } as never)
                      : undefined
                  }
                />
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Footer: carousel (left) · skip or a tool's Cancel/Decline, submit (right) */}
        <div data-question-footer className="flex shrink-0 items-center justify-between">
          {questions.length > 1 ? (
            <div className="text-fg2 -ml-1 flex min-w-0 items-center gap-1">
              <IconButton
                size="compact"
                onMouseDown={suppressFocusOnClick}
                onClick={() => setIndex((i) => Math.max(0, i - 1))}
                disabled={index === 0}
                label="Previous question"
                className="hover:bg-bg1-raised-hover"
              >
                <ChevronLeft />
              </IconButton>
              <div className="flex items-center overflow-x-auto">
                {questions.map((qq, i) => {
                  const done = answered[i];
                  return (
                    <button
                      key={qq.id}
                      type="button"
                      onMouseDown={suppressFocusOnClick}
                      onClick={() => setIndex(i)}
                      aria-label={`Question ${i + 1}${done ? " (answered)" : ""}`}
                      className="grid size-5 shrink-0 place-items-center rounded-full"
                    >
                      <span className={cn(
                        "size-1.5 rounded-full transition-colors",
                        i === current ? "bg-fg1" : done ? "bg-fg2" : "bg-border3",
                      )} />
                    </button>
                  );
                })}
              </div>
              <IconButton
                size="compact"
                onMouseDown={suppressFocusOnClick}
                onClick={() =>
                  setIndex((i) => Math.min(questions.length - 1, i + 1))
                }
                disabled={index === questions.length - 1}
                label="Next question"
                className="hover:bg-bg1-raised-hover"
              >
                <ChevronRight />
              </IconButton>
            </div>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-1.5">
            {request.allowDecline ? (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  onMouseDown={suppressFocusOnClick}
                  onClick={dismiss}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onMouseDown={suppressFocusOnClick}
                  onClick={decline}
                >
                  Decline
                </Button>
              </>
            ) : null}
            {onStop ? (
              <Tooltip label={disabledReason ?? (questions.length > 1 ? "Skip all questions and let the agent decide" : "Let the agent decide")}>
                <Button
                  type="button"
                  variant="ghost"
                  onMouseDown={suppressFocusOnClick}
                  onClick={dismiss}
                  aria-disabled={!!disabledReason || undefined}
                  aria-label={questions.length > 1 ? "Skip all questions and let the agent decide" : "Skip and let the agent decide"}
                >
                  Skip
                </Button>
              </Tooltip>
            ) : null}
            <Tooltip
              label={disabledReason ?? (showNext ? "Next" : canContinue ? "Submit" : "Answer all questions")}
              shortcut={canContinue ? shortcut : undefined}
            >
              <Button
                type="button"
                size={showNext ? "standard" : "icon"}
                variant="primary"
                onMouseDown={suppressFocusOnClick}
                onClick={submit}
                disabled={!answered[current] && !disabledReason}
                aria-disabled={!!disabledReason || undefined}
                aria-label={showNext ? "Next" : "Submit answer"}
                aria-keyshortcuts={written ? sendKey.aria : "Enter"}
              >
                {showNext ? (
                  <>Next <ButtonShortcut keys={shortcut} /></>
                ) : (
                  <ArrowUp className="size-4" />
                )}
              </Button>
            </Tooltip>
          </div>
        </div>
      </div>
    </div>
  );
}

function oneClickApproval(request: QuestionRequest): QuestionSpec | null {
  if (request.questions.length !== 1) return null;
  const question = request.questions[0];
  return question?.presentation === "one_click_approval" ? question : null;
}

function OneClickApprovalCard({
  request,
  question,
  onRespond,
  expiryStops,
}: QuestionCardProps & { question: QuestionSpec }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const respondedRef = useRef(false);
  const [arming] = useState(createCardArming);
  const [responded, setResponded] = useState(false);
  const skipRemainingMs = useSkipCountdown(request.expiresAt);
  const showCountdown = skipRemainingMs !== null && skipRemainingMs > 0;
  const byId = new Map(question.options.map((option) => [option.id, option]));
  const allowOnce = byId.get("accept");
  const allowSession = byId.get("accept_session");
  const allowAlways = byId.get("accept_always");
  const favicon = cachedBrowserFavicon(question.approvalTarget);

  const settle = useCallback(
    (response: QuestionResponse) => {
      if (respondedRef.current) return;
      respondedRef.current = true;
      setResponded(true);
      onRespond(response);
    },
    [onRespond],
  );
  const answer = useCallback(
    (optionId: string) => {
      settle({
        outcome: {
          outcome: "answered",
          answers: [
            {
              questionId: question.id,
              selectedOptionIds: [optionId],
            },
          ],
        },
      });
    },
    [question.id, settle],
  );
  const deny = useCallback(
    () => settle({ outcome: { outcome: "declined" } }),
    [settle],
  );
  const dismiss = useCallback(
    () => settle({ outcome: { outcome: "dismissed" } }),
    [settle],
  );

  useEffect(() => arming.arm(), [arming]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        !rootRef.current?.contains(active)
      ) {
        return;
      }
      const buttonEnter = event.key === "Enter" && active instanceof HTMLButtonElement;
      if (
        respondedRef.current ||
        hasShortcutPriorityClaim() ||
        !isInFocusedPane(rootRef.current) ||
        arming.tooEarly(event) ||
        event.repeat
      ) {
        // Returning alone would still click a focused button, even in a retained pane.
        if (buttonEnter) event.preventDefault();
        return;
      }
      if (buttonEnter) return;
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
        return;
      }
      if (event.key !== "Enter") return;
      // The press may have been meant to send a message (permission-card.tsx).
      const persistent = getSendKey() === "enter" ? allowAlways ?? allowSession : undefined;
      const choice = event.metaKey || event.ctrlKey ? persistent : allowOnce;
      if (!choice) return;
      event.preventDefault();
      answer(choice.id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [allowAlways, allowOnce, allowSession, answer, arming, dismiss]);

  const persistentButtons = [allowSession, allowAlways].filter(
    (option): option is NonNullable<typeof option> => Boolean(option),
  );
  return (
    <div ref={rootRef} className="flex w-full min-w-0 flex-col gap-1.5">
      <div className={cn(DOCK_CARD_CLS, "flex w-full min-w-0 flex-col gap-2.5 px-3.5 py-3")}>
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="border-border1 bg-bg2 text-fg2 mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full border">
            {favicon ? (
              <img src={favicon} alt="" className="size-4 rounded-[3px]" />
            ) : (
              <Globe2 className="size-3.5" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-fg1 select-text text-xs leading-4.5 font-medium">
              {question.approvalPrompt ?? question.prompt}
            </div>
            {question.header ? (
              <div className="text-fg2 mt-0.5 text-xs leading-4.5">
                Requested by {question.header}
              </div>
            ) : null}
          </div>
          {showCountdown ? (
            <span
              className={cn(
                "text-xxs shrink-0 pt-0.5 font-mono tracking-wide uppercase tabular-nums",
                skipRemainingMs <= 60_000 ? "text-yellow-text" : "text-fg2",
              )}
              role="timer"
            >
              {expiryStops ? "Stops" : "Skips"} in {formatCountdown(skipRemainingMs)}
            </span>
          ) : null}
        </div>
        <ArgumentLines lines={namedArgumentLines((question.approvalArguments ?? []).map(({ name, value }) => [name, value]), question.approvalArgumentsLeft)} />
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {persistentButtons.map((option) => (
            <Button
              key={option.id}
              type="button"
              variant="secondary"
              disabled={responded}
              onMouseDown={suppressFocusOnClick}
              onClick={() => answer(option.id)}
            >
              {option.id === "accept_always" &&
              question.approvalKind === "browser_origin"
                ? "Allow for all sites"
                : option.id === "accept_always"
                  ? "Always allow"
                  : "Allow for this session"}
            </Button>
          ))}
          <Button
            type="button"
            variant="secondary"
            disabled={responded}
            onMouseDown={suppressFocusOnClick}
            onClick={deny}
          >
            Deny
          </Button>
          {allowOnce ? (
            <Button
              type="button"
              variant="primary"
              disabled={responded}
              onMouseDown={suppressFocusOnClick}
              onClick={() => answer(allowOnce.id)}
            >
              Allow once
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
