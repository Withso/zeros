import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { isShortcut } from "../../state/shortcuts";

export type TerminalHotkey =
  | { kind: "focus" }
  | { kind: "toggle-panel" }
  | { kind: "close" }
  | { kind: "new" }
  | { kind: "select"; index: number };

type TerminalHotkeyEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing"
>;

const SESSION_SELECTOR = "[data-terminal-session]";
const PANEL_TAB_SELECTOR = "[data-terminal-id]";

/** The workbench terminal (bottom panel or tab) that owns keyboard focus, by
 * session or panel tab id. Conversation terminal agents are not workbench
 * terminals, so ⌘W and ⌘T keep their tab meanings there. A find bar over a
 * terminal is a text field with its own ⌘W, not the terminal. */
export function workbenchTerminalTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element) || target.closest("[data-find-bar]")) return null;
  const session = target.closest<HTMLElement>(SESSION_SELECTOR);
  if (session) return session.dataset.terminalSession || null;
  return target.closest<HTMLElement>(PANEL_TAB_SELECTOR)?.dataset.terminalId || null;
}

/** Dialogs and menus keep their keys. */
export function terminalKeysAllowed(event: Pick<KeyboardEvent, "target">): boolean {
  return !(event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'));
}

/** ⇧⌘1–9 panel tab, and, only inside a terminal, ⌘W close and ⌘T new. ⌘W and ⌘T match exactly as the workspace-tab and new-chat
 * handlers they take over from, so one of the two always owns the key. */
export function resolveTerminalHotkey(
  event: TerminalHotkeyEvent,
  inTerminal: boolean,
): TerminalHotkey | null {
  if (event.isComposing) return null;
  if (!event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.shiftKey) {
    return /^Digit[1-9]$/.test(event.code)
      ? { kind: "select", index: Number(event.code.slice(-1)) - 1 }
      : null;
  }
  if (!inTerminal) return null;
  if (event.code === "KeyW") return { kind: "close" };
  if (matchesShortcutLetter(event, "t")) return { kind: "new" };
  return null;
}

/** Command only: Control+K is the shell's "delete to the end of the line". */
export function matchesClearTerminalHotkey(
  event: TerminalHotkeyEvent & Pick<KeyboardEvent, "repeat">,
): boolean {
  return !event.repeat && !event.isComposing && isShortcut(event, "clear-terminal");
}

/** The focused terminal takes this key, so the command palette leaves it. */
export function clearsFocusedTerminal(event: KeyboardEvent): boolean {
  return (
    matchesClearTerminalHotkey(event) &&
    event.target instanceof Element &&
    event.target.closest("[data-clearable-terminal]") !== null
  );
}

/** Ids of the bottom panel's tabs in strip order: Setup, Run, then shells. */
export function terminalPanelStripIds({
  setupId,
  runIds,
  runAddId,
  shellIds,
  docked,
}: {
  setupId: string;
  runIds: readonly string[];
  runAddId: string | null;
  shellIds: readonly string[];
  docked: ReadonlySet<string | undefined>;
}): string[] {
  return [setupId, ...runIds, ...(runAddId ? [runAddId] : []), ...shellIds].filter((id) =>
    docked.has(id),
  );
}

/** Focus the shown terminal in `container` once React has committed and the
 * surface has laid out, else the selected tab in `fallback` (Setup and Run have
 * no shell to type in). Getters, because a revealed body may mount meanwhile.
 * Stands down if the person moved focus in between. */
export function focusTerminalSurface(
  container: () => HTMLElement | null,
  fallback: () => HTMLElement | null = () => null,
): void {
  const origin = document.activeElement;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active !== origin && active !== document.body && active?.isConnected) return;
      const input = container()?.querySelector<HTMLElement>(
        `${SESSION_SELECTOR}:not([inert]) .xterm-helper-textarea`,
      );
      const target =
        input ?? fallback()?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (target && !target.closest("[inert]")) target.focus();
    }),
  );
}
