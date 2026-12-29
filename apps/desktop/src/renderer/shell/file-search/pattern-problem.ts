// What is wrong with a regular expression, in plain words, while it is being typed. The answer is the same in every
// workspace: ripgrep searches a Local one and Git a cloud one, and what only one of them reads is left out here.

const FINISH = "This pattern isn’t finished:";
const REPEATS = /^(?:[*+?]|\{\d+(?:,\d*)?\})/;
const LETTER_ESCAPES = "bBdDsSwWtrfvxpPA";

/** Null for a pattern that can be searched for. */
export function patternProblem(pattern: string): string | null {
  if (pattern === "^$") return "This finds only blank lines, and those have nothing to show.";
  const open: number[] = [];
  /** Whether there is something before this place that can repeat, or that already does. */
  let before: "nothing" | "item" | "repeated" = "nothing";
  let at = 0;
  while (at < pattern.length) {
    const rest = pattern.slice(at), sign = rest[0]!;
    const repeat = REPEATS.exec(rest)?.[0];
    if (repeat) {
      if (before === "nothing") return `Nothing comes before the ${repeat} that could repeat. To find the sign itself, write \\${sign}.`;
      // Only the ? that asks for as little as possible may follow.
      if (before === "repeated") return `The ${repeat} can’t follow another sign that repeats. To find the sign itself, write \\${sign}.`;
      at += repeat.length;
      if (pattern[at] === "?") at += 1;
      before = "repeated";
      continue;
    }
    if (sign === "\\") {
      const escape = rest[1];
      if (!escape) return `${FINISH} nothing comes after the \\.`;
      if (escape === "n") return "A search looks at one line at a time, so \\n can’t be found.";
      if (/[1-9]/.test(escape)) return `A pattern can’t point back to an earlier part with \\${escape}.`;
      if (/[\p{L}0]/u.test(escape) && !LETTER_ESCAPES.includes(escape)) return `\\${escape} has no meaning in a pattern.`;
      if (escape === "<" || escape === ">") return `To find the edge of a word, write \\b in place of \\${escape}.`;
      const long = /^\\(?:[xpP]\{[^}]*\}|x[\da-f]{2}|[pP][a-z])/i.exec(rest)?.[0];
      if (!long && /[xpP]/.test(escape)) return `${FINISH} \\${escape} needs ${escape === "x" ? "a number, as in \\x41" : "a name, as in \\p{Greek}"}.`;
      at += long?.length ?? 2;
      if (/[bBA]/.test(escape)) {
        before = "nothing";
        continue;
      }
    } else if (sign === "[") {
      const length = classLength(rest);
      if (!length) return `${FINISH} a [ is never closed.`;
      at += length;
    } else if (sign === "(") {
      if (/^\(\?(?:=|!|<=|<!)/.test(rest)) return "A pattern can’t look ahead or back with (?= or (?<=.";
      const start = /^\((?:\?(?:P?<\w+>|[a-z-]*:))?/i.exec(rest)![0];
      if (start === "(" && rest[1] === "?") {
        const flags = /^\(\?[imsx-]+\)/.exec(rest)?.[0];
        if (!flags) return rest.includes(")") ? "The (? has no meaning in this pattern." : `${FINISH} a ( is never closed.`;
        at += flags.length;
        before = "nothing";
        continue;
      }
      open.push(at);
      at += start.length;
      before = "nothing";
      continue;
    } else if (sign === ")") {
      if (open.pop() === undefined) return "This pattern has a ) without a ( before it. To find the sign itself, write \\).";
      at += 1;
    } else if (sign === "{") {
      return "A { needs numbers, as in a{2,3}. To find the sign itself, write \\{.";
    } else if ("|^$".includes(sign)) {
      at += 1;
      before = "nothing";
      continue;
    } else {
      at += sign.codePointAt(0)! > 0xd7ff && rest.codePointAt(0)! > 0xffff ? 2 : 1;
    }
    before = "item";
  }
  if (open.length) return `${FINISH} a ( is never closed.`;
  // It would match every line, also without any text.
  if (pattern.endsWith("|") && !pattern.endsWith("\\|")) return `${FINISH} nothing comes after the |.`;
  return null;
}

/** How long the set is that `rest` starts with, or 0 while its ] is missing. */
function classLength(rest: string): number {
  let at = rest[1] === "^" ? 2 : 1;
  // A ] right at the start is one of the signs.
  if (rest[at] === "]") at += 1;
  for (; at < rest.length; at += 1) {
    if (rest[at] === "\\") at += 1;
    else if (rest.startsWith("[:", at)) {
      const end = rest.indexOf(":]", at + 2);
      if (end > 0) at = end + 1;
    } else if (rest[at] === "]") return at + 1;
  }
  return 0;
}
