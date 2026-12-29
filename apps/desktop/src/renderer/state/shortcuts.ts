// The keys a command has: what its tooltip, menu row and ⌘K row show, and
// which command a press runs. A person can change the keys (shell/shortcuts-palette.tsx);
// the main process keeps the changes and this holds a copy.
import { useEffect, useRef, useSyncExternalStore } from "react";

import {
  resolveShortcuts,
  sameShortcutKeys,
  type SavedShortcuts,
  type ShortcutPatch,
  type ShortcutState,
  type ShortcutStates,
} from "../../../shared/shortcut-changes";
import { controlKeyLimit, shortcutAnswers, shortcutAria, type ShortcutAnswer, type ShortcutPress } from "../../../shared/shortcut-keys";
import { DESIGN_SHORTCUTS, type ShortcutSlotId } from "../../../shared/shortcut-table";
import { isMacPlatform } from "../platform/mac";
import { isNativeRuntime, nativeInvoke, nativeListen } from "../platform/runtime";
import { handleLayoutKey, shortcutPressTaken } from "../shared/lib/shortcut-letter";
import { isEditableHotkeyTarget } from "../shell/editable-target";

type ShortcutEvent = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & { target?: EventTarget | null };

let states: ShortcutStates = resolveShortcuts({});
let damaged = false;
const watchers = new Set<() => void>();

function setSaved(saved: SavedShortcuts): void {
  states = resolveShortcuts(saved.changes);
  damaged = saved.damaged;
  for (const watcher of watchers) watcher();
}

function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => { watchers.delete(watcher); };
}

/** Only the Mac app can save changes: in a browser, and until they are read, the standard keys are on. */
export const shortcutsCanChange = (): boolean => isNativeRuntime() && isMacPlatform();

/** Reads the changes, and has the Mac app say when keys were pressed that would reload the page: it keeps those from the page. */
export async function loadShortcuts(): Promise<void> {
  if (!isNativeRuntime()) return;
  void nativeListen<ShortcutPress>("shortcut-pressed", ({ key, code, control, alt, shift, meta }) => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", {
      key, code, ctrlKey: control, altKey: alt, shiftKey: shift, metaKey: meta, bubbles: true, cancelable: true,
    }));
  });
  if (shortcutsCanChange()) setSaved(await nativeInvoke<SavedShortcuts>("shortcuts_get"));
}

/** Reads the file of the changes once more; true when that worked. */
export async function readShortcutsAgain(): Promise<boolean> {
  setSaved(await nativeInvoke<SavedShortcuts>("shortcuts_get", { again: true }));
  return !damaged;
}

/** Resolves once the changes are saved and on. When it rejects, nothing has changed. */
export async function saveShortcuts(patch: ShortcutPatch): Promise<void> {
  setSaved(await nativeInvoke<SavedShortcuts>("shortcuts_save", { patch }));
}

export function useShortcutStates(): ShortcutStates {
  return useSyncExternalStore(subscribe, () => states, () => states);
}

/** Whether the changes couldn't be read, and the standard keys are on for now. */
export function useShortcutsDamaged(): boolean {
  return useSyncExternalStore(subscribe, () => damaged, () => damaged);
}

const stateOf = (id: ShortcutSlotId): ShortcutState => states.get(id)!;

/** A command's keys as text, for its tooltip or menu row; undefined while it is off. */
export function shortcutText(id: ShortcutSlotId): string | undefined {
  return stateOf(id).now?.keys;
}

export function useShortcutText(id: ShortcutSlotId): string | undefined {
  const read = () => shortcutText(id);
  return useSyncExternalStore(subscribe, read, read);
}

/** A command's keys as `aria-keyshortcuts`. */
export function useShortcutAriaKeys(id: ShortcutSlotId): string | undefined {
  const keys = useShortcutText(id);
  return keys && shortcutAria(keys);
}

export const pressOf = (event: ShortcutEvent, layoutKey?: string): ShortcutPress =>
  ({ key: event.key, code: event.code, control: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey, layoutKey });

/** Presses that belong to keys a person chose. The quiet stand-ins of standard keys leave them alone, also where a text field keeps them. */
const chosenPresses = new WeakSet<object>();
/** Those of them that a text field or a terminal uses itself. */
const keptPresses = new WeakSet<object>();

/** Whether the press is for the program in a terminal: on a Mac, Control with a letter alone. Elsewhere Control is the app's only key. */
const programKeepsPress = ({ target }: ShortcutEvent, press: ShortcutPress): boolean =>
  press.control && !press.alt && !press.shift && isMacPlatform() && controlKeyLimit(press) !== null &&
  !!target && target instanceof Element && target.closest(".xterm") !== null;

function answerOf(event: ShortcutEvent, id: ShortcutSlotId, layoutKey?: string): ShortcutAnswer {
  const { now, row: { also = [], control } } = stateOf(id);
  const press = pressOf(event, layoutKey);
  if (!now) return "no";
  if (now.code) return keptPresses.has(event) ? "no" : shortcutAnswers(now, press);
  if (programKeepsPress(event, press)) return "no";
  const standard = chosenPresses.has(event) ? [now.keys] : [now.keys, ...also];
  const presses = [press];
  if (!chosenPresses.has(event) && press.control && !press.meta && (control === "everywhere" || (control === "off-mac" && !isMacPlatform()))) {
    presses.push({ ...press, control: false, meta: true });
  }
  const answers = standard.flatMap((keys) => presses.map((candidate) => shortcutAnswers({ keys }, candidate)));
  return answers.find((answer) => answer !== "no") ?? "no";
}

/** Whether the press is this command's. Standard keys with Option and a letter
 * depend on the keyboard layout: they need `handleShortcut`. */
export function isShortcut(event: ShortcutEvent, id: ShortcutSlotId): boolean {
  return answerOf(event, id) === "yes";
}

/** Runs a command. False when it had nothing to do, which leaves the press to others. */
export type ShortcutRun = (event: KeyboardEvent) => unknown;

/** Runs `run` and claims the press when it is this command's and nothing else
 * took it. False also while the keyboard layout still has to tell, so a listener
 * may stop the press only on true. */
export function handleShortcut(event: KeyboardEvent, id: ShortcutSlotId, run: ShortcutRun, signal?: AbortSignal): boolean {
  const answer = answerOf(event, id);
  if (answer === "layout") {
    handleLayoutKey(event, (key) => answerOf(event, id, key) === "yes", () => run(event), signal);
    return false;
  }
  if (answer === "no" || shortcutPressTaken(event) || event.isComposing || signal?.aborted || run(event) === false) return false;
  event.preventDefault();
  return true;
}

export interface ShortcutOptions {
  /** Asked on every press, also whether the person chose the keys. */
  when?: (event: KeyboardEvent, chosen: boolean) => boolean;
  /** Its standard keys come before an editor or a terminal gets the press. The person's own keys always do. */
  capture?: boolean;
  /** A held key runs it once. */
  once?: boolean;
}

interface ShortcutListener extends ShortcutOptions {
  id: ShortcutSlotId;
  run: ShortcutRun;
}
const listeners = new Set<ShortcutListener>();

/** Runs `run` on the command's keys, whichever they are now. */
export function onShortcut(id: ShortcutSlotId, run: ShortcutRun, options: ShortcutOptions = {}): () => void {
  const { when, capture = false, once = false } = options;
  const { menu } = stateOf(id).row;
  const listener: ShortcutListener = { ...options, id, run };
  const controller = new AbortController();
  const onStandardKeys = (event: KeyboardEvent) => {
    if (stateOf(id).now?.code || (once && event.repeat) || when?.(event, false) === false) return;
    if (handleShortcut(event, id, run, controller.signal) && capture) event.stopPropagation();
  };
  listeners.add(listener);
  if (!menu) window.addEventListener("keydown", onStandardKeys, capture);
  return () => {
    controller.abort();
    listeners.delete(listener);
    if (!menu) window.removeEventListener("keydown", onStandardKeys, capture);
  };
}

export function useShortcut(
  id: ShortcutSlotId,
  run: ShortcutRun,
  { enabled = true, when, capture, once }: ShortcutOptions & { enabled?: boolean } = {},
): void {
  const latest = useRef({ run, when });
  useEffect(() => {
    latest.current = { run, when };
  });
  useEffect(() => {
    if (!enabled) return;
    return onShortcut(id, (event) => latest.current.run(event), {
      when: (event, chosen) => latest.current.when?.(event, chosen) !== false,
      capture,
      once,
    });
  }, [id, enabled, capture, once]);
}

/** Sees every key before anything else in the window; true takes it. */
export type KeyReader = (event: KeyboardEvent) => boolean;
const readers: KeyReader[] = [];

/** While a list is asking for keys, a press is its answer and runs nothing. */
export function readKeysFirst(reader: KeyReader): () => void {
  readers.push(reader);
  return () => { readers.splice(readers.lastIndexOf(reader), 1); };
}

const DESIGN = "[data-design-workspace-surface]";
/** The parts of the window whose own keys win while they have the keyboard. A
 * find bar inside a terminal comes first: there it is a text field. */
const PLACES = {
  "find-bar": "[data-find-bar]",
  terminal: "[data-terminal-session], [data-terminal-id]",
  composer: "[data-composer-ask], [data-dispatcher-composer], [data-model-picker]",
};
/** Not every terminal can be cleared, and one that a chat runs in leaves ⌘W and ⌘T to its tabs. */
export const CLEARABLE_TERMINAL = "[data-clearable-terminal]";
const DESIGN_PLACES = `${DESIGN}, [data-design-popover], [data-design-directory-workspace]`;

const focused = ({ target }: KeyboardEvent): Element | null => (target instanceof Element && target !== document.body ? target : null);

/** What has the keyboard. With nothing focused it is still with the Design tab when that is on screen; tabs that aren't stay mounted. */
const keyboardOwner = (event: KeyboardEvent): Element | undefined =>
  focused(event) ?? [...document.querySelectorAll(DESIGN)].find((surface) => !surface.closest("[inert]"));

const designKeepsPress = (owner: Element, press: ShortcutPress, chosen: string): boolean =>
  owner.closest(DESIGN_PLACES) !== null && DESIGN_SHORTCUTS.some(({ keys, newTab }) =>
    (!newTab || document.querySelector("[data-design-new-tab]")) && (keys === chosen || shortcutAnswers({ keys }, press) === "yes"));

/** Whether a terminal or a text field uses this Control key itself. */
function controlKeyKept(owner: Element, press: ShortcutPress): boolean {
  const limit = controlKeyLimit(press);
  return !!limit && (owner.closest(".xterm, [data-vim-keys]") !== null || (limit === "text" && isEditableHotkeyTarget(owner)));
}

function runChosenKeys(event: KeyboardEvent): void {
  if (event.isComposing) return;
  const press = pressOf(event);
  const chosen = [...states.values()].filter(({ now }) => now?.code && shortcutAnswers(now, press) === "yes");
  if (!chosen.length) return;
  chosenPresses.add(event);
  const owner = keyboardOwner(event);
  const place = owner && Object.entries(PLACES).find(([, selector]) => owner.closest(selector))?.[0];
  const isHere = ({ row }: ShortcutState) => row.id === "clear-terminal"
    ? !!owner?.closest(CLEARABLE_TERMINAL)
    : !!row.place && row.place === place;
  // Standard keys have listeners of their own. Which of them are the same is for the list to say: it would have asked.
  const standard = [...states.values()].filter((state) =>
    state.now && !state.now.code && chosen.some(({ now }) => sameShortcutKeys(now!, state, state.now!)));
  if (standard.some(isHere)) return;
  if (owner && controlKeyKept(owner, press)) {
    keptPresses.add(event);
    return;
  }
  // The composer's keys also work while nothing has the keyboard.
  const composerToo = !focused(event) && !standard.some(({ row }) => !row.place);
  const elsewhere = [...chosen.filter(({ row }) => !row.place), ...chosen.filter(({ row }) => composerToo && row.place === "composer")]
    .filter(({ now }) => !owner || !designKeepsPress(owner, press, now!.keys));
  const runs = ({ id }: ShortcutState) => [...listeners].reverse().some((listener) => listener.id === id &&
    listener.when?.(event, true) !== false && ((listener.once && event.repeat) || listener.run(event) !== false));
  if (![...chosen.filter(isHere), ...elsewhere].some(runs)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

// Listeners of one target run in the order they were added, so this module's
// come first: they are added on import, before any hook mounts.
if (typeof window !== "undefined") {
  // A press that was an answer stays one while it is held, also when it ended the question.
  let answered: string | null = null;
  const read = (event: KeyboardEvent) => {
    const held = event.repeat && event.code === answered;
    const taken = held || !!readers.at(-1)?.(event);
    if (event.type === "keydown") answered = taken ? event.code : null;
    else if (event.code === answered) answered = null;
    if (!taken) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  };
  window.addEventListener("keydown", (event) => { if (!read(event)) runChosenKeys(event); }, true);
  window.addEventListener("keyup", read, true);
  // The Mac app hands the window ⌃R for terminals and editors. Where none of them used it, it must not reload the page.
  window.addEventListener("keydown", (event) => {
    if (shortcutsCanChange() && shortcutAnswers({ keys: "⌃R" }, pressOf(event)) === "yes") event.preventDefault();
  });
}
