import { useEffect } from "react";
import type { LucideIcon } from "lucide-react";
import { create } from "zustand";

/** What is true in a chat right now. A note whose reason is gone goes by it. */
export interface ChatNow {
  /** Messages that wait. */
  waiting: number;
  /** One is on its way to the agent. */
  sending: boolean;
  /** The agent answers. */
  working: boolean;
  /** Nothing stands in the box. */
  empty: boolean;
  /** What hangs in the box, by its source. */
  attached: readonly string[];
  /** The model and how hard it thinks. */
  model: string;
}
export interface NoteAct {
  label: string;
  run: () => unknown;
}
/** Something a chat says once. It isn't saved: it concerns the next message, or it only just happened. */
export interface ChatNote {
  /** One of a kind: the next one takes its place. */
  id: string;
  /** above: one line above the box. said: one grey line at the end of the chat. */
  place?: "above" | "said";
  sign?: LucideIcon;
  red?: true;
  title: string;
  more?: string;
  /** A program's own words, behind Details. */
  details?: string;
  main?: NoteAct;
  /** What is said already under this id says more. */
  unlessSaid?: true;
  /** It can be closed by hand. */
  closes?: true;
  /** Without it, it goes with the next message. answer: once the next answer begins. over: only when `over` says so, or it is taken away. */
  until?: "answer" | "over";
  /** Its reason is gone. */
  over?: (now: ChatNow) => boolean;
}

const NONE: readonly ChatNote[] = [];
const useNotes = create<{ of: Record<string, readonly ChatNote[]> }>(() => ({ of: {} }));
/** The chats that show their notes themselves. Only the new agent chat does. looks: somebody looks at it. box: there is one to say something above. */
const showing = new Map<string, { looks: boolean; box: boolean }>();

const change = (chatId: string, to: (notes: readonly ChatNote[]) => readonly ChatNote[]) => {
  const { of } = useNotes.getState(), before = of[chatId] ?? NONE, notes = to(before);
  if (notes.length === before.length && notes.every((each, index) => each === before[index])) return;
  const { [chatId]: _, ...others } = of;
  useNotes.setState({ of: notes.length > 0 ? { ...others, [chatId]: notes } : others });
};

/** Says it in the chat itself. In today's chat, and while somebody is somewhere else, `today` says it in the corner. */
export function sayInChat(chatId: string | null | undefined, note: ChatNote, today?: () => void): void {
  const shown = chatId ? showing.get(chatId) : undefined, here = !!shown && (shown.box || note.place === "said");
  if (chatId && here) change(chatId, (notes) => (note.unlessSaid && notes.some((each) => each.id === note.id) ? notes : [...notes.filter((each) => each.id !== note.id), note]));
  if (!here || !shown.looks) today?.();
}
/** Somebody looks at this chat, and it says by itself what happens in it. */
export function showsNotes(chatId: string | null | undefined): boolean {
  const shown = chatId ? showing.get(chatId) : undefined;
  return !!shown?.looks && shown.box;
}
/** It is solved, or somebody closed it. */
export const forgetNote = (chatId: string | null | undefined, id: string) => { if (chatId) change(chatId, (notes) => notes.filter((each) => each.id !== id)); };
/** What a button of a note does. Once it worked (true), the note goes. Otherwise whoever found out says it there again. */
export const solves = (chatId: string, id: string, run: () => Promise<unknown> | undefined) => async () => { if (await run() === true) forgetNote(chatId, id); };
/** A message is out: what concerned it is over. */
export const noteSent = (chatId: string | null | undefined) => { if (chatId) change(chatId, (notes) => notes.filter((each) => each.until)); };
/** A new answer begins: what was about the next one is over too. */
export const noteAnswer = (chatId: string) => change(chatId, (notes) => notes.filter((each) => each.until === "over"));

/** Takes away what isn't true any more. */
export function useChatNow(chatId: string | null | undefined, now: ChatNow): void {
  useEffect(() => { if (chatId) change(chatId, (notes) => notes.filter((each) => !each.over?.(now))); });
}
export const useChatNotes = (chatId: string, place: NonNullable<ChatNote["place"]>): readonly ChatNote[] => {
  const notes = useNotes((state) => state.of[chatId] ?? NONE);
  return notes.filter((each) => (each.place ?? "above") === place);
};
/** This chat shows its notes itself from now on. What it does has to end with it, so its notes go along. */
export function useShowsNotes(chatId: string, looks: boolean, box: boolean): void {
  useEffect(() => { showing.set(chatId, { looks, box }); }, [chatId, looks, box]);
  useEffect(() => () => { showing.delete(chatId); change(chatId, () => NONE); }, [chatId]);
}
