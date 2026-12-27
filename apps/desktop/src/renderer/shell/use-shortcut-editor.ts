// Changing a shortcut in the ⌥⌘/ list: one row waits for keys at a time, and
// nothing is saved until the pressed keys are free or the person chose Replace.
import { useCallback, useEffect, useRef, useState } from "react";

import { sameShortcutKeys, type ShortcutChange, type ShortcutPatch, type ShortcutState } from "../../../shared/shortcut-changes";
import { shortcutProblem } from "../../../shared/shortcut-rules";
import { pressedShortcut, shortcutWords, writeShortcut, type ShortcutKeys, type ShortcutPress } from "../../../shared/shortcut-keys";
import { nativeInvoke } from "../platform/runtime";
import { readLayoutKey } from "../shared/lib/shortcut-letter";
import { pressOf, readKeysFirst, saveShortcuts, useShortcutStates } from "../state/shortcuts";
import { lostText, shortcutName, shortcutOwner, takenText } from "./shortcut-check";

export interface ShortcutWait {
  id: string;
  /** The modifiers that are down now. */
  held: string;
  /** Pressed, but not saved: `text` says why. */
  asked?: { keys: ShortcutKeys; text: string; owner?: ShortcutState };
}

/** What happened last, under the list. With an Undo it stays until the next change is saved. */
export interface ShortcutNote {
  tone: "neutral" | "error";
  text: string;
  undo?: ShortcutPatch;
}

const MODIFIERS = new Set(["Meta", "Control", "Alt", "Shift", "AltGraph", "CapsLock", "Fn", "FnLock", "OS"]);
/** On the buttons of an open question these are the buttons' own. */
const BUTTON_KEYS = new Set(["Tab", "Enter", " "]);

/** The change that gives a row these keys: none when they are its standard ones. */
const changeTo = (state: ShortcutState, keys: ShortcutKeys): ShortcutChange | null => (sameShortcutKeys(keys, state) ? null : keys);
const keepUndo = (note: ShortcutNote | null) => (note?.undo ? note : null);
const turnedOff = ({ change }: ShortcutState): ShortcutChange => ({ ...change, off: true });

export function useShortcutEditor({ onStop }: { onStop: () => void }) {
  const states = useShortcutStates();
  const [wait, setWait] = useState<ShortcutWait | null>(null);
  const [note, setNote] = useState<ShortcutNote | null>(null);
  const [said, setSaid] = useState("");
  const latest = useRef({ states, wait, onStop });
  useEffect(() => {
    latest.current = { states, wait, onStop };
  });

  /** Ends the wait, and gives the keyboard back unless something else has it; true when there was one. */
  const stop = useCallback((keyboard: "back" | "gone" = "back"): boolean => {
    if (!latest.current.wait) return false;
    latest.current.wait = null;
    setWait(null);
    if (keyboard === "back") latest.current.onStop();
    return true;
  }, []);

  const save = useCallback(async (patch: ShortcutPatch, spoken: string, next: ShortcutNote | null = null) => {
    try {
      await saveShortcuts(patch);
      setNote(next);
      setSaid([spoken, next?.text].filter(Boolean).join(" "));
    } catch {
      const text = `Couldn't save the ${Object.keys(patch).length > 1 ? "shortcuts" : "shortcut"}.`;
      setNote((note) => ({ tone: "error", text, undo: note?.undo === patch ? patch : undefined }));
      setSaid(text);
    }
    if (!stop()) latest.current.onStop();
  }, [stop]);

  const start = useCallback((id: string) => {
    const next = { id, held: "" };
    latest.current.wait = next;
    setWait(next);
    setNote(keepUndo);
    setSaid("");
  }, []);

  const turnOff = useCallback((id: string) => {
    const state = latest.current.states.get(id)!;
    const keys = state.row.keys.length > 1 && state.now ? `, ${shortcutWords(state.now.keys)}` : "";
    void save({ [id]: turnedOff(state) }, `${shortcutName(state.row)}${keys}, off`);
  }, [save]);

  /** Gives a row these keys, or asks first when another one has them. */
  const give = useCallback((id: string, keys: ShortcutKeys) => {
    const { states } = latest.current;
    const state = states.get(id)!, owner = shortcutOwner(id, keys, states);
    if (owner) {
      const next = { id, held: "", asked: { keys, text: takenText(owner), owner } };
      latest.current.wait = next;
      setWait(next);
      setNote(keepUndo);
      return;
    }
    void save({ [id]: changeTo(state, keys) }, `${shortcutName(state.row)} is now ${shortcutWords(keys.keys)}.`);
  }, [save]);

  const reset = useCallback((id: string) => give(id, { keys: latest.current.states.get(id)!.standard }), [give]);

  const turnOn = useCallback((id: string) => {
    const { change, standard } = latest.current.states.get(id)!;
    give(id, change?.keys ? { keys: change.keys, code: change.code } : { keys: standard });
  }, [give]);

  const replace = useCallback(() => {
    const { states, wait } = latest.current;
    if (!wait?.asked?.owner) return;
    const { keys, owner } = wait.asked, state = states.get(wait.id)!;
    void save(
      { [state.id]: changeTo(state, keys), [owner.id]: turnedOff(owner) },
      `${shortcutName(state.row)} is now ${shortcutWords(keys.keys)}.`,
      { tone: "neutral", text: lostText(owner), undo: { [state.id]: state.change, [owner.id]: owner.change } },
    );
  }, [save]);

  /** `count` rows go back to their standard keys. Nothing to ask: together those never clash. */
  const resetAll = useCallback((count: number) => {
    const changes = [...latest.current.states.values()].filter(({ change }) => change);
    void save(Object.fromEntries(changes.map(({ id }) => [id, null])), "", {
      tone: "neutral",
      text: `${count} ${count === 1 ? "shortcut" : "shortcuts"} reset`,
      undo: Object.fromEntries(changes.map(({ id, change }) => [id, change])),
    });
  }, [save]);

  const undo = useCallback((patch: ShortcutPatch) => void save(patch, "Undone."), [save]);

  const waitingId = wait?.id;
  useEffect(() => {
    if (!waitingId) return;
    let open = true;
    let last = 0;
    const press = async (pressed: ShortcutPress) => {
      const turn = ++last;
      const layoutKey = await readLayoutKey(pressed.code);
      const { states, wait } = latest.current;
      if (!open || turn !== last || !wait) return;
      const keys = pressedShortcut({ ...pressed, layoutKey }), state = states.get(waitingId)!;
      if (!keys) return;
      if (keys.keys === "⌫") return turnOff(waitingId);
      if (state.now && sameShortcutKeys(keys, state, state.now)) return void stop();
      const text = shortcutProblem(keys, pressed, state.row.place);
      if (text) {
        const next = { id: waitingId, held: "", asked: { keys, text } };
        latest.current.wait = next;
        setWait(next);
      } else give(waitingId, keys);
    };
    const hold = (event: KeyboardEvent) => {
      const down = writeShortcut({ ...pressOf(event), key: "" });
      setWait((current) => {
        if (!current) return current;
        // Letting go of keys that were just asked about shows nothing new.
        const held = event.type === "keyup" && !current.held ? "" : down;
        return held === current.held ? current : { ...current, held };
      });
    };
    const release = readKeysFirst((event) => {
      if (event.type === "keyup") {
        hold(event);
        return MODIFIERS.has(event.key);
      }
      if (event.isComposing || event.keyCode === 229) return false;
      const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
      if (plain && latest.current.wait?.asked && BUTTON_KEYS.has(event.key) &&
        (event.key === "Tab" || (event.target instanceof Element && event.target.closest("button")))) return false;
      if (event.key === "Escape" || (plain && event.key === "Tab")) stop();
      else if (MODIFIERS.has(event.key)) hold(event);
      else if (!event.repeat) void press(pressOf(event));
      return true;
    });
    // The menu bar lets go of its keys, and main passes on the ones it swallows.
    void nativeInvoke("shortcuts_record", { on: true }).catch(() => {});
    const onBlur = () => stop();
    window.addEventListener("blur", onBlur);
    // A dialog that opened over the list has the keyboard now.
    const onFocus = ({ target }: FocusEvent) => {
      if (target instanceof Element && !target.closest("[data-shortcut-waiting]")) stop("gone");
    };
    document.addEventListener("focusin", onFocus);
    return () => {
      open = false;
      release();
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("focusin", onFocus);
      void nativeInvoke("shortcuts_record", { on: false }).catch(() => {});
    };
  }, [waitingId, give, stop, turnOff]);

  return { states, wait, note, said, start, stop, turnOff, turnOn, reset, resetAll, replace, undo };
}
