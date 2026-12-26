import type { Input } from "electron";

type Key = Pick<Input, "type" | "key" | "code" | "meta" | "control" | "alt" | "shift" | "isAutoRepeat">;

/** ⌘B (Ctrl+B elsewhere), which shows and hides Zeros' sidebar. Only the press counts: while the key is held, its
 *  repeats would open and close the sidebar again and again. */
export function sidebarKey(input: Key, platform: NodeJS.Platform = process.platform): "press" | "held" | null {
  const [primary, other] = platform === "darwin" ? [input.meta, input.control] : [input.control, input.meta];
  if (input.type !== "keyDown" || !primary || other || input.alt || input.shift) return null;
  if (/^[a-z]$/i.test(input.key) ? input.key.toLowerCase() !== "b" : input.code !== "KeyB") return null;
  return input.isAutoRepeat ? "held" : "press";
}
