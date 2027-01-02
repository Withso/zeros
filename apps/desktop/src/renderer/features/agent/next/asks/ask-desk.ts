import { createContext, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Editor } from "@tiptap/react";
import type { ComposerEditorApi, ComposerInitialContent, ComposerSerialized } from "../../composer-editor";

// Whom the words in the message box belong to. What is open in the frame owns
// the box: its words answer it, and an older draft is put aside until it's gone.
// Folded, the box is the chat's own again, and both texts are kept.

/** What the box says and does while something that asks is open. */
export interface BoxAsk {
  /** In the empty box. */
  placeholder: string;
  /** "text": only a text answers it here, so an empty box is as always. "answer": Send answers it, also without one. */
  asked: "text" | "answer";
  /** Nothing can be written. */
  closed?: boolean;
  /** It hears keys that would be letters in the box, such as the number of an answer. */
  holdsKeyboard?: boolean;
  send: { label: string; ready: boolean; icon?: "next" };
}
/** What made the box send: a click has its number in a row, a key has 0 (card-arming.ts). */
export interface SendPress { detail: number }
/** Answers with what is written. It stays in the box until `taken` is called, which may be never. */
export type TakeText = (text: string, taken: () => void, press: SendPress) => void;
/** "files": something is there, and none of it is a text. */
export type Written = "text" | "files" | null;
export interface AskDeskView { asked: (BoxAsk & { id: string }) | null; written: Written; /** The chat's own draft waits for its box. */ aside: boolean }

type DeskEditor = Pick<ComposerEditorApi, "serialize" | "serializeContent" | "setContent" | "clear" | "followSent" | "sentBox" | "unfollowSent" | "takeOutSent"> & { editor: Editor | null };
const EMPTY: ComposerInitialContent = { json: null, attachments: [] };
const NOTHING: AskDeskView = { asked: null, written: null, aside: false };

/** Half an answer, by what asks. It outlives the chat's place on the screen, not the app. */
const halves = new Map<string, ComposerInitialContent>();

const held = (now: ComposerSerialized | null): ComposerInitialContent | null => now && !now.isEmpty ? { json: now.json, attachments: now.attachments } : null;
const lines = ({ json }: ComposerInitialContent) => (json as { content?: object[] } | null)?.content ?? [];
/** One below the other. */
const both = (above: ComposerInitialContent | null, below: ComposerInitialContent | null): ComposerInitialContent | null =>
  above && below ? { json: { type: "doc", content: [...lines(above), ...lines(below)] }, attachments: [...above.attachments, ...below.attachments] } : above ?? below;

interface Node { type?: string; content?: Node[] }
/** Only its files. They never go along with an answer. */
function filesOf(now: ComposerSerialized): ComposerInitialContent | null {
  if (!now.attachments.length) return null;
  const files: Node[] = [], look = (node: Node) => { if (node.type === "attachment") files.push(node); else node.content?.forEach(look); };
  look(now.json as Node);
  return { json: { type: "doc", content: [{ type: "paragraph", content: files }] }, attachments: now.attachments };
}
/** `all` without these words. Changed since, they stay. */
function without(all: ComposerInitialContent, words: ComposerInitialContent, files: ComposerInitialContent | null): ComposerInitialContent | null {
  const now = lines(all), gone = lines(words).map(line => JSON.stringify(line));
  const at = now.findIndex((_, from) => gone.every((line, index) => line === JSON.stringify(now[from + index])));
  if (at < 0) return all;
  const content = [...now.slice(0, at), ...(files ? lines(files) : []), ...now.slice(at + gone.length)];
  return content.length ? { json: { type: "doc", content }, attachments: all.attachments } : null;
}
const sameAsk = (a: AskDeskView["asked"], b: AskDeskView["asked"]) => a === b || !!a && !!b && a.id === b.id && a.placeholder === b.placeholder && a.asked === b.asked && a.closed === b.closed && a.holdsKeyboard === b.holdsKeyboard &&
  a.send.label === b.send.label && a.send.ready === b.send.ready && a.send.icon === b.send.icon;

export function createAskDesk() {
  const listeners = new Set<() => void>(), known = new Map<string, TakeText>();
  let view = NOTHING, editor: DeskEditor | null = null, onDraft = () => {};
  /** Whose words are in the box. null: the chat's. */
  let owner: string | null = null, aside: ComposerInitialContent | null = null;
  /** The draft was changed while it waits. */
  let changed = false;
  /** The draft, sent while it waits. */
  let going: ComposerInitialContent | null = null;
  /** Somebody wrote what stands in the box now. Not: it was put there. */
  let wrote = false;
  let press: SendPress = { detail: 0 };

  const show = (next: Partial<AskDeskView>) => {
    const now = { ...view, ...next };
    if (sameAsk(now.asked, view.asked) && now.written === view.written && now.aside === view.aside) return;
    view = now;
    for (const listener of listeners) listener();
  };
  const readWritten = () => {
    const now = editor?.serialize();
    show({ written: !now || now.isEmpty ? null : now.displayText.trim() ? "text" : "files", aside: aside !== null });
  };
  const put = (content: ComposerInitialContent | null, isDraft: boolean) => {
    editor?.setContent(content ?? EMPTY, { aside: !isDraft });
    wrote = false;
  };
  const back = (text: ComposerInitialContent) => {
    if (owner === null) { put(both(text, held(editor?.serialize() ?? null)), true); onDraft(); }
    else { aside = both(aside, text); changed = true; }
    readWritten();
  };

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    view: () => view,
    /** The chat's own draft isn't what stands in the box now. */
    owns: () => owner !== null,
    box: (): HTMLElement | null => editor?.editor?.view.dom ?? null,

    connect(next: DeskEditor, draftIsBack: () => void) { editor = next; onDraft = draftIsBack; },
    /** The box goes away. What was put aside is the chat's draft again, which its keeper has all along. */
    disconnect() {
      if (owner) {
        const now = held(editor?.serialize() ?? null);
        if (now) halves.set(owner, now); else halves.delete(owner);
      }
      editor = null; owner = null; aside = null;
    },

    put(id: string, ask: BoxAsk | null, take: TakeText) {
      known.set(id, take);
      if (ask) show({ asked: { id, ...ask } });
      else if (view.asked?.id === id) show({ asked: null });
    },
    drop(id: string) {
      known.delete(id);
      if (view.asked?.id === id) show({ asked: null });
    },

    /** Gives the box to what is open now. Called once everything of a change is there. */
    settle() {
      const next = view.asked?.id ?? null, from = owner;
      if (!editor?.editor || next === from) return;
      const now = held(editor.serialize());
      owner = next;
      if (from === null) { aside = now; changed = false; }
      else if (known.has(from)) { if (now) halves.set(from, now); else halves.delete(from); }
      else {
        halves.delete(from);
        // It is over, and nobody took these words. They stay, below the draft from before.
        if (next === null && !aside) { onDraft(); return readWritten(); }
        aside = both(aside, now);
      }
      if (next === null) { put(aside, true); aside = null; onDraft(); }
      else put(halves.get(next) ?? null, false);
      readWritten();
    },

    /** Somebody changed the box. True: it isn't the chat's. */
    typed(): boolean {
      wrote = true;
      if (view.asked || view.written) readWritten();
      return owner !== null;
    },
    /** Words that aren't finished yet, or the caret behind some. Then nothing may take the box, and no key may answer. */
    isWriting(): boolean {
      const box = editor?.editor?.view;
      return !!box && box.dom.contains(box.dom.ownerDocument.activeElement) && (box.composing || wrote && !editor!.editor!.isEmpty);
    },

    /** Every press in the window, before it does anything. */
    pressed(event: MouseEvent | KeyboardEvent) { press = { detail: event.type === "click" ? event.detail : 0 }; },
    /** Enter or Send. False: the box is the chat's. */
    submit(): boolean {
      if (owner === null || !editor) return false;
      const id = owner, now = editor.serialize();
      if (now) known.get(id)?.(now.displayText.trim(), () => {
        // By now they can be wherever the words of an answer go that is over.
        const words = held(now), files = filesOf(now), half = halves.get(id);
        if (!words) return;
        if (half) { const rest = without(half, words, files); if (rest) halves.set(id, rest); else halves.delete(id); }
        const box = held(editor?.serialize() ?? null);
        if (aside && owner !== id) aside = without(aside, words, files);
        else if (box && (owner === id || owner === null)) { put(without(box, words, files), owner === null); if (owner === null) onDraft(); }
        readWritten();
      }, press);
      return true;
    },

    /** The chat's own draft, wherever it stands. `composer` is the box as it is. */
    draft({ serialize, serializeContent, setContent, clear, followSent, sentBox, unfollowSent, takeOutSent }: DeskEditor) {
      const change = (content: ComposerInitialContent | null) => { aside = content; changed = true; readWritten(); };
      return {
        serialize: (): ComposerSerialized | null => owner === null ? serialize() : aside && serializeContent(aside),
        setContent(...[content, options]: Parameters<DeskEditor["setContent"]>) { if (owner === null) setContent(content, options); else change(content.json || content.attachments.length ? content : null); },
        clear() { if (owner === null) clear(); else change(null); },
        followSent(...from: Parameters<DeskEditor["followSent"]>) { going = owner === null ? null : aside; if (owner === null) followSent(...from); },
        /** For the box that is opened next in this chat. */
        sentBox(): ReturnType<DeskEditor["sentBox"]> { const box = sentBox(); return box && owner !== null && changed ? { ...(aside ?? EMPTY), sent: box.sent } : box; },
        unfollowSent() { going = null; unfollowSent(); },
        /** Its message went out, maybe while it waits here. */
        takeOutSent(): ReturnType<DeskEditor["takeOutSent"]> {
          if (going) {
            const words = going, now = owner === null ? held(serialize()) : aside, left = now && without(now, words, null);
            going = null;
            if (owner === null) { put(left, true); readWritten(); } else change(left);
            return { left: left && serializeContent(left) };
          }
          const out = takeOutSent();
          if (owner !== null && out && !changed) change(held(out.left));
          return out;
        },
      };
    },
    /** Words that could not be sent are the chat's again. */
    back,
    /** Half an answer to something that is gone since this chat was last on screen. */
    strays(chatId: string) {
      for (const [id, text] of halves) if (id.startsWith(`${chatId}|`) && !known.has(id)) { halves.delete(id); back(text); }
    },
  };
}
export type AskDesk = ReturnType<typeof createAskDesk>;

/** In the same chat: what asks, and the box that answers it. */
export const AskDeskContext = createContext<AskDesk | null>(null);
/** Names what asks, for as long as it is the same thing. */
export const askId = (chatId: string, kind: string, id: string) => `${chatId}|${kind}|${id}`;

const never = () => () => {}, nothing = () => NOTHING;
export const useAskDeskView = (desk: AskDesk | null): AskDeskView => useSyncExternalStore(desk?.subscribe ?? never, desk?.view ?? nothing, desk?.view ?? nothing);

/** Hands the box to what asks while it is open, and says whether a text for it is written. */
export function useBoxAsk(id: string, ask: BoxAsk | null, take: TakeText): { written: Written; desk: AskDesk | null } {
  const desk = useContext(AskDeskContext), view = useAskDeskView(desk), latest = useRef(take);
  latest.current = take;
  useLayoutEffect(() => desk?.put(id, ask, (text, taken, press) => latest.current(text, taken, press)));
  useLayoutEffect(() => () => desk?.drop(id), [desk, id]);
  return { written: view.asked?.id === id ? view.written : null, desk };
}

/** What the empty box says. */
export const boxWords = ({ asked, aside }: AskDeskView): string | undefined => asked ? aside ? `${asked.placeholder}. Your message comes back after that.` : asked.placeholder : undefined;

/** What Send does now, and whether it can. */
export const boxSend = ({ asked, written }: AskDeskView) => asked && { ...asked.send, ready: asked.send.ready && (asked.asked === "answer" || written === "text") };

/** The chat's side: the box follows what is open. Gives the chat its own draft, also while that waits. */
export function useAskDeskBox(desk: AskDesk, composer: DeskEditor & { isEmpty: boolean }, onDraft: () => void) {
  const view = useAskDeskView(desk), latest = useRef(onDraft), id = view.asked?.id, ready = !!composer.editor;
  latest.current = onDraft;
  useLayoutEffect(() => { desk.connect(composer, () => latest.current()); });
  useLayoutEffect(() => { if (ready) desk.settle(); }, [desk, id, ready]);
  useLayoutEffect(() => {
    window.addEventListener("click", desk.pressed, true);
    window.addEventListener("keydown", desk.pressed, true);
    return () => { window.removeEventListener("click", desk.pressed, true); window.removeEventListener("keydown", desk.pressed, true); desk.disconnect(); };
  }, [desk]);
  const { editor, serialize, serializeContent, setContent, clear, followSent, sentBox, unfollowSent, takeOutSent } = composer;
  const draft = useMemo(() => desk.draft({ editor, serialize, serializeContent, setContent, clear, followSent, sentBox, unfollowSent, takeOutSent }),
    [desk, editor, serialize, serializeContent, setContent, clear, followSent, sentBox, unfollowSent, takeOutSent]);
  const isEmpty = desk.owns() ? !view.aside : composer.isEmpty;
  return useMemo(() => ({ ...draft, isEmpty }), [draft, isEmpty]);
}
