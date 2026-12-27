import { describe, expect, it } from "vitest";

import { patternProblem } from "../pattern-problem";

describe("patternProblem", () => {
  it.each([
    "cookie", "COOKIE_(NAME|DAYS)", String.raw`redirect\(.*\)`, "a+?b", "[]x]", "[^]a-z]+", "[[:alpha:]_]+", String.raw`[\]]`, "x{2,3}", "x{2,}?",
    String.raw`\bfoo\b`, String.raw`\d{4}-\d\d`, String.raw`\x41\x{1F600}`, String.raw`\p{Greek}\pL`, "(?i)cookie", "(?:a|b)+", "(?P<name>x)(?<other>y)", "^a$", "a||b", "a}", "😀+", "é*",
    String.raw`a\|`, String.raw`\{`,
  ])("lets %s through", (pattern) => {
    expect(patternProblem(pattern)).toBeNull();
  });

  it.each([
    ["COOKIE_(NAME|DAYS", "This pattern isn’t finished: a ( is never closed."],
    ["(?", "This pattern isn’t finished: a ( is never closed."],
    ["[a-z", "This pattern isn’t finished: a [ is never closed."],
    ["[]", "This pattern isn’t finished: a [ is never closed."],
    ["cookie\\", "This pattern isn’t finished: nothing comes after the \\."],
    ["cookie|", "This pattern isn’t finished: nothing comes after the |."],
    [String.raw`\x4`, String.raw`This pattern isn’t finished: \x needs a number, as in \x41.`],
    [String.raw`\p{`, String.raw`This pattern isn’t finished: \p needs a name, as in \p{Greek}.`],
    ["cookie)", String.raw`This pattern has a ) without a ( before it. To find the sign itself, write \).`],
    ["*.ts", String.raw`Nothing comes before the * that could repeat. To find the sign itself, write \*.`],
    ["(+a)", String.raw`Nothing comes before the + that could repeat. To find the sign itself, write \+.`],
    ["^*", String.raw`Nothing comes before the * that could repeat. To find the sign itself, write \*.`],
    ["a**", String.raw`The * can’t follow another sign that repeats. To find the sign itself, write \*.`],
    ["a{b}", String.raw`A { needs numbers, as in a{2,3}. To find the sign itself, write \{.`],
    [String.raw`a\nb`, String.raw`A search looks at one line at a time, so \n can’t be found.`],
    [String.raw`(a)\1`, String.raw`A pattern can’t point back to an earlier part with \1.`],
    [String.raw`\y`, String.raw`\y has no meaning in a pattern.`],
    [String.raw`\<word`, String.raw`To find the edge of a word, write \b in place of \<.`],
    ["(?=a)", "A pattern can’t look ahead or back with (?= or (?<=."],
    ["(?<!a)b", "A pattern can’t look ahead or back with (?= or (?<=."],
    ["^$", "This finds only blank lines, and those have nothing to show."],
    ["(?z)", "The (? has no meaning in this pattern."],
  ])("says what is wrong with %s", (pattern, problem) => {
    expect(patternProblem(pattern)).toBe(problem);
  });
});
