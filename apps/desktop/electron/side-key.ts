import type { Input } from "electron";

type Key = Pick<Input, "type" | "key" | "code" | "meta" | "control" | "alt" | "shift" | "isAutoRepeat">;
export type SideCommand = "toggle-sidebar" | "toggle-right-panel" | "toggle-both-sides";

/** The keys that show and hide Zeros' sides: ⌘B the sidebar, ⌥⌘B the right panel, ⌘. both (Ctrl elsewhere). Only the
 *  press counts: while a key is held, its repeats would open and close a side again and again. */
export function sideKey(input: Key, platform: NodeJS.Platform = process.platform): { command: SideCommand; held: boolean } | null {
  const [primary, other] = platform === "darwin" ? [input.meta, input.control] : [input.control, input.meta];
  if (input.type !== "keyDown" || !primary || other || input.shift) return null;
  const latin = /^[a-z]$/i.test(input.key);
  const command = (latin ? input.key.toLowerCase() === "b" : input.code === "KeyB") ? (input.alt ? "toggle-right-panel" : "toggle-sidebar")
    : !input.alt && (input.key === "." || (!latin && input.code === "Period" && /^\p{L}$/u.test(input.key))) ? "toggle-both-sides" : null;
  return command && { command, held: input.isAutoRepeat };
}
