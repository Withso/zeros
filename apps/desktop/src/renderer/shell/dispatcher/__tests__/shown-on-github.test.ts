import { describe, expect, it } from "vitest";
import { shownOnGithub } from "../shown-on-github";

const shown = (rows: [written: string, shown: string][]) => { for (const [written, left] of rows) expect(shownOnGithub(written), written).toBe(left); };

describe("the text that GitHub shows of an issue", () => {
  it("is without comments, also over lines, in lists, quotes and tables", () => shown([
    ["<!-- Describe the bug -->\r\nIt fails.\n\n<!--\nDelete\n\nit all\n--> Always.", "It fails.\n\n Always."],
    ["Before <!-- hidden --> after", "Before  after"],
    ["- One <!-- hidden -->\n- Two\n  <!--\n  hidden\n  -->\n  still two", "- One\n- Two\n\n  still two"],
    ["> Said <!-- hidden -->\n> more", "> Said \n> more"],
    ["| a | b |\n|---|---|\n| 1 <!-- hidden --> | `x \\| y` | hidden |", "| a | b |\n| --- | --- |\n| 1  | `x \\| y` |"],
  ]));
  it("ends where a comment is left open, unless it stands in a line of text", () => shown([
    ["It fails.\n\n<!-- hidden\n\nhidden", "It fails."],
    ["> Said\n> <!-- hidden\n\nhidden too", "> Said"],
    ["Typing <!-- breaks it.\n\nSee above.", "Typing <!-- breaks it.\n\nSee above."],
  ]));
  it("is without what else a browser takes for a comment", () => shown([
    ["Text\n<?\nhidden\n\nhidden ?>\n\nMore", "Text\n\n\nMore"],
    ["# Title\n<!X hidden>\nMore", "# Title\n\nMore"],
    ["a|b\n-|-\n1|2\n<? hidden", "| a | b |\n| --- | --- |\n| 1 | 2 |"],
    ["<div></ hidden></div>", "<div></div>"],
  ]));
  it("is without addresses that no link uses, and without what they say on the side", () => shown([
    ["Text\n\n[//]: # (hidden)\n[comment]: <> \"hidden\"", "Text"],
    ["See [the log][Log].\n\n[log]: https://example.com/log \"hidden\"", "See [the log][Log].\n\n[log]: <https://example.com/log>"],
    ["```js hidden words\ncode\n```", "```js\ncode\n```"],
  ]));
  it("isn't fooled by what only looks like code", () => shown([
    ["a ` b\n\n```x``` <!-- hidden -->c ` d", "a ` b\n\n```x``` c ` d"],
    ["\\`a <!-- hidden --> b`", "\\`a  b`"],
    ["> ```\n> open\n\n<!-- hidden -->after", "> ```\n> open\n\nafter"],
    ["Text <!-- a\n|x|y|z|\n|-|-|\nhidden -->", "Text"],
  ]));
  it("keeps code and all that is shown as it was written", () => {
    for (const text of ["```html\n<!-- shown -->\n```", "~~~\n<!-- shown -->\n~~~~", "  ````\n```\n<!-- shown -->\n````", "Use `<!-- shown -->` or ``a ` <!-- b -->``.", "```php\n<?php echo 1;\n<!-- left open", "a\n\n    <!-- indented -->",
      "# T\n\n1. **a**\n   - [x] b\n\n   c\n2. ~~d~~ <b>e</b> & <https://f.g>\n\n***\n\n![h](i \"j\")", "I <3 this, a < b"]) expect(shownOnGithub(text)).toBe(text.trim());
  });
  it("is without characters that nobody sees, but with whole emoji and joined scripts", () => shown([
    ["Hi\u{E0049}\u{E0067} \u202Ethere\u200B 👩\u200D💻 ❤\uFE0F می\u200Cخواهم", "Hi there 👩\u200D💻 ❤\uFE0F می\u200Cخواهم"],
  ]));
  it("is there soon whatever was written", () => {
    const started = performance.now();
    for (const part of ["<!--", "*a_ ", "**a ", "[a](", "> ", "- ", "<? ", "` `` ``` ", "|a|b|c|\n|-|-|\n", "\n   ```a`"]) shownOnGithub(part.repeat(Math.ceil(16_000 / part.length)));
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(shownOnGithub(`${"> ".repeat(30_000)}<!-- hidden -->`)).toBe("This text is nested too deep to read here. It is on GitHub.");
  });
});
