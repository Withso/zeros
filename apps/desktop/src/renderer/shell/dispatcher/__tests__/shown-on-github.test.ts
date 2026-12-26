import { describe, expect, it } from "vitest";
import { roomToRead, shownOnGithub } from "../shown-on-github";

const shown = (rows: [written: string, shown: string][]) => { for (const [written, left] of rows) expect(shownOnGithub(written), written).toBe(left); };

describe("the text that GitHub shows of an issue", () => {
  it("is without comments, also over lines, in lists, quotes, tables and footnotes", () => shown([
    ["<!-- Describe the bug -->\r\nIt fails.\n\n<!--\nDelete\n\nit all\n--> Always.", "It fails.\n\n Always."],
    ["Before <!-- hidden --> after", "Before  after"],
    ["-\tOne <!-- hidden -->\n-\tTwo\n    <!--\n    hidden\n    -->\n    still two", "-\tOne \n-\tTwo\n    \n    still two"],
    ["> Said <!-- hidden\n> hidden --> more", "> Said  more"],
    ["> \t<!-- hidden -->\n> \tSaid", "> \t\n> \tSaid"],
    ["| a | b |\n|---|---|\n| 1 <!-- hidden --> | `x \\| y` | hidden |", "| a | b |\n|---|---|\n| 1  | `x \\| y`"],
    ["Text[^1]\n\n[^1]: Shown\n\n    <!-- hidden -->", "Text[^1]\n\n[^1]: Shown"],
  ]));
  it("goes on where a comment ends, and to the end where one is left open", () => shown([
    ["It fails.\n\n<!-- hidden\n\nhidden", "It fails."],
    ["> Said\n> <!-- hidden\n\nhidden too", "> Said\n>"],
    ["Text[^1]\n\n[^1]: hidden\n\n<div><!--", "Text[^1]\n\n\n\n<div>"],
    ["Text[^1]\n\n<div><!--\n\n[^1]: <p>-->\n\nhidden", "Text[^1]\n\n<div>"],
    ["<div><!--\n\nText <!--a---> hidden", "<div>"],
    ["<details>\n<!--- hidden\n\nhidden\n\n<!--- hidden --->\n\nText", "<details>\n\n\nText"],
    ["Typing <!-- breaks it.\n\nSee above.", "Typing <!-- breaks it.\n\nSee above."],
    ["<details>\n<!-- hidden\n\nhidden -->\n\n### Steps <!-- required -->\n\n1. Open it", "<details>\n\n\n1. Open it"],
  ]));
  it("is without what else a browser takes for a comment", () => shown([
    ["Text\n<?\nhidden\n\nhidden ?>\n\nMore", "Text\n\n\nMore"],
    ["# Title\n<!X hidden>\nMore", "# Title\n\nMore"],
    ["> <? [//]: # (\n> hidden", ">"],
    ["<div></ hidden></div>", "<div></div>"],
    ["<!here> The API is down", "<!here> The API is down"],
  ]));
  it("is without addresses and footnotes that nothing refers to, and without what addresses say on the side", () => shown([
    ["Text\n\n[//]: # (hidden)\n[comment]: <> \"hidden\"\n\n- item\n\n  [//]: # (hidden)", "Text\n\n\n\n\n- item"],
    ["Text\n\n[^1]: hidden\n\n    hidden", "Text"],
    ["See [the log][Log].\n\n[log]: https://example.com/log \"hidden\"", "See [the log][Log].\n\n[log]: <https://example.com/log>"],
    ["[a]\n\n[a]: https://example.com\n[a]: hidden", "[a]\n\n[a]: https://example.com"],
    ["[a] [^1]\n\n[^1]: Note\n\n    [a]: https://example.com\n\n[a]: hidden", "[a] [^1]\n\n[^1]: Note\n\n    [a]: https://example.com"],
    ["Text\n\n[a]: <hidden>\n\n[^1]: hidden [a]", "Text"],
    ["Text\n\n[b]: https://example.com\n\n[^1]: hidden [^1](x) [^1][b]", "Text"],
    ["Text[^1]\n\n[^1]: hidden\n\n    [^1]: hidden too", "Text[^1]"],
    ["Text[^1](see below)\n\n[^1]: Shown", "Text[^1](see below)\n\n[^1]: Shown"],
    ["```js hidden words\ncode\n```", "```js\ncode\n```"],
  ]));
  it("isn't fooled by what only looks like code", () => shown([
    ["a ` b\n\n```x``` <!-- hidden -->c ` d", "a ` b\n\n```x``` c ` d"],
    ["\\`a <!-- hidden --> b`", "\\`a  b`"],
    ["- ~~`foo()` crashes~~ fixed <!-- hidden --> see `bar()`", "- ~~`foo()` crashes~~ fixed  see `bar()`"],
    ["> ```\n> open\n\n<!-- hidden -->after", "> ```\n> open\n\nafter"],
    ["- ```\n  a\nb <!-- hidden -->", "- ```\n  a\nb"],
    ["[log]: https://a.b\n    <!-- hidden -->\n\n[log]", "[log]: https://a.b\n    \n\n[log]"],
    ["Text <!-- a\n|x|y|z|\n|-|-|\nhidden -->", "Text"],
  ]));
  it("keeps code and all that is shown as it was written", () => {
    for (const text of ["```html\n<!-- shown -->\n```", "~~~\n<!-- shown -->\n~~~~", "  ````\n```\n<!-- shown -->\n````", "Use `<!-- shown -->` or ``a ` <!-- b -->``.", "```php\n<?php echo 1;\n<!-- left open", "a\n\n    <!-- indented -->",
      "~~`<!-- shown -->`~~", "  - a\n  - b", "# T\n\n1. **a**\n   - [x] b\n\n   c\n2. ~~d~~ <b>e</b> & <https://f.g>\n\n***\n\n![h](i \"j\")\n\n|k|\n|-|\n|l|", "I <3 this, a < b", "By a@b.c at www.d.e: [f]:", `${"-".repeat(300)}>\n\n|a|\n|-|\n|${"-".repeat(300)}|\n\n${"* ".repeat(200)}\n\n[f]:`]) expect(shownOnGithub(text)).toBe(text);
  });
  it("is without characters that nobody sees, but with whole emoji and joined scripts", () => shown([
    ["Hi\u{E0049}\u{E0067} \u202Ethere\u200B 👩\u200D💻 ❤\uFE0F می\u200Cخواهم", "Hi there 👩\u200D💻 ❤\uFE0F می\u200Cخواهم"],
    ["\u200B```\n<!-- hidden -->\n```", "```\n\n```"],
  ]));
  it("is there soon whatever was written, or not at all", () => {
    const started = performance.now(), tooMuch = "This text is too complex to read here. It is on GitHub.";
    for (const part of ["*a_ ", "a\n\n", "!", "- a\n", "<? ", "` `` ``` "]) expect(shownOnGithub(`${part.repeat(Math.ceil(16_000 / part.length))}]:`)).not.toBe(tooMuch);
    for (const part of ["> ", "+ ", "1. ", "|a|b|c|\n|-|-|\n", "[a]("]) expect(shownOnGithub(`${part.repeat(12_001)}<!-- hidden -->`)).toBe(tooMuch);
    expect(performance.now() - started).toBeLessThan(4_000);
  });
  it("counts all texts of an issue together", () => {
    const room = roomToRead(), table = "|a|b|\n|-|-|\n".repeat(1_000);
    expect([shownOnGithub(table, room), shownOnGithub("Fine", room), shownOnGithub("|".repeat(7_000), room)].map(text => text.length > 60 || text)).toEqual([true, "Fine", "This text is too complex to read here. It is on GitHub."]);
  });
});
