import { describe, expect, it } from "vitest";
import { designMarkedTextHtml, designRunsText, designTextKeeps } from "../design-marked-text";
import { readDesignMarkedText } from "../design-marked-text-source";
import {
  designWordLook, designWordToggle, styleDesignWords, type DesignMarkStyles, type DesignStyledText, type DesignWordBase, type DesignWordProperty,
} from "../design-word-styles";

const keeps = designTextKeeps("normal");
const base: DesignWordBase = {
  look: { "font-family": "Inter, sans-serif", "font-size": "20px", "font-weight": "400", "font-style": "normal", "text-decoration": "none", color: "rgb(0, 0, 0)" },
  written: {}, fixed: false,
};
const open = (inside: string, styles: DesignMarkStyles = {}): DesignStyledText => {
  const { runs, marks } = readDesignMarkedText(
    `<!doctype html><html><head></head><body><p data-oid="text">${inside}</p></body></html>`, "home.html", "text", keeps)!;
  return { runs, marks, styles, layer: {} };
};
const html = (text: DesignStyledText) => designMarkedTextHtml({ ...text, keeps });
const find = (text: DesignStyledText, words: string) => {
  const start = designRunsText(text.runs).indexOf(words);
  return { start, end: start + words.length };
};
const style = (text: DesignStyledText, words: string, property: DesignWordProperty, value: string | null, painted = value ?? "", on = base) =>
  styleDesignWords(text, on, find(text, words), { property, to: value === null ? null : { value, painted } });
const look = (text: DesignStyledText, words: string, on = base) => designWordLook(text, on, find(text, words));
const press = (text: DesignStyledText, words: string, property: "font-weight" | "font-style" | "text-decoration", on = base) =>
  styleDesignWords(text, on, find(text, words), designWordToggle(look(text, words, on), property));

describe("styling single words", () => {
  it("adds the element a person would write, and takes it off again", () => {
    const text = open("One two three");
    const bold = press(text, "two", "font-weight");
    expect(html(bold)).toBe("One <strong>two</strong> three");
    expect(html(press(bold, "two", "font-style"))).toBe("One <strong><em>two</em></strong> three");
    expect(html(press(bold, "two", "text-decoration"))).toBe("One <strong><u>two</u></strong> three");
    expect(html(press(bold, "two", "font-weight"))).toBe("One two three");
  });

  it("takes a style off some letters of a styled word and leaves the rest", () => {
    const text = open(`One <b data-oid="b">two three</b> four`, { b: { fontWeight: "700" } });
    expect(html(press(text, " three", "font-weight"))).toBe(`One <b data-oid="b">two</b> three four`);
    expect(html(press(text, "wo", "font-weight"))).toBe(`One <b data-oid="b">t</b>wo<b> three</b> four`);
  });

  it("makes everything bold first where only some of it is", () => {
    const text = open(`One <b data-oid="b">two</b> three`, { b: { fontWeight: "700" } });
    expect(look(text, "One two")["font-weight"]).toMatchObject({ mixed: true });
    const all = press(text, "One two", "font-weight");
    expect(html(all)).toBe(`<strong>One </strong><b data-oid="b">two</b> three`);
    expect(look(all, "One two")["font-weight"]).toEqual({ value: "700", mixed: false });
    expect(html(press(all, "One two", "font-weight"))).toBe("One two three");
  });

  it("changes a value in its place instead of adding another element", () => {
    const text = open("One two three");
    const red = style(text, "two", "color", "#ff0000");
    expect(html(red)).toBe(`One <span style="color: #ff0000">two</span> three`);
    const large = style(red, "two", "font-size", "32px");
    expect(html(large)).toBe(`One <span style="color: #ff0000; font-size: 32px">two</span> three`);
    expect(html(style(large, "two", "color", "#00ff00"))).toBe(`One <span style="font-size: 32px; color: #00ff00">two</span> three`);
    expect(html(style(large, "two", "font-size", "20px"))).toBe(`One <span style="color: #ff0000">two</span> three`);
    expect(html(style(large, "wo", "font-size", null))).toBe(`One <span style="color: #ff0000; font-size: 32px">t</span><span style="color: #ff0000">wo</span> three`);
  });

  it("keeps an element's own names and other styles", () => {
    const text = open(`One <span data-oid="s" id="s" style="color: red; opacity: 0.5">two</span> three`, { s: { color: "rgb(255, 0, 0)", opacity: "0.5" } });
    expect(html(style(text, "two", "color", "#0000ff"))).toBe(`One <span data-oid="s" id="s" style="opacity: 0.5; color: #0000ff">two</span> three`);
    const linked = open(`One <a data-oid="a" href="pricing.html" class="x">two</a> three`, { a: { color: "rgb(0, 0, 255)" } });
    expect(html(style(linked, "two", "color", "#ff0000"))).toBe(`One <a data-oid="a" href="pricing.html" class="x"><span style="color: #ff0000">two</span></a> three`);
    const bold = open(`One <strong data-oid="b" style="color: red">two</strong> three`, { b: { color: "rgb(255, 0, 0)", fontWeight: "700" } });
    expect(html(press(bold, "two", "font-weight"))).toBe(`One <span data-oid="b" style="color: red">two</span> three`);
  });

  it("names an element once when only some words in it change", () => {
    const text = open(`<span data-oid="s" style="color: red">one <em data-oid="e" style="color: blue">two</em></span> three`,
      { s: { color: "rgb(255, 0, 0)" }, e: { color: "rgb(0, 0, 255)", fontStyle: "italic" } });
    expect(html(style(text, "one two", "color", "#0000ff"))).toBe(
      `<span style="color: #0000ff">one </span><span data-oid="s" style="color: red"><em data-oid="e" style="color: blue">two</em></span> three`);
  });

  it("leaves a style that single values can't be taken out of", () => {
    const text = open(`One <span data-oid="s" style="color: red !important">two</span> three`, { s: { color: "rgb(255, 0, 0)" } });
    expect(html(style(text, "two", "font-size", "32px"))).toBe(`One <span data-oid="s" style="color: red !important"><span style="font-size: 32px">two</span></span> three`);
  });

  it("writes a token and says which one the words read", () => {
    const text = style(open("One two three"), "two", "color", "var(--brand)", "#4169e1");
    expect(html(text)).toBe(`One <span style="color: var(--brand)">two</span> three`);
    expect(look(text, "two").color).toEqual({ value: "#4169e1", mixed: false, token: "--brand" });
    expect(look(text, "One two").color).toMatchObject({ mixed: true });
    // The same color without the token is another value.
    expect(html(style(text, "two", "color", "#4169e1"))).toBe(`One <span style="color: #4169e1">two</span> three`);
  });

  it("changes the layer when the whole text is marked", () => {
    const text = open(`One <span data-oid="s" style="font-size: 32px">two</span> three`, { s: { fontSize: "32px" } });
    const large = style(text, "One two three", "font-size", "40px");
    expect(html(large)).toBe("One two three");
    expect(large.layer).toEqual({ "font-size": { value: "40px", painted: "40px" } });
    expect(look(large, "two")["font-size"]).toEqual({ value: "40px", mixed: false });
    expect(style(large, "One two three", "font-size", "20px").layer).toEqual({});
    const fixed = style(open("One two"), "One two", "font-size", "40px", "40px", { ...base, fixed: true });
    expect(html(fixed)).toBe(`<span style="font-size: 40px">One two</span>`);
  });

  it("makes light and bold texts heavier or lighter by value", () => {
    const light = { ...base, look: { ...base.look, "font-weight": "300" } }, heavy = { ...base, look: { ...base.look, "font-weight": "700" } };
    expect(html(press(open("One two"), "two", "font-weight", light))).toBe(`One <span style="font-weight: 700">two</span>`);
    expect(html(press(open("One two"), "two", "font-weight", heavy))).toBe(`One <span style="font-weight: 400">two</span>`);
  });

  it("writes a font with quotes so that the file stays whole", () => {
    expect(html(style(open("One two"), "two", "font-family", `"Times New Roman", serif`)))
      .toBe(`One <span style="font-family: &quot;Times New Roman&quot;, serif">two</span>`);
  });
});
