// The keys a command has: what its tooltip, menu row and ⌘K row show, and
// which command a press runs. A person can change the keys (shell/shortcuts-palette.tsx);
// the main process keeps the changes and this holds a copy.
import { useEffect, useRef, useSyncExternalStore } from "react";

import {
  resolveShortcuts,
  type ShortcutChanges,
  type ShortcutPatch,
  type ShortcutState,
  type ShortcutStates,
} from "../../../shared/shortcut-changes";
import { controlKeyLimit, shortcutAnswers, shortcutAria, type ShortcutAnswer, type ShortcutPress } from "../../../shared/shortcut-keys";
import { DESIGN_SHORTCUTS, SHORTCUT_CATEGORIES, type ShortcutDef, type ShortcutId } from "../../../shared/shortcut-table";
import { isMacPlatform } from "../platform/mac";
import { isNativeRuntime, nativeInvoke } from "../platform/runtime";
import { handleLayoutKey, shortcutPressTaken } from "../shared/lib/shortcut-letter";
import { isEditableHotkeyTarget } from "../shell/editable-target";

type ShortcutEvent = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

let states: ShortcutStates = resolveShortcuts({});
const watchers = new Set<() => void>();

function setChanges(changes: ShortcutChanges): void {
  states = resolveShortcuts(changes);
  for (const watcher of watchers) watcher();
}

function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => { watchers.delete(watcher); };
}

/** Only the Mac app can save changes: in a browser, and until they are read, the standard keys are on. */
export const shortcutsCanChange = (): boolean => isNativeRuntime() && isMacPlatform();

export async function loadShortcuts(): Promise<void> {
  if (shortcutsCanChange()) setChanges(await nativeInvoke<ShortcutChanges>("shortcuts_get"));
}

/** Resolves once the changes are saved and on. When it rejects, nothing has changed. */
export async function saveShortcuts(patch: ShortcutPatch): Promise<void> {
  setChanges(await nativeInvoke<ShortcutChanges>("shortcuts_save", { patch }));
}

export function useShortcutStates(): ShortcutStates {
  return useSyncExternalStore(subscribe, () => states, () => states);
}

const stateOf = (id: ShortcutId): ShortcutState => states.get(id)!;

/** A command's keys as text, for its tooltip or menu row; undefined while it is off. */
export function shortcutText(id: ShortcutId): string | undefined {
  return stateOf(id).now?.keys;
}

export function useShortcutText(id: ShortcutId): string | undefined {
  const read = () => shortcutText(id);
  return useSyncExternalStore(subscribe, read, read);
}

/** A command's keys as `aria-keyshortcuts`. */
export function useShortcutAriaKeys(id: ShortcutId): string | undefined {
  const keys = useShortcutText(id);
  return keys && shortcutAria(keys);
}

export const pressOf = (event: ShortcutEvent, layoutKey?: string): ShortcutPress =>
  ({ key: event.key, code: event.code, control: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey, layoutKey });

/** Presses that belong to keys a person chose. The quiet stand-ins of standard keys leave them alone, also where a text field keeps them. */
const chosenPresses = new WeakSet<object>();

function answerOf(event: ShortcutEvent, id: ShortcutId, layoutKey?: string): ShortcutAnswer {
  const { now, row: { also = [], control } } = stateOf(id);
  const press = pressOf(event, layoutKey);
  if (!now) return "no";
  if (now.code) return shortcutAnswers(now, press);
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
export function isShortcut(event: ShortcutEvent, id: ShortcutId): boolean {
  return answerOf(event, id) === "yes";
}

/** Claims the press and runs `action` when it is this command's and nothing else
 * took it. False also while the keyboard layout still has to tell, so a listener
 * may stop the press only on true. */
export function handleShortcut(event: KeyboardEvent, id: ShortcutId, action: () => void, signal?: AbortSignal): boolean {
  const answer = answerOf(event, id);
  if (answer === "layout") {
    handleLayoutKey(event, (key) => answerOf(event, id, key) === "yes", action, signal);
    return false;
  }
  if (answer === "no" || shortcutPressTaken(event) || event.isComposing || signal?.aborted) return false;
  event.preventDefault();
  action();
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
  id: ShortcutId;
  run: (event: KeyboardEvent) => void;
}
const listeners = new Set<ShortcutListener>();

/** Runs `run` on the command's keys, whichever they are now. */
export function onShortcut(id: ShortcutId, run: (event: KeyboardEvent) => void, options: ShortcutOptions = {}): () => void {
  const { when, capture = false, once = false } = options;
  const { menu } = stateOf(id).row;
  const listener: ShortcutListener = { ...options, id, run };
  const controller = new AbortController();
  const onStandardKeys = (event: KeyboardEvent) => {
    if (stateOf(id).now?.code || (once && event.repeat) || when?.(event, false) === false) return;
    if (handleShortcut(event, id, () => run(event), controller.signal) && capture) event.stopPropagation();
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
  id: ShortcutId,
  run: (event: KeyboardEvent) => void,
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

const placeRows = (place: ShortcutDef["place"]) => SHORTCUT_CATEGORIES.flatMap(({ shortcuts }) => shortcuts.filter((row) => row.place === place));
const DESIGN = "[data-design-workspace-surface]";
const PLACES: readonly { selector: string; keys: () => readonly string[] }[] = [
  { selector: "[data-terminal-session], [data-terminal-id]", keys: () => placeRows("terminal").filter(({ id }) => id !== "clear-terminal").flatMap((row) => row.keys) },
  // Not every terminal can be cleared, and one that a chat runs in leaves ⌘W and ⌘T to its tabs.
  { selector: "[data-clearable-terminal]", keys: () => stateOf("clear-terminal").row.keys },
  { selector: "[data-composer-ask], [data-dispatcher-composer]", keys: () => placeRows("composer").flatMap((row) => row.keys) },
  {
    selector: `${DESIGN}, [data-design-popover], [data-design-directory-workspace]`,
    keys: () => DESIGN_SHORTCUTS.filter(({ newTab }) => !newTab || document.querySelector("[data-design-new-tab]")).map(({ keys }) => keys),
  },
];
/** Whether the part of the window that has the keyboard keeps these keys for itself. */
function placeKeepsPress(event: KeyboardEvent, chosen: string): boolean {
  // Nothing has the keyboard: it is still with the Design tab when that is on screen. Tabs that aren't stay mounted.
  const target = event.target instanceof Element && event.target !== document.body
    ? event.target
    : [...document.querySelectorAll(DESIGN)].find((surface) => !surface.closest("[inert]"));
  if (!target) return false;
  const press = pressOf(event);
  if (PLACES.some(({ selector, keys }) => target.closest(selector) && keys().some((own) => own === chosen || shortcutAnswers({ keys: own }, press) === "yes"))) return true;
  const limit = controlKeyLimit(press);
  return !!limit && (target.closest(".xterm, [data-vim-keys]") !== null || (limit === "text" && isEditableHotkeyTarget(target)));
}

function runChosenKeys(event: KeyboardEvent): void {
  if (event.isComposing) return;
  const press = pressOf(event);
  const state = [...states.values()].find(({ now }) => now?.code && shortcutAnswers(now, press) === "yes");
  if (!state) return;
  chosenPresses.add(event);
  if (placeKeepsPress(event, state.now!.keys)) return;
  const listener = [...listeners].reverse().find((candidate) => candidate.id === state.id && candidate.when?.(event, true) !== false);
  if (!listener) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (!(listener.once && event.repeat)) listener.run(event);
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
}
