import type { Input } from "electron";
import type { ShortcutStates } from "../shared/shortcut-changes";
import { controlKeyLimit, isLatinLetter, shortcutAnswers } from "../shared/shortcut-keys";
import { shortcutStates } from "./shortcuts-store";

type Key = Pick<Input, "type" | "key" | "code" | "meta" | "control" | "alt" | "shift" | "isAutoRepeat">;
const SIDE_COMMANDS = ["toggle-sidebar", "toggle-right-panel", "toggle-both-sides", "search-text"] as const;
export type SideCommand = (typeof SIDE_COMMANDS)[number];

/** The main process can't read the keyboard layout, so a press that types no Latin letter goes by its place on the keyboard. */
export const inputPress = <K extends Pick<Input, "key" | "code">>(input: K) =>
  ({ ...input, layoutKey: isLatinLetter(input.key) ? input.key : input.code.replace(/^Key/, "") });

/** The keys that show and hide Zeros' sides, and the one that searches the files (standard ones with Control in place of
 *  Command elsewhere). Only the press counts: while a key is held, its repeats would open and close a side again and
 *  again. `inMenuBar`: the menu bar runs the key where the window doesn't see it. */
export function sideKey(
  input: Key,
  platform: NodeJS.Platform = process.platform,
  states: ShortcutStates = shortcutStates(),
): { command: SideCommand; held: boolean; inMenuBar: boolean } | null {
  if (input.type !== "keyDown") return null;
  const press = inputPress(input);
  const elsewhere = { ...press, meta: input.control, control: input.meta };
  const command = SIDE_COMMANDS.find((id) => {
    const { now } = states.get(id)!;
    // Only the window knows whether a text field or a terminal keeps such a press.
    if (now?.code && controlKeyLimit(press)) return false;
    return now && shortcutAnswers(now, now.code || platform === "darwin" ? press : elsewhere) === "yes";
  });
  return command ? { command, held: input.isAutoRepeat, inMenuBar: command !== "search-text" && (!states.get(command)!.now!.code || input.meta) } : null;
}
