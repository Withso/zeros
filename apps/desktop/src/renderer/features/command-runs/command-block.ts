import { isTerminalCommandText } from "@zeros/protocol/terminal-command";

const SHELLS = new Set(["bash", "sh", "zsh", "shell", "fish"]);
/** Whatever nobody can see on the screen: controls, spaces that look like the ordinary one, and characters without a shape. */
const UNSEEN = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
/** Nine blanks within a line, thirty-two at its start or eleven empty lines, a tab being eight: a narrow column may not
 * show what follows. */
const GAP = /\S(?: {9}| *\t[ \t]| +\t)[ \t]*\S|(?:^|\n)(?: {8}| {0,7}\t){4}|(?:^|\n)(?:[ \t]*\n){11}/;
/** An emoji may need a selector or a joiner, which belongs to its picture. */
const EMOJI = /\p{Extended_Pictographic}\p{Emoji_Modifier}?\uFE0F?(?:\u200D\p{Extended_Pictographic}\p{Emoji_Modifier}?\uFE0F?)*/gu;

/** The commands of a copied session without their prompts. Null when something else stands between them. */
function withoutPrompts(code: string): string | null {
  let continues = false;
  const lines: string[] = [];
  for (const line of code.split("\n")) {
    if (!continues && line.trim() && !line.startsWith("$ ")) return null;
    const command = continues || !line.trim() ? line : line.slice(2);
    continues = /(?:^|[^\\])(?:\\\\)*\\$/.test(command);
    lines.push(command);
  }
  return lines.join("\n");
}

/** Whether a block holds commands. */
export const isShellBlock = (lang: string): boolean => SHELLS.has(lang.split(/\s/, 1)[0]!.toLowerCase());

/** What a click on Run runs, exactly as the block shows it, or null for a block that has no Run. */
export function commandOf({ code, lang, open }: { code: string; lang: string; open?: boolean }): string | null {
  if (open || !isShellBlock(lang)) return null;
  const shown = code.replace(/\n+$/, "");
  if (GAP.test(shown) || UNSEEN.test(shown.replace(EMOJI, "").replace(/[ \n\t]/g, ""))) return null;
  const command = /^\$(?: |$)/m.test(shown) ? withoutPrompts(shown) : shown;
  return isTerminalCommandText(command) ? command : null;
}
