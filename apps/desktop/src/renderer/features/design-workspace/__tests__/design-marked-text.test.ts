import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails, DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import type { DesignFrameRuntimeConnection } from "../../../platform/bridge/design-frame-runtime";
import {
  designMarkedTextAround, designMarkedTextHtml, designRunsText, designTextKeeps, isDesignMarkedText, replaceDesignTextRuns,
  type DesignMarkedText,
} from "../design-marked-text";
import { readDesignMarkedTextEdit } from "../design-marked-text-edit";
import { readDesignMarkedText } from "../design-marked-text-source";
import { designFrameDocumentCache, designFrameDocumentKey } from "../state/design-workspace-cache";

const page = (inside: string, tag = "p", attributes = "") =>
  `<!doctype html><html><head></head><body><main data-oid="main"><${tag} data-oid="text"${attributes}>${inside}</${tag}></main></body></html>`;
const read = (inside: string, whiteSpace = "normal", source = page(inside)) =>
  readDesignMarkedText(source, "home.html", "text", designTextKeeps(whiteSpace));
const words = (text: DesignMarkedText | null) => text?.runs.map((run) => [run.text, ...run.marks]);
const change = (text: DesignMarkedText, start: number, end: number, put = "") =>
  designMarkedTextHtml({ ...text, runs: replaceDesignTextRuns(text.runs, start, end, put) });

const STYLED = `
    A <b data-oid="bold">decisive</b> launch for <em data-oid="soft" id="soft" style='color: red'>teams
    <strong data-oid="strong" class="x">building</strong></em> &amp; more.
  `;

describe("a text with styled words", () => {
  it("is read as a browser shows it, with the marks on every word", () => {
    expect(words(read(STYLED))).toEqual([
      ["A "], ["decisive", "bold"], [" launch for "], ["teams ", "soft"], ["building", "soft", "strong"], [" & more."],
    ]);
  });

  it("goes back into the file with its own tags", () => {
    expect(designMarkedTextHtml(read(STYLED)!)).toBe(
      `A <b data-oid="bold">decisive</b> launch for <em data-oid="soft" id="soft" style='color: red'>teams <strong data-oid="strong" class="x">building</strong></em> &amp; more.`,
    );
  });

  it("gives words without an id in the file the one the canvas uses", () => {
    const text = read("One <b>two</b> three")!;
    const [mark] = Object.keys(text.marks);
    expect(mark).toMatch(/^o-/);
    expect(designMarkedTextHtml(text)).toBe("One <b>two</b> three");
  });

  it("keeps every other style through a cut, a join and a paste", () => {
    const text = read("One <b data-oid=\"b\">two</b> three <i data-oid=\"i\">four</i> five")!;
    // "o three fo" goes: what is left of the bold word meets the rest of the italic one.
    expect(change(text, 6, 16)).toBe(`One <b data-oid="b">tw</b><i data-oid="i">ur</i> five`);
    expect(change(text, 4, 7)).toBe(`One  three <i data-oid="i">four</i> five`.replace("One  ", "One \u00a0"));
    expect(change(text, 6, 16, "<b onclick=x>")).toBe(`One <b data-oid="b">tw&lt;b onclick=x&gt;</b><i data-oid="i">ur</i> five`);
    expect(change(text, 0, 0, "So ")).toBe(`So One <b data-oid="b">two</b> three <i data-oid="i">four</i> five`);
  });

  it("names a word once when other words split it", () => {
    const text = read(STYLED)!, soft = text.runs.findIndex((run) => run.marks[0] === "soft");
    const runs = [...text.runs.slice(0, soft + 1), { text: "plain ", marks: [] }, ...text.runs.slice(soft + 1)];
    expect(designMarkedTextHtml({ ...text, runs })).toContain(
      `<em data-oid="soft" id="soft" style='color: red'>teams </em>plain <em style="color: red"><strong data-oid="strong" class="x">building</strong></em>`,
    );
  });

  it("takes a style away with its last letter, but leaves the file's own spaces alone", () => {
    const text = read("On <b data-oid=\"b\">surface <i data-oid=\"i\">two</i></b> three")!;
    expect(change(text, 3, 14)).toBe("On  three".replace("  ", " \u00a0"));
    expect(change(text, 3, 11)).toBe(`On <b data-oid="b"><i data-oid="i">two</i></b> three`);
    expect(change(text, 3, 10)).toBe(`On <b data-oid="b">\u00a0<i data-oid="i">two</i></b> three`);
    const alone = read("On <b data-oid=\"b\">surface </b>three")!;
    expect(change(alone, 3, 10)).toBe("On \u00a0three");
    const spaced = "On<mark data-oid=\"m\"> </mark>air";
    expect(designMarkedTextHtml(read(spaced)!)).toBe(spaced);
    expect(change(read(spaced)!, 3, 6, "land")).toBe(`On<mark data-oid="m"> land</mark>`);
    expect(read("On <mark data-oid=\"m\"> </mark>air")).toBeNull();
    expect(read("<b data-oid=\"b\"> </b>")).toBeNull();
  });

  it("writes line breaks and spaces so that the layer shows them", () => {
    const plain = read("One <b data-oid=\"b\">two</b>")!;
    expect(change(plain, 7, 7, "\nthree  four")).toBe(`One <b data-oid="b">two<br>three \u00a0four</b>`);
    const kept = read("One\n <b data-oid=\"b\">two</b>", "pre-wrap")!;
    expect(designRunsText(kept.runs)).toBe("One\n two");
    expect(change(kept, 8, 8, "\nthree  four")).toBe(`One\n <b data-oid="b">two\nthree  four</b>`);
    const lines = read("One  \n <b data-oid=\"b\">two</b>", "pre-line")!;
    expect(designRunsText(lines.runs)).toBe("One\ntwo");
    expect(designRunsText(read("One <br> two<br/>")!.runs)).toBe("One\ntwo\n");
  });

  it("is left alone when saving it could lose something", () => {
    for (const inside of [
      "One <b></b> two", "One <b> </b> two", "One <!-- note --> <b>two</b>", "One <img src=\"a.png\"> two", "One <b>two</b> {{name}}",
      "One <br class=\"wide\"> two", "One <b>two", "One <b data-zd-if=\"on\">two</b>", "One <b><img src=\"a.png\"></b>",
      "One <a href=\"//example.com\">two</a>", "One <b onclick=\"x()\">two</b>", "", " ",
    ]) expect(read(inside), inside).toBeNull();
    expect(read(`${"long ".repeat(2_001)}<b>text</b>`)).toBeNull();
    expect(readDesignMarkedText(page("One <b>two</b>"), "home.html", "other", designTextKeeps("normal"))).toBeNull();
  });
});

describe("how its words are painted", () => {
  it("keeps what a word says itself, also where the words around it say the same", async () => {
    const source = page(`<b data-oid="b" style="color: blue">One <i data-oid="own" style="color: blue">two</i> <i data-oid="same">three</i> <i data-oid="follows" style="color: inherit">four</i></b>`);
    const layer = (oid: string, color: string, own?: string) => ({
      oid, tag: "i", rect: { width: 100 }, styles: { display: "inline", color, whiteSpace: "normal" },
      ...(own ? { authoredStyleProperties: ["color"], authoredStyles: { color: { value: own } } } : { authoredStyleProperties: [] }),
    }) as unknown as DesignRuntimeNodeDetails;
    const layers = [layer("b", "blue", "blue"), layer("own", "blue", "blue"), layer("same", "blue"), layer("follows", "blue", "inherit")];
    const runtime = { getNodeDetails: async (id: string) => layers.find(({ oid }) => oid === id)! } as unknown as DesignFrameRuntimeConnection;
    const frame = { file: "home.html", sourceVersion: "1" };
    designFrameDocumentCache.setData(designFrameDocumentKey("w", frame.file, frame.sourceVersion), { source, srcDoc: "", tree: [] } as never);
    const edit = await readDesignMarkedTextEdit({ workspaceId: "w", frame, details: layer("text", "black"), runtime, fixed: false });
    expect(Object.entries(edit!.styles).map(([id, { color }]) => [id, color])).toEqual([["b", "blue"], ["own", "blue"], ["same", undefined], ["follows", undefined]]);
  });
});

const node = (oid: string, tag: string, children: DesignRuntimeTreeNode[] = [], more: Partial<DesignRuntimeTreeNode> = {}): DesignRuntimeTreeNode =>
  ({ oid, tag, name: oid, text: null, visible: true, children, ...more });

describe("which layers are such a text", () => {
  const bold = node("bold", "b", [], { text: "two" });
  it("takes a text whose layers only style words", () => {
    expect(isDesignMarkedText(node("p", "p", [bold]))).toBe(true);
    expect(isDesignMarkedText(node("p", "p", [node("br", "br")], { text: "One" }))).toBe(true);
    expect(isDesignMarkedText(node("div", "div", [bold], { text: "One" }))).toBe(true);
  });
  it("leaves boxes, rows, plain texts and components alone", () => {
    expect(isDesignMarkedText(node("div", "div", [bold]))).toBe(false);
    expect(isDesignMarkedText(node("p", "p", [bold], { display: "flex" }))).toBe(false);
    expect(isDesignMarkedText(node("p", "p"))).toBe(false);
    expect(isDesignMarkedText(node("p", "p", [node("card", "zd-card")]))).toBe(false);
    expect(isDesignMarkedText(node("p", "p", [node("b", "b", [node("box", "div")])]))).toBe(false);
  });
  it("finds the whole text around a word", () => {
    const tree = [node("main", "main", [node("p", "p", [node("em", "em", [bold], { text: "x" })]), node("plain", "span")])];
    expect(designMarkedTextAround(tree, "bold")).toBe("p");
    expect(designMarkedTextAround(tree, "p")).toBe("p");
    expect(designMarkedTextAround(tree, "plain")).toBeNull();
    expect(designMarkedTextAround(tree, "gone")).toBeNull();
  });
});
