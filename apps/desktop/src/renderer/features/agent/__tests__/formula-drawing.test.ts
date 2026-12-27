// @vitest-environment jsdom

import katex from "katex";
import { afterEach, describe, expect, it, vi } from "vitest";
import { drawFormula, MAX_FORMULA_CHARS } from "../formula-drawing";
import { drawFormulas, renderMarkdownSegments, type MarkdownSegment } from "../markdown";

afterEach(() => vi.restoreAllMocks());

function parsed(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  return root;
}
const draw = (tex: string, display = true) => {
  const markup = drawFormula(tex, display);
  return markup === null ? null : parsed(markup);
};
const answer = (text: string, drawn = true): { html: string; root: HTMLElement; segments: MarkdownSegment[] } => {
  const segments = renderMarkdownSegments(text, { breaks: true, formulas: true });
  const html = (drawn ? drawFormulas(segments, drawFormula) : segments).map((segment) => segment.type === "html" ? segment.html : "").join("");
  return { html, root: parsed(html), segments };
};

const TAGS = new Set("math mrow mi mn mo mtext mspace mstyle mpadded mphantom menclose mfrac msqrt mroot msub msup msubsup munder mover munderover mtable mtr mtd".split(" "));
function expectOnlyMath(root: Element): void {
  for (const element of root.querySelectorAll("*")) {
    expect(TAGS, element.outerHTML).toContain(element.localName);
    expect(element.namespaceURI).toBe("http://www.w3.org/1998/Math/MathML");
    for (const { name } of element.attributes) expect(name).not.toMatch(/^(?:on|style|class|id|href|xlink|src|title|encoding|action)/);
  }
}

describe("drawing a formula", () => {
  it("draws MathML the browser lays out by itself", () => {
    const root = draw("d_n = \\min\\left(b \\cdot 2^{n}, 60\\right) + r")!;
    expect(root.children).toHaveLength(1);
    expect(root.firstElementChild!.getAttribute("display")).toBe("block");
    expect(root.querySelector("msub")!.textContent).toBe("dn");
    expect(root.querySelector("annotation, semantics")).toBeNull();
    expectOnlyMath(root);
    expect(draw("x", false)!.firstElementChild!.hasAttribute("display")).toBe(false);
  });

  it("tells a dollar sign in a formula from the signs around one", () => {
    expect(draw("$q", false)).toBeNull();
    expect(draw("q")!.textContent).toBe("q");
  });

  it("writes the letters browsers would leave plain", () => {
    expect(draw("\\mathbb{RNZC1} \\mathcal{LF} \\mathfrak{gH} \\mathbf{x1} \\boldsymbol{\\beta} \\mathtt{a0} \\mathsf{T}")!.textContent)
      .toBe("ℝℕℤℂ𝟙ℒℱ𝔤ℌ𝐱𝟏𝜷𝚊𝟶𝖳");
    expect(draw("\\mathrm{d}x")!.querySelector("[mathvariant=normal]")!.textContent).toBe("d");
    expect(draw("\\mathbf{ж+}")!.textContent).toBe("ж+");
  });

  it.each([
    ["n \\log n", "n log n"], ["a \\log_2 n", "a log2 n"], ["2\\sin^2 x", "2 sin2 x"], ["(a)\\ln b", "(a) ln b"], ["\\lim_{x} \\frac{a}{b}", "limx ab"], ["\\log\\log n", "log log n"],
    ["O(\\log(n))", "O(log(n))"], ["-\\log \\left(p\\right) + 1", "−log(p)+1"], ["\\frac{\\log_2}{n}", "log2n"], ["(\\max)", "(max)"],
  ])("sets the function's name in %s apart", (tex, text) => {
    const root = draw(tex)!;
    for (const space of root.querySelectorAll("mspace")) space.textContent = " ";
    expect(root.textContent!.replaceAll("\u2061", "")).toBe(text);
    expect(root.querySelector("mfrac")?.children.length ?? 2).toBe(2);
  });

  it("marks where an equation's columns meet and where a table has lines", () => {
    const aligned = draw("\\begin{aligned} a &= b \\\\ &= c \\end{aligned}")!;
    expect([...aligned.querySelectorAll("mtd")].map((cell) => [cell.dataset?.align ?? cell.getAttribute("data-align"), cell.getAttribute("data-tight")]))
      .toEqual([["right", "end"], ["left", "start end"], ["right", "end"], ["left", "start end"]]);
    const lines = draw("\\left[\\begin{array}{cc|c} 1 & 2 & 3 \\\\ \\hline 4 & 5 & 6 \\end{array}\\right]")!;
    expect([...lines.querySelectorAll("mtd")].map((cell) => cell.getAttribute("data-line"))).toEqual([null, null, "left", "top", "top", "left top"]);
    const framed = draw("\\begin{array}{|c} \\hline a \\end{array}")!;
    expect(framed.querySelector("menclose")!.getAttribute("data-line")).toBe("left top");
    expect(draw("\\boxed{x}")!.querySelector("menclose")!.getAttribute("data-line")).toBe("left right top bottom");
    expect(draw("\\begin{align} x &= 1 \\\\ y &= 2 \\end{align}")!.querySelectorAll("mtd")).toHaveLength(4);
  });

  it.each([
    ["what KaTeX does not know", "\\unknowncommand{x}"], ["broken braces", "\\frac{a}{b"], ["an unknown environment", "\\begin{tikzpicture}\\end{tikzpicture}"],
    ["a link", "\\href{javascript:alert(1)}{x}"], ["an address", "\\url{https://example.test}"], ["a picture", "\\includegraphics{https://example.test/a.png}"],
    ["a class", "\\htmlClass{a}{x}"], ["an id", "\\htmlId{a}{x}"], ["a style", "\\htmlStyle{color: red}{x}"], ["a data attribute", "\\htmlData{formula=y}{x}"],
    ["a definition", "\\def\\a{b}\\a"], ["a definition that doubles itself", "\\def\\a#1{#1#1}\\a{\\a{\\a{x}}}"], ["a new command", "\\newcommand{\\a}{b}\\a"],
    ["console output", "\\message{hello} x"], ["a struck term, whose line would be lost", "\\cancel{x}"], ["a coloured box", "\\colorbox{red}{x}"],
    ["numbered rows, whose numbers would be lost", "\\begin{align} x &= 1 \\tag{1} \\\\ y &= 2 \\end{align}"],
  ])("leaves %s as code", (_name, tex) => {
    const consoles = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    expect(drawFormula(tex, true)).toBeNull();
    expect(answer(`A \\(${tex}\\) b`, true).root.querySelector("[data-formula]")!.outerHTML)
      .toMatch(/^<code class="zeros-md-formula" data-formula=/);
    for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
  });

  it("draws unusual input without console noise", () => {
    const consoles = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    for (const tex of ["\\text{größer} > 0", "速度 = \\frac{距离}{时间}", "x \\\\ y", "50 € + 😀", "\\color{red} r", "a % comment", "\\not= \\not\\in"]) {
      const root = draw(tex);
      if (root) expectOnlyMath(root);
    }
    expect(draw("速度 = \\frac{距离}{时间}")!.textContent).toContain("距离");
    for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
  });

  it("bounds what one formula and one run of prose can cost", () => {
    expect(drawFormula("x".repeat(MAX_FORMULA_CHARS), true)).not.toBeNull();
    expect(drawFormula("x".repeat(MAX_FORMULA_CHARS + 1), true)).toBeNull();
    expect(drawFormula(`\\begin{matrix}${"&".repeat(4_000)}\\end{matrix}`, true)).toBeNull();
    expect(draw("\\rule{99999em}{1em}")).toBeNull();
    expect(draw("a \\hspace{99999em} b")!.querySelector("mspace")!.getAttribute("width")).toBe("10em");

    const long = `\\(${"x + ".repeat(1_000)}x\\)`;
    const { root } = answer(Array.from({ length: 20 }, () => long).join("\n\n"));
    const drawnChars = [...root.querySelectorAll("span[data-formula]")].reduce((sum, formula) => sum + formula.getAttribute("data-formula")!.length, 0);
    expect(drawnChars).toBeGreaterThan(20_000);
    expect(drawnChars).toBeLessThan(33_000);
    expect(root.querySelectorAll("[data-formula]")).toHaveLength(20);
  });
});

describe("the drawings kept for the next change", () => {
  const big = (index: number) => drawFormula(`big_${index}`, false);
  it("are bounded by their number and by their size", () => {
    const render = vi.spyOn(katex, "renderToString");
    const draws = () => render.mock.calls.length;
    drawFormula("kept", false);
    drawFormula("kept", false);
    expect(draws()).toBe(1);
    for (let index = 0; index < 511; index++) drawFormula(`k_{${index}}`, false);
    drawFormula("kept", false);
    expect(draws()).toBe(512);
    for (let index = 511; index < 1_100; index++) drawFormula(`k_{${index}}`, false);
    const before = draws();
    drawFormula("kept", false);
    expect(draws()).toBe(before + 1);

    render.mockReturnValue(`<span class="katex"><math><mtext>${"x".repeat(100_000)}</mtext></math></span>`);
    for (let index = 0; index < 70; index++) big(index);
    const drawn = draws();
    for (let index = 0; index < 70; index++) big(index);
    expect(draws()).toBe(drawn);
    for (let index = 70; index < 100; index++) big(index);
    big(99);
    expect(draws()).toBe(drawn + 30);
    big(0);
    expect(draws()).toBe(drawn + 31);
  });
});

describe("formulas in an answer", () => {
  it("shows the source as code first, then the drawing in its place", () => {
    const text = "The delay is $x < y$ & more:\n\n\\[\nd = \\min(b)\n\\]\n\nDone.";
    const before = answer(text, false);
    expect(before.root.querySelectorAll("math")).toHaveLength(0);
    expect([...before.root.querySelectorAll("p > code.zeros-md-formula")].map((code) => code.textContent)).toEqual(["$x < y$", "\\[\nd = \\min(b)\n\\]"]);
    const after = answer(text);
    expect([...after.root.querySelectorAll<HTMLElement>("p > span.zeros-md-formula")].map((span) => span.dataset.formula)).toEqual(["$x < y$", "\\[\nd = \\min(b)\n\\]"]);
    expect(after.root.querySelectorAll("math")).toHaveLength(2);
    expect(after.root.querySelectorAll(".zeros-md-formula-display > math[display=block]")).toHaveLength(1);
  });

  it("leaves segments without a formula the same objects", () => {
    const { segments } = answer("No formula, just $5.\n\n```ts\nconst a = 1;\n```\n\nWith $x$.", false);
    const drawn = drawFormulas(segments, drawFormula);
    expect(drawn.map((segment, index) => segment === segments[index])).toEqual([true, true, false]);
  });

  it("changes nothing for the callers that don't ask for formulas", () => {
    expect(renderMarkdownSegments("A \\(x\\) and $y$ and $$z$$")).toEqual([{ type: "html", html: "<p>A (x) and $y$ and $$z$$</p>\n" }]);
  });

  it("does not cut an answer full of formulas, and still cuts one full of tags", () => {
    const { root } = answer(Array.from({ length: 1_200 }, (_, index) => `$x_{${index}} = \\frac{a}{b}$`).join(" and ") + "\n\nThe end.");
    expect(root.querySelectorAll("math")).toHaveLength(500);
    expect(root.querySelectorAll("p > code:not([data-formula])")).toHaveLength(700);
    expect(root.textContent).toContain("The end.");
    expect(root.textContent).not.toContain("shortened");
    const tags = answer(`$x$ ${"<b>a</b>".repeat(2_000)} The end.`);
    expect(tags.root.textContent).not.toContain("The end.");
    const many = answer(`${"$x$ ".repeat(5_000)} The end.`);
    expect(many.root.textContent).not.toContain("The end.");
  });

  it("keeps formulas beside links, file names and tables", () => {
    const { root } = answer("| a | b |\n| - | - |\n| $x | y$ |\n| $w$ | `src/a.ts` |\n| $z$ | [site](https://example.test) |\n\nAt `src/b.ts`, $n$.");
    expect([...root.querySelectorAll<HTMLElement>("[data-formula]")].map((formula) => formula.dataset.formula)).toEqual(["$w$", "$z$", "$n$"]);
    expect(root.querySelector(".zeros-md-table-wrap td a")!.getAttribute("href")).toBe("https://example.test");
    expect(root.querySelectorAll(".zeros-md-filepath")).toHaveLength(2);
  });
});

describe("hostile formulas", () => {
  const payloads = [
    "<img src=x onerror=alert(1)>", "<script>alert(1)</script>", "</math><img src=x onerror=alert(1)>", "\"><img src=x onerror=alert(1)>",
    "\\text{</mtext></math><img src=x onerror=alert(1)>}", "\\text{<style><!--</style><img src=x onerror=alert(1)>}", "\\text{<mglyph><style></math><img src onerror=alert(1)>}",
    "\\text{</annotation><annotation-xml encoding=\"text/html\"><img src=x onerror=alert(1)></annotation-xml>}", "\\text{&lt;img src=x onerror=alert(1)&gt;}",
    "\\text{<!--><img src=x onerror=alert(1)>-->}", "\\text{]]><img src=x onerror=alert(1)>}", "\\unicode{<}", "\\char\"3C img src=x onerror=alert(1)\\char\"3E",
    "\\color{red;background:url(https://example.test)} x", "\\color{\"onclick=alert(1)} x", "\\textcolor{blue;}{x}", "\\operatorname{<b onclick=alert(1)>}",
  ];
  it.each(payloads)("never turns %s into an element", (payload) => {
    for (const text of [`A \\(${payload} = 1\\) b`, `\\[\n${payload} = 1\n\\]`, `$$${payload}$$`, `$x_1 ${payload}$`]) {
      for (const drawn of [false, true]) {
        const { html, root } = answer(text, drawn);
        for (const element of root.querySelectorAll("*")) for (const { name } of element.attributes) expect(name).not.toMatch(/^on|^style$|^src$/);
        for (const math of root.querySelectorAll("math")) expectOnlyMath(math.parentElement!);
        // The markup means the same after another trip through the parser.
        expect(parsed(root.innerHTML).innerHTML).toBe(root.innerHTML);
        expect(parsed(html).isEqualNode(root)).toBe(true);
      }
    }
  });

  it("holds even if the drawing library returned hostile markup", () => {
    const hostile = [
      "<math><annotation-xml encoding=\"text/html\"><img src=x onerror=alert(1)></annotation-xml><mi>x</mi></math>",
      "<math><mi href=\"javascript:alert(1)\" xlink:href=\"javascript:alert(1)\" onclick=\"alert(1)\" style=\"position:fixed\" id=\"a\">x</mi></math>",
      "<math><mtext><table><mglyph><style><!--</style><img title=\"--&gt;&lt;img src=1 onerror=alert(1)&gt;\"></table></mtext></math>",
      "<math><mtext><img src=x onerror=alert(1)><a href=\"https://example.test\">x</a><style>*{display:none}</style></mtext></math>",
      "<math><semantics><mi>x</mi><annotation encoding=\"application/x-tex\"><b>x</b></annotation></semantics></math>",
      "<math><maction actiontype=\"statusline\" href=\"a\"><mi>x</mi></maction><mspace width=\"1em\" background=\"a\"/></math>",
      "<math><mi>x</mi></math><img src=x onerror=alert(1)>", "<math><svg><foreignObject><img src=x onerror=alert(1)></foreignObject></svg></math>",
    ];
    for (const [index, markup] of hostile.entries()) {
      vi.spyOn(katex, "renderToString").mockReturnValue(`<span class="katex">${markup}</span>`);
      const drawn = drawFormula(`hostile_${index}`, true);
      if (drawn === null) continue;
      const root = parsed(drawn);
      expectOnlyMath(root);
      expect(root.innerHTML).toBe(drawn);
      expect(root.textContent).not.toContain("alert");
    }
  });
});
