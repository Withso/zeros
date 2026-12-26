import type { Input } from "electron";
import { shortcutAnswers, type ShortcutPress } from "../shared/shortcut-keys";
import { shortcutById } from "../shared/shortcut-table";

type Key = Pick<Input, "type" | "key" | "code" | "meta" | "control" | "alt" | "shift" | "isAutoRepeat">;
const SIDE_COMMANDS = ["toggle-sidebar", "toggle-right-panel", "toggle-both-sides"] as const;
export type SideCommand = (typeof SIDE_COMMANDS)[number];

/** The keys that show and hide Zeros' sides (Control in place of Command elsewhere). Only the press counts:
 *  while a key is held, its repeats would open and close a side again and again. */
export function sideKey(input: Key, platform: NodeJS.Platform = process.platform): { command: SideCommand; held: boolean } | null {
  if (input.type !== "keyDown") return null;
  const press = platform === "darwin" ? input : { ...input, meta: input.control, control: input.meta };
  const command = SIDE_COMMANDS.find((id) => shortcutById(id).keys.some((keys) => answers(keys, press)));
  return command ? { command, held: input.isAutoRepeat } : null;
}

/** The main process can't read the keyboard layout, so a letter Option hides goes by its place on the keyboard. */
function answers(keys: string, press: ShortcutPress): boolean {
  const answer = shortcutAnswers(keys, press);
  return answer === "layout"
    ? shortcutAnswers(keys, { ...press, layoutKey: press.code.replace(/^Key/, "") }) === "yes"
    : answer === "yes";
}
