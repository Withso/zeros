import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Clock, Folder } from "lucide-react";
import { Button, cn } from "@/renderer/shared/ui";
import { formatCountdown, useAnswerCountdown } from "../../answer-clock";
import { Act, Doc, Site } from "../look";
import type { AskFile, AskThing } from "./ask-view";

// What stands between the title of something that asks and its answers.

/** From the edge of the box to its text. */
export const INSET = "border-x border-transparent px-3.5";

/** Opens the rest. In the size of what it opens. */
const More = ({ children, className, onClick }: { children: ReactNode; className: string; onClick: () => void }) => (
  <Button type="button" variant="ghost" onClick={onClick} className={cn("text-fg2 hover:text-fg1 self-start border-0 p-0 font-normal hover:bg-transparent", className)}>{children}</Button>
);

/** A command as it runs. Longer than eight lines it says how many more there are: its end counts as much as its beginning. */
export function Code({ children }: { children: string }) {
  const ref = useRef<HTMLPreElement>(null), [open, setOpen] = useState(false), [more, setMore] = useState(0);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box || open) return;
    const look = () => { if (box.clientHeight) setMore(Math.round((box.scrollHeight - box.clientHeight) / 16)); };
    look();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(look);
    observer.observe(box);
    return () => observer.disconnect();
  }, [children, open]);
  const rest = !open && more > 0;
  return (
    <div data-code="" className="flex min-w-0 flex-col">
      <pre ref={ref} className={cn("text-fg1 m-0 min-w-0 overflow-hidden font-code text-3xxs leading-4 wrap-anywhere whitespace-pre-wrap select-text", !open && "max-h-32", rest && "mask-b-from-80%")}>{children}</pre>
      {rest && <More className="mt-1 mb-px h-4 text-3xxs leading-4" onClick={() => setOpen(true)}>{more} more {more === 1 ? "line" : "lines"}</More>}
    </div>
  );
}

/** The lines that go and come, as the agent sent them. */
const Diff = ({ patch }: { patch: string }) => (
  <div data-code="" className="-mx-3.5 min-w-0 pt-2 font-code text-3xxs leading-4.5 select-text">
    {patch.split("\n").filter(line => !line.startsWith("@@")).map((line, n) => {
      const sign = line[0] === "+" ? "+" : line[0] === "-" ? "-" : null;
      return (
        <div key={n} className={cn("text-fg1 -mx-px flex gap-2 border-x border-transparent px-3.5", sign === "+" && "bg-(--diff-addition)/14", sign === "-" && "bg-(--diff-deletion)/14")}>
          <span className={cn("w-2 shrink-0", sign === "+" ? "text-(--diff-addition)" : sign === "-" ? "text-(--diff-deletion)" : "text-fg3")}>{sign ?? " "}</span>
          <span className="min-w-0 wrap-anywhere whitespace-pre-wrap">{line.slice(1)}</span>
        </div>
      );
    })}
  </div>
);

const File = ({ name, where, folder }: AskFile) => folder ? (
  <span className="flex min-w-0 items-center gap-2">
    <Folder size={14} aria-hidden="true" className="text-fg2 shrink-0" />
    <span className="min-w-0 truncate">{name}</span>
    <span className="text-fg2 min-w-0 flex-1 truncate">{where}</span>
  </span>
) : <Doc name={name} where={where} />;

const LONG_NAME = 24;
/** A name and its value in each line. */
export const Pairs = ({ of }: { of: readonly [name: string, value: ReactNode][] }) => (
  <dl className="m-0 table w-full">
    {of.map(([name, value], n) => (
      <div key={n} className="table-row">
        {name && <dt className={cn("text-fg2 table-cell pr-4 align-top", name.length > LONG_NAME ? "w-1/3 wrap-anywhere" : "whitespace-nowrap")}>{name}</dt>}
        <dd className="text-fg1 m-0 table-cell w-full wrap-anywhere whitespace-pre-wrap select-text">{value}</dd>
      </div>
    ))}
  </dl>
);

/** "1 more" needs the line it would save. */
const SHOWN = 3;
function Values({ values }: { values: [string, string][] }) {
  const [open, setOpen] = useState(false), rest = open || values.length <= SHOWN + 1 ? 0 : values.length - SHOWN;
  return <div className="flex min-w-0 flex-col"><Pairs of={rest ? values.slice(0, SHOWN) : values} />{rest > 0 && <More className="h-4.5 text-xs leading-4.5" onClick={() => setOpen(true)}>{rest} more</More>}</div>;
}

/** Its first paragraph is what it's about. */
const Words = ({ children }: { children: string }) => {
  const [head, ...rest] = children.split("\n\n");
  return (
    <div className="flex flex-col gap-1 wrap-anywhere whitespace-pre-wrap select-text">
      <p className="m-0">{head}</p>
      {rest.length > 0 && <p className="text-fg2 m-0">{rest.join("\n\n")}</p>}
    </div>
  );
};

/** What is run, opened, changed or sent. */
export function What({ thing }: { thing: AskThing }) {
  switch (thing.kind) {
    case "command": return <Code key={thing.text}>{thing.text}</Code>;
    case "site": return <Site at={thing.address} />;
    case "values": return <Values values={thing.values} />;
    case "text": return <Words>{thing.text}</Words>;
    case "files": return <><div className="flex min-w-0 flex-col gap-1">{thing.files.map((file, n) => <File key={n} {...file} />)}</div>{thing.diff && <Diff patch={thing.diff} />}</>;
  }
}

/** The one grey line, and at its end Details, when there is more to know. */
export const Line = ({ children, details }: { children?: ReactNode; details?: { open: boolean; onToggle: () => void } }) => (
  <div className={cn("text-fg2 flex min-w-0 items-start gap-2 text-xs leading-4.5", INSET)}>
    <span className="min-w-0 flex-1 wrap-anywhere select-text">{children}</span>
    {details && <Act tone="grey" aria-expanded={details.open} onClick={details.onToggle} className="-my-1 -mr-1.5 translate-y-px">{details.open ? "Less" : "Details"}</Act>}
  </div>
);

/** When nobody answers in time. `verb`: what happens then. */
export interface RunsOut { at: number | undefined; verb: "Stops" | "Skips" | "Denies" | "Cancels" }
/** The same for the card and for its small button. Nothing outside the last five minutes. */
export function useTimeLeft({ at, verb }: RunsOut): { card: ReactNode; button: { time?: string; lastMinute?: boolean } } {
  const left = useAnswerCountdown(at);
  if (left === null || left <= 0) return { card: null, button: {} };
  const time = formatCountdown(left), last = left <= 60_000;
  return {
    button: { time, lastMinute: last },
    card: <span role="timer" aria-live="off" className={cn("flex shrink-0 items-center gap-1 tabular-nums", last ? "text-yellow-text" : "text-fg2")}><Clock size={12} aria-hidden="true" />{verb} in {time}</span>,
  };
}
