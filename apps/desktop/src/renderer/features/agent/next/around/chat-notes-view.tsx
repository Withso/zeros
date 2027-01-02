import { TriangleAlert } from "lucide-react";
import { AgentNoticeText } from "../../agent-notice";
import { InFrame, Notice, Said, useFrame } from "../look";
import { forgetNote, useChatNotes, useShowsNotes, type ChatNote } from "./chat-notes";
import { usePress } from "./use-press";

/** What was said about the next message. Each has its own small button while another one is open. */
export function NotesAbove({ chatId, looks }: { chatId: string; /** Somebody looks at this chat. */ looks: boolean }) {
  useShowsNotes(chatId, looks, useFrame().hasBox);
  return <>{useChatNotes(chatId, "above").map((note) => <Above key={note.id} chatId={chatId} note={note} />)}</>;
}
function Above({ chatId, note }: { chatId: string; note: ChatNote }) {
  const { press, busy, why } = usePress(() => note.main?.run()), details = why ?? note.details;
  return (
    <InFrame id={`note:${note.id}`} rank={note.red ? "wrong" : "information"} button={{ say: note.title, sign: note.sign ?? TriangleAlert }}>
      {() => (
        <Notice sign={note.sign} red={note.red} title={note.title} more={note.more} details={details && <AgentNoticeText message={details} />}
          main={note.main && { label: note.main.label, busy, onClick: press }} onClose={note.closes && (() => forgetNote(chatId, note.id))} />
      )}
    </InFrame>
  );
}

/** What only just happened, at the end of the chat. */
export const NotesSaid = ({ chatId }: { chatId: string }) => <>{useChatNotes(chatId, "said").map((note) => <SaidNote key={note.id} note={note} />)}</>;
function SaidNote({ note }: { note: ChatNote }) {
  const { press, busy } = usePress(() => note.main?.run());
  return <Said sign={note.sign} red={note.red} more={note.more} words={note.details && <AgentNoticeText message={note.details} />} main={note.main && { label: note.main.label, busy, onClick: press }}>{note.title}</Said>;
}
