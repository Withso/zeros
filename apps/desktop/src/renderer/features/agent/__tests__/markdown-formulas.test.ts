import { marked, type Token } from "marked";
import { describe, expect, it } from "vitest";
import { blockFormulas, inlineFormulas, isFormulaToken, lexWithFormulas, mayHaveFormula, type FormulaToken } from "../markdown-formulas";

const options = { ...marked.defaults, breaks: true };

function formulasIn(value: unknown): FormulaToken[] {
  if (Array.isArray(value)) return value.flatMap(formulasIn);
  if (!value || typeof value !== "object") return [];
  if (isFormulaToken(value as Token)) return [value as FormulaToken];
  const { tokens, items, header, rows } = value as Record<string, unknown>;
  return [tokens, items, header, rows].flatMap(formulasIn);
}
const formulas = (text: string, live = false) => formulasIn(lexWithFormulas(text, options, live));
const sources = (text: string, live = false) => formulas(text, live).map((formula) => formula.source);

describe("finding formulas", () => {
  it.each([
    // [text, source, tex, on its own line]
    ["The delay is $d_n = b \\cdot 2^n$ here.", "$d_n = b \\cdot 2^n$", "d_n = b \\cdot 2^n", false],
    ["The delay is \\(d_n = b\\) here.", "\\(d_n = b\\)", "d_n = b", false],
    ["So $$x = 1$$ holds.", "$$x = 1$$", "x = 1", true],
    ["So \\[ x = 1 \\] holds.", "\\[ x = 1 \\]", "x = 1", true],
    ["So \\[E = mc^2\\] holds.", "\\[E = mc^2\\]", "E = mc^2", true],
    ["\\[y = mx + b\\]", "\\[y = mx + b\\]", "y = mx + b", true],
    ["The line:\n\\[y = mx + b\\].\nThen", "\\[y = mx + b\\].", "y = mx + b.", true],
    ["$$\nx = 1,\ny = 2;\n$$", "$$\nx = 1,\ny = 2;\n$$", "x = 1,\ny = 2;", true],
    ["$$select(k) = \\max_i a_i$$", "$$select(k) = \\max_i a_i$$", "select(k) = \\max_i a_i", true],
    ["$$\nreturn = p + q\n$$", "$$\nreturn = p + q\n$$", "return = p + q", true],
    ["\\[\\alpha = 1\\]", "\\[\\alpha = 1\\]", "\\alpha = 1", true],
    ["$$\nx = 1\n$$", "$$\nx = 1\n$$", "x = 1", true],
    ["\\[\nx = 1\n\\]", "\\[\nx = 1\n\\]", "x = 1", true],
    ["$$x = 1$$", "$$x = 1$$", "x = 1", true],
    ["Then\n$$\nx\n$$\nholds.", "$$\nx\n$$", "x", true],
    ["Then\n\n  \\[\n  x + y\n  \\]\n\nholds.", "\\[\n  x + y\n  \\]", "x + y", true],
    ["\\[ x = 1 \\].", "\\[ x = 1 \\].", "x = 1.", true],
    ["Bonus: \\(\nx = 1\n\\).", "\\(\nx = 1\n\\)", "x = 1", false],
  ])("reads %j", (text, source, tex, display) => {
    expect(formulas(text)).toMatchObject([{ source, tex, display, open: false }]);
  });

  it.each([
    ["$x$"], ["$n$"], ["$\\alpha$"], ["$O(n \\log n)$"], ["$O(n)$"], ["$f(x)$"], ["$2 + 2 = 4$"], ["$100 = 10^2$"], ["$a + b$"], ["$x < y$"],
    ["$x_1, x_2$"], ["$p \\approx 0.05$"], ["$\\$5 + x$"], ["$\\{a, b\\}$"], ["$[a, b)$"], ["$-x$"], ["$90\\%$"],
    ["$\\text{cost of the item} = 5$"], ["$\\operatorname{softmax}(x)$"], ["$\\min(a, b)$"], ["$P(A | B)$"], ["$n!$"], ["$x'$"], ["$a*b*c$"],
    ["$\\mathbb{R}^n$"], ["$|x|$"], ["$\\left( \\frac{a}{b} \\right)$"], ["$3 \\times 4$"], ["$x \\in A$"], ["$\\Delta t$"], ["$2\\pi r$"], ["$0$"], ["$1$"], ["$0.05$"], ["$-1$"], ["$[0, 1)$"], ["$[0, 1]$"], ["$(0, 1)$"],
  ])("draws the dollar formula %s", (formula) => {
    for (const text of [formula, `So ${formula} holds.`, `So (${formula}), and`, `**${formula}**`, `- ${formula}: yes`, `"${formula}"`, `${formula}-dimensional`])
      expect(sources(text), text).toEqual([formula]);
  });

  it.each([
    "$5 to $10", "$5 and $10", "between $5-$10", "costs $3.50–$4", "US$5 and A$6", "US$5 … A$6", "it's $5, or $6 with tax", "$5/$10", "$1,000 and $2,000",
    "$5 (was $10)", "$5M + $10M = $15M", "$20/month vs. $25/month", "pay $5 = 4€ or $6", "from $0.01 to $0.02 per 1K tokens", "$5 of the $10", "$ 5 $",
    "$5-10$ per seat", "$5–10$ per seat", "$5−10$", "$5, 10$", "$1,000$", "$~50$", "$1,000-2,000$ a year", "costs $5$ more", "It costs about $5$.", "The price is $4.50$", "they paid $20$ each", "Prices between $5$ and $10$", "$50%$ of it", "$5-10%$",
    "a = $x + \"/\" + b$", "\"$a\" . \"b$\"",
    "R$5 and R$6", "$5 is < $10", "$100 <= $200", "$5 > $4 and $3", "£5 or $6 and €7$", "Spent $1.2M; saved $300K.", "**$5** and **$10**", "| $5 | $10 |",
    "$HOME/bin:$PATH", "$HOME and $PATH", "$HOME", "export PATH=$HOME/bin:$PATH", "echo $a $b", "${VAR}", "${A}/${B}", "$(pwd)/$(date)", "$1 and $2", "$1, $2, $3",
    "$_GET and $_POST", "$this->a = $b", "$user_id and $order_id", "$x = $y", "foo($a, $b)", "$('.a') and $('.b')", "$$ and $$", "kill -9 $$", "echo $$ > pid; cat $$",
    "a$b$c", "x$y$", "100$ and 200$", "`$x$`", "`` a $x$ b ``", "``$x$``", "\\$x\\$", "\\$5 and $6", "\\$x$", "$x\\$", "$x$y", "$x$5", "$x $", "$ x$",
    "$x\ny$", "$x\n\ny$", "$$x\n\ny$$", "$$$x$$$", "$$", "$", "$$$$", "$$ $$", "\\(\\)", "\\[\\]", "\\( \\)",
    "file\\(s\\)", "call\\(x\\)", "\\[1\\]", "\\[x\\]", "\\[ \\]", "\\[WIP\\] Fix", "A footnote\\[^1\\] here", "A footnote\\[^note\\] here", "Add \\[key=value\\] to it", "app \\[--port=N\\]", "Set \\[a=b\\]", "\\[a=b\\] sets a", "\\[key=value\\]", "\\[--port=N\\]", "\\[x > 1\\]", "\\[<i>x0</i>, <i>y0</i>\\]", "\\[text\\](https://example.test)", "\\(see the note below\\)", "\\\\(x\\\\)", "\\\\[ x = 1 \\\\]",
    "DO $$\nBEGIN\n  x := y + 1;\nEND\n$$;", "$$\nBEGIN\n  x_1 := y + 1;\nEND\n$$ LANGUAGE plpgsql;", "AS $$ SELECT a_1 = b $$", "$$\nUPDATE t SET n = n + 1\n$$",
    "$$\n-- Adds x^2\nSELECT a = b\n$$", "$$\n  n := 1;\n  m := 2;\n$$", "AS $$ SELECT a = 1; $$ LANGUAGE sql; AS $$ SELECT b = 2; $$",
    "\\(x", "\\[x = 1", "$$x = 1", "x\\)", "x\\]", "\\(x\\]", "\\[ x\\)",
    "il costo è $5 e il totale è $6", "Цена $5 или $6", "价格是$5或$10", "$PRICE is above $LIMIT here", "US $5 a day and CA $6", "$set and $unset", "{$gt: 5, $lt: 6}",
  ])("leaves %j as it is", (text) => {
    expect(sources(text)).toEqual([]);
    expect(marked.parser(lexWithFormulas(text, options), { ...options })).toBe(marked.parse(text, options));
  });

  it("finds a formula beside text without spaces", () => {
    expect(sources("设$x$为实数，则$x^2 \\ge 0$。")).toEqual(["$x$", "$x^2 \\ge 0$"]);
    expect(sources("변수 $x$는 양수")).toEqual(["$x$"]);
  });

  it("draws plain numbers and intervals beside a formula", () => {
    expect(sources("$x$ lies between $0$ and $1$, in $[0, 1]$")).toEqual(["$x$", "$0$", "$1$", "$[0, 1]$"]);
  });

  it("keeps the text of a price beside a formula", () => {
    expect(sources("It costs $5, and $x = 5$ too.")).toEqual(["$x = 5$"]);
    expect(sources("$x$ costs $5 or $6")).toEqual(["$x$"]);
  });

  it("reaches headings, lists, tables, quotes and emphasis", () => {
    const text = [
      "# Bound of $O(n)$", "", "1. First \\(a_1\\)", "   - Nested $b_1$", "", "2. Then:", "", "   $$", "   c = d", "   $$", "",
      "| Name | Value |", "| - | - |", "| \\(e\\) | $f \\cdot g$ |", "", "> Quoted $h$", ">", "> \\[", "> i = j", "> \\]", "", "**Bold $k_1$** and *$l_1$* and ~~$m$~~",
    ].join("\n");
    expect(formulas(text).map((formula) => formula.tex)).toEqual(
      ["O(n)", "a_1", "b_1", "c = d", "e", "f \\cdot g", "h", "i = j", "k_1", "l_1", "m"]);
  });

  it.each([
    "```\n$$x$$ and \\(y\\)\n```", "    $$x$$", "~~~\n\\[x = 1\\]\n~~~", "`\\(x\\)` and ``$$x$$``",
    "[a \\(x\\) b](https://example.test/$x$)", "[a $x$ b][ref]\n\n[ref]: https://example.test/$x$", "![$x$](a.png)", "<https://example.test/$x$/$y$>",
    "https://example.test/?a=$x$&b=$y$", "<span title=\"$x$\">", "<div>\n$x$\n</div>", "<pre>\n$$x$$\n</pre>", "<code>$x$</code>", "<!-- $x$ -->",
  ])("does not touch the code, link or HTML in %j", (text) => {
    expect(formulas(text)).toEqual([]);
    expect(marked.parser(lexWithFormulas(text, options), { ...options })).toBe(marked.parse(text, options));
  });

  it("does not let a formula swallow the code after it", () => {
    expect(sources("Set $a `b$c` d$ now")).toEqual([]);
    expect(formulas("$$\nx\n```\ny $$\n```")).toEqual([]);
    expect(formulas("\\[\nx\n\n```\n\\]\n```")).toEqual([]);
  });

  it("keeps what Markdown would read as its own syntax", () => {
    const [aligned] = formulas("\\[\n\\begin{aligned}\na &= b_1 * c_1 \\\\\n  &= \\{1,\\, 2\\} \\_\n\\end{aligned}\n\\]");
    expect(aligned.tex).toBe("\\begin{aligned}\na &= b_1 * c_1 \\\\\n  &= \\{1,\\, 2\\} \\_\n\\end{aligned}");
    expect(formulas("**a $x*y*z$ b** and _c \\(p_i_j\\) d_").map((formula) => formula.tex)).toEqual(["x*y*z", "p_i_j"]);
    expect(formulas("$$\n- a\n+ b\n# c\n$$")[0].tex).toBe("- a\n+ b\n# c");
  });

  it("reads everything around a formula as before", () => {
    const text = "Intro **bold** $x$ and [link](https://example.test) `code`.\n\n- one $y$\n- two\n\n| a | b |\n| - | - |\n| $z$ | 2 |\n\n[ref]: https://example.test\n\nA [ref].";
    const rendered = marked.parser(lexWithFormulas(text, options), {
      ...options, extensions: { childTokens: {}, renderers: { formula: (token) => (token as FormulaToken).source } },
    });
    expect(rendered).toBe(marked.parse(text, options));
  });

  it("costs nothing without an opener", () => {
    expect(mayHaveFormula("Plain **text**, [links](a) and `code`")).toBe(false);
    expect(mayHaveFormula("$5")).toBe(true);
  });
});

describe("a formula still being written", () => {
  it("shows an unclosed opener as code instead of its literal signs", () => {
    expect(formulas("The \\[\nd_n = \\min(b", true)).toMatchObject([{ source: "\\[\nd_n = \\min(b", display: true, open: true }]);
    expect(formulas("The \\(d_n", true)).toMatchObject([{ source: "\\(d_n", display: false, open: true }]);
    expect(formulas("$$\nx = 1", true)).toMatchObject([{ source: "$$\nx = 1", display: true, open: true }]);
    expect(formulas("$$\nx = 1\n\nNext", true)).toEqual([]);
    expect(formulas("The \\(see the", true)).toEqual([]);
    expect(formulas("Add \\[key=val", true)).toEqual([]);
    expect(formulas("$x = 1", true)).toEqual([]);
    const sql = "DO $$\nBEGIN\n  x := y + 1;\nEND\n$$; -- a = b";
    for (let length = sql.indexOf("x :="); length <= sql.length; length++)
      expect(sources(sql.slice(0, length), true).filter((source) => source !== "$$"), sql.slice(0, length)).toEqual([]);
  });

  it("waits for the character after a closing dollar", () => {
    expect(sources("$x$", true)).toEqual([]);
    expect(sources("$x$ is", true)).toEqual(["$x$"]);
    expect(sources("$x$5", true)).toEqual([]);
    expect(sources("$x$")).toEqual(["$x$"]);
  });

  it("knows the last block inside a quote or a list too", () => {
    for (const [first, rest] of [["> ", "> "], ["- ", "  "], ["> 1. ", ">    "], ["", ""]]) {
      const lines = ["\\[", "\\nabla = \\frac{\\rho}{x}", "+ 1"];
      const text = `Intro\n\n${first}${lines.join(`\n${rest}`)}\n${rest}`;
      for (let length = text.indexOf("\\[") + 2; length <= text.length; length++)
        expect(formulas(text.slice(0, length), true), text.slice(0, length)).toMatchObject([{ display: true, open: true }]);
      expect(formulas(`${text}\\]`, true)).toMatchObject([{ tex: lines.slice(1).join("\n"), open: false }]);
      expect(formulas(`${text}\n\nNext`, true)).toEqual([]);
    }
  });

  it("only leaves the last block open", () => {
    expect(formulas("First \\(a and\n\nsecond \\(b", true).map((formula) => formula.source)).toEqual(["\\(b"]);
  });

  it("keeps a finished formula while a later block ends in the same words", () => {
    expect(sources("$x$\n\nNext\n\n$x$", true)).toEqual(["$x$"]);
    expect(sources("- $x$\n- **so $x$** is\n- $x$", true)).toEqual(["$x$", "$x$"]);
    expect(sources("> $x$\n\nNext\n\n$x$ is", true)).toEqual(["$x$", "$x$"]);
  });

  it("never takes back a formula it has shown", () => {
    const text = "Cost $5 or $6, then $x_1$ and \\(y\\):\n\n$$\nz = 1\n$$\n\n- item \\[ a = b \\]\n- last $n$.";
    let settled = 0;
    for (let length = 1; length <= text.length; length++) {
      const closed = formulas(text.slice(0, length), true).filter((formula) => !formula.open);
      expect(closed.length, text.slice(0, length)).toBeGreaterThanOrEqual(settled);
      settled = closed.length;
    }
    expect(sources(text)).toEqual(["$x_1$", "\\(y\\)", "$$\nz = 1\n$$", "\\[ a = b \\]", "$n$"]);
  });
});

describe("hostile text", () => {
  const size = 60_000;
  /** marked alone is slow on some of these: only the search is timed. */
  const search = (text: string) => {
    const started = performance.now();
    for (const closer of ["", "\\)", "\\]", "$$", "$"]) {
      inlineFormulas(text + closer, true);
      blockFormulas(text + closer, true);
    }
    return performance.now() - started;
  };
  it.each([
    "$", "$ ", "$a", " $a", "$$", "$$a ", "\\(", "\\(a ", "\\[", "\\[a ", "\\[\n", "$$\n", "$$a\n", "\\(a\\] ", "\\\\", " $x$", "\\(x\\)", "$ $$ ", " $1\\", "(\\(", " $a_{",
    "=\\(\\text{", "$\\text{a} ", "$x$", "$$; \n", "$$ select ", "cost $5$ ",
  ])("searches %j repeated in linear time", (piece) => {
    expect(search(piece.repeat(size / piece.length))).toBeLessThan(1_000);
    // The lexer hands each part of a text to the search only once.
    const text = piece.repeat(10_000 / piece.length);
    const started = performance.now();
    lexWithFormulas(text, options, true);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
  it("searches one long unclosed formula in linear time", () => {
    for (const opener of ["\\(", "\\[", "$$", "$", " $x_"])
      for (const piece of ["a b_1 ", " ", "\n", "\\", "\\text{", "$ ", "= ", "a\n", "; ", ";\n"])
        expect(search(opener + piece.repeat(size / piece.length)), JSON.stringify([opener, piece])).toBeLessThan(1_000);
  });
});
