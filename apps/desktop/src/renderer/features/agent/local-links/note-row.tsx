import { GitPullRequest, Terminal } from "lucide-react";
import type { LocalMessageNote } from "@zeros/protocol/agent-messages";
import { cn } from "@/renderer/shared/ui/cn";
import { AUTO_FIX_WORDS, splitNoteDetail } from "../../../../../shared/auto-fix";
import { LocalLinkPill } from "./pill";
import { useLocalLinks } from "./context";
import { localLinkSpans } from "./model";
import { WorkOverRows } from "../renderers/handover-row";

const LABELS = {
  done: "Chat finished",
  permission: "Permission requested",
  question: "Question asked",
  continue: "You said continue",
  check: AUTO_FIX_WORDS.note,
} as const;

export function LocalNoteRow({ note }: { note: LocalMessageNote }) {
  if (note.alsoStopped?.length) return <>
    <NoteRow note={note} />
    {note.alsoStopped.map(ref => <NoteRow key={ref.chatId} note={ref.status
      ? { ...ref, event: "done" }
      : { ...note, ...ref }} />)}
  </>;
  return note.elsewhere ? <WorkOverRows work={note.elsewhere} /> : <NoteRow note={note} />;
}

function NoteRow({ note }: { note: LocalMessageNote }) {
  const links = useLocalLinks();
  const done = note.event === "done";
  const label = !done ? LABELS[note.event]
    : note.status === "failed" ? "Chat failed"
    : note.status === "start_failed" ? "Chat couldn’t start"
    : note.status === "cancelled" || note.status === "interrupted" ? "Chat stopped"
    : LABELS.done;
  const detail = done ? note.reason ?? (label === LABELS.done ? note.status : undefined) : note.cardTitle;
  // A check's name is text from GitHub: it never becomes a link.
  const check = note.event === "check";
  const related = links.enabled && detail && !check && !done
    ? [...new Set(localLinkSpans(detail, links.scheme).map((span) => span.href))].filter((href) => href !== note.link)
    : [];
  const [name, rest] = check && detail ? splitNoteDetail(detail) : [detail, ""];
  return (
    <div
      data-local-note={note.event}
      className={cn("text-fg3 -ml-2 flex min-w-0 items-center gap-2 px-2 py-1 text-xs", check ? "whitespace-nowrap" : "flex-wrap")}
    >
      {check
        ? <GitPullRequest className="text-fg2 size-3 shrink-0" aria-hidden="true" />
        : <Terminal className="text-fg2 size-3 shrink-0" aria-hidden="true" />}
      <span className="text-fg1 text-reading leading-5">{label}</span>
      {!check && (note.link ? <LocalLinkPill href={note.link} fallback={note} /> : <span className="min-w-0 truncate">{note.title}</span>)}
      {related.map((href) => <LocalLinkPill key={href} href={href} />)}
      {name && (
        <span data-tool-preview="" className="text-fg3 min-w-0 truncate">
          {name}
        </span>
      )}
      {rest && <span className="-ml-1 shrink-0 tabular-nums">{rest}</span>}
    </div>
  );
}
