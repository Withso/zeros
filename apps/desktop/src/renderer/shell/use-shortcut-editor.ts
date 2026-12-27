// Changing a shortcut in the ⌥⌘/ list: one row waits for keys at a time, and
// nothing is saved until the pressed keys are free or the person chose Replace.
import { useCallback, useEffect, useRef, useState } from "react";

import { sameShortcutKeys, type ShortcutChange, type ShortcutPatch, type ShortcutState } from "../../../shared/shortcut-changes";
import { shortcutProblem } from "../../../shared/shortcut-rules";
import { pressedShortcut, shortcutWords, writeShortcut, type ShortcutKeys, type ShortcutPress } from "../../../shared/shortcut-keys";
import { nativeInvoke } from "../platform/runtime";
import { readLayoutKey } from "../shared/lib/shortcut-letter";
import { pressOf, readKeysFirst, readShortcutsAgain, saveShortcuts, useShortcutsDamaged, useShortcutStates } from "../state/shortcuts";
import { lostText, shortcutName, shortcutOwner, takenText } from "./shortcut-check";

/** Pressed, but not saved: `text` says why. Without `keys` only modifiers came through. */
interface ShortcutQuestion {
  text: string;
  keys?: ShortcutKeys;
  owner?: ShortcutState;
}

export interface ShortcutWait {
  id: string;
  /** The modifiers that are down now. */
  held: string;
  asked?: ShortcutQuestion;
}

/** What happened last, under the list. With an Undo it stays until the next change is saved, or can't be. */
export interface ShortcutNote {
  tone: "neutral" | "error";
  text: string;
  undo?: ShortcutPatch;
  /** Offers the settings of the Mac. */
  settings?: true;
}

const MODIFIERS = new Set(["Meta", "Control", "Alt", "Shift", "AltGraph", "CapsLock", "Fn", "FnLock", "OS"]);
/** On the buttons of an open question these are the buttons' own. */
const BUTTON_KEYS = new Set(["Tab", "Enter", " "]);

/** The change that gives a row these keys: none when they are its standard ones. */
const changeTo = (state: ShortcutState, keys: ShortcutKeys): ShortcutChange | null => (sameShortcutKeys(keys, state) ? null : keys);
const keepUndo = (note: ShortcutNote | null) => (note?.undo ? note : null);
const turnedOff = ({ change }: ShortcutState): ShortcutChange => ({ ...change, off: true });

export function useShortcutEditor({ onStop }: { onStop: () => void }) {
  const states = useShortcutStates(), damaged = useShortcutsDamaged();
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

  const say = useCallback((text: string, next: ShortcutNote | null) => {
    setNote((note) => (next && keepUndo(note)) || next);
    setSaid(text);
  }, []);

  const save = useCallback(async (patch: ShortcutPatch, spoken: string, next: ShortcutNote | null = null) => {
    try {
      await saveShortcuts(patch);
      setNote(next);
      setSaid([spoken, next?.text].filter(Boolean).join(" "));
    } catch {
      const text = `Couldn't save the ${Object.keys(patch).length === 1 ? "shortcut" : "shortcuts"}.`;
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

  /** The row that waits says why the pressed keys aren't saved, and goes on waiting. */
  const ask = useCallback((id: string, asked: ShortcutQuestion) => {
    const next = { id, held: "", asked };
    latest.current.wait = next;
    setWait(next);
    setNote(keepUndo);
  }, []);

  /** Gives a row these keys, or asks first when another one has them. */
  const give = useCallback((id: string, keys: ShortcutKeys) => {
    const { states } = latest.current;
    const state = states.get(id)!, owner = shortcutOwner(id, keys, states);
    if (owner) ask(id, { keys, text: takenText(owner), owner });
    else void save({ [id]: changeTo(state, keys) }, `${shortcutName(state.row)} is now ${shortcutWords(keys.keys)}.`);
  }, [ask, save]);

  const reset = useCallback((id: string) => give(id, { keys: latest.current.states.get(id)!.standard }), [give]);

  const turnOn = useCallback((id: string) => {
    const { change, standard } = latest.current.states.get(id)!;
    give(id, change?.keys ? { keys: change.keys, code: change.code } : { keys: standard });
  }, [give]);

  const replace = useCallback(() => {
    const { states, wait } = latest.current;
    const { keys, owner } = wait?.asked ?? {};
    if (!wait || !keys || !owner) return;
    const state = states.get(wait.id)!;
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

  /** Reads the damaged file again; true when that worked. */
  const tryAgain = useCallback(async (): Promise<boolean> => {
    say("", null);
    const read = await readShortcutsAgain().catch(() => false);
    const text = read ? "Your shortcuts can be read again." : "They still couldn't be read.";
    say(text, read ? null : { tone: "error", text });
    latest.current.onStop();
    return read;
  }, [say]);

  /** Saves that nothing is changed, which keeps the damaged file beside the new one. One that was repaired stays. */
  const startOver = useCallback(async () => {
    if (!await tryAgain()) await save({}, "", { tone: "neutral", text: "Started over. The old file was kept." });
  }, [save, tryAgain]);

  const openSettings = useCallback(async () => {
    const text = "Couldn't open System Settings.";
    await nativeInvoke("shortcuts_open_settings").catch(() => say(text, { tone: "error", text }));
  }, [say]);

  const waitingId = wait?.id;
  useEffect(() => {
    if (!waitingId) return;
    let open = true;
    let last = 0;
    // The modifiers that went down last, without another key; null once one came.
    let alone: string | null = "";
    const onlyText = (only: string) => `Zeros got only ${only}. macOS or another app may use the rest.`;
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
      if (text) ask(waitingId, { keys, text });
      else give(waitingId, keys);
    };
    const hold = (event: KeyboardEvent) => {
      const down = writeShortcut({ ...pressOf(event), key: "" });
      if (alone !== null && event.type === "keydown") alone = down;
      if (!down) {
        const only = alone;
        alone = "";
        // Not over an open question: its keys can still replace the others.
        if (only && !latest.current.wait?.asked?.owner) {
          return ask(waitingId, { text: onlyText(only) });
        }
      }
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
      if (!MODIFIERS.has(event.key)) alone = null;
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
    const onBlur = () => {
      stop();
      // Keys that open something else, such as Spotlight, take the window with them.
      if (alone) say(onlyText(alone), { tone: "neutral", text: onlyText(alone), settings: true });
    };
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
  }, [waitingId, ask, give, say, stop, turnOff]);

  return { states, damaged, wait, note, said, start, stop, turnOff, turnOn, reset, resetAll, replace, undo, tryAgain, startOver, openSettings };
}
