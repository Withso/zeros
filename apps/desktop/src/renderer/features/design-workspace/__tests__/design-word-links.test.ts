import { describe, expect, it } from "vitest";
import { designMarkedTextHtml, designRunsText, designTextKeeps } from "../design-marked-text";
import { readDesignMarkedText } from "../design-marked-text-source";
import { designLinkEndsAt, designShownLink, designTypedLink, designWordLink, leaveDesignLink, linkDesignWords } from "../design-word-links";
import { designWordLook, designWordToggle, styleDesignWords, type DesignMarkStyles, type DesignStyledText, type DesignWordBase } from "../design-word-styles";

const keeps = designTextKeeps("normal");
const NORTH = "https://north.one/launch", SOUTH = "https://south.one";
const LINE = { textDecoration: "underline" };
const base: DesignWordBase = {
  look: { "font-family": "Inter", "font-size": "20px", "font-weight": "400", "font-style": "normal", "text-decoration": "none", color: "black" },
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
const link = (text: DesignStyledText, words: string, address: string, color?: string) => linkDesignWords(text, find(text, words), address, color ? { color } : {});
const color = (text: DesignStyledText, words: string, value: string) =>
  styleDesignWords(text, base, find(text, words), { property: "color", to: { value, painted: value } });
const underline = (text: DesignStyledText, words: string) =>
  styleDesignWords(text, base, find(text, words), designWordToggle(designWordLook(text, base, find(text, words)), "text-decoration"));

describe("links on single words", () => {
  it("makes marked words a link that keeps their color, and ends it again", () => {
    const text = open("One two three"), linked = link(text, "two", NORTH);
    expect(html(linked)).toBe(`One <a href="${NORTH}" style="color: inherit">two</a> three`);
    expect(designWordLink(linked, find(linked, "two"))).toEqual({ address: NORTH, mixed: false });
    expect(designWordLink(linked, find(linked, "One two"))).toEqual({ address: "", mixed: true });
    expect(html(link(linked, "two", ""))).toBe("One two three");
    expect(link(linked, "two", NORTH)).toBe(linked);
    expect(link(text, "two", "")).toBe(text);
  });

  it("leaves the color to a design that has one for its links", () => {
    expect(html(link(open("One two three"), "two", NORTH, "tomato"))).toBe(`One <a href="${NORTH}">two</a> three`);
  });

  it("leaves the spaces marked beside the words out", () => {
    expect(html(link(open("One two three"), " two ", NORTH))).toBe(`One <a href="${NORTH}" style="color: inherit">two</a> three`);
  });

  it("is one link over words that look different, inside what they share", () => {
    const text = open(`<b data-oid="b">One <i data-oid="i">two</i> three</b> four`, { b: { fontWeight: "700" }, i: { fontStyle: "italic" } });
    expect(html(link(text, "two three", NORTH))).toBe(`<b data-oid="b">One <a href="${NORTH}" style="color: inherit"><i data-oid="i">two</i> three</a></b> four`);
    expect(html(link(text, "three four", NORTH)))
      .toBe(`<b data-oid="b">One <i data-oid="i">two</i> </b><a href="${NORTH}" style="color: inherit"><b>three</b> four</a>`);
  });

  it("changes only the address of a link and keeps the rest of it", () => {
    const text = open(`One <a data-oid="l" class="more" target="_blank" href="${NORTH}" style="color: tomato"><b data-oid="b">two</b></a> three`, { l: LINE, b: {} });
    const moved = link(text, "two", SOUTH);
    expect(html(moved)).toBe(`One <a data-oid="l" href="${SOUTH}" target="_blank" class="more" style="color: tomato"><b data-oid="b">two</b></a> three`);
    expect(html(link(text, "two", ""))).toBe(`One <span data-oid="l" class="more" style="color: tomato"><b data-oid="b">two</b></span> three`);
  });

  it("writes an address that isn't changed as the file has it", () => {
    const inside = `One <a data-oid='l' href='pricing.html?a=1&b=2#top'>two</a> three`;
    expect(html(open(inside, { l: LINE }))).toBe(inside);
    expect(designWordLink(open(inside), { start: 4, end: 7 }).address).toBe("pricing.html?a=1&b=2#top");
  });

  it("takes some words of a link out, and joins two links to one", () => {
    const text = open(`<a data-oid="l" href="${NORTH}">One two</a> <a data-oid="m" href="${SOUTH}">three</a>`, { l: LINE, m: LINE });
    expect(html(link(text, "two", ""))).toBe(`<a data-oid="l" href="${NORTH}">One </a>two <a data-oid="m" href="${SOUTH}">three</a>`);
    expect(html(link(text, "One two three", SOUTH))).toBe(`<a data-oid="l" href="${SOUTH}">One two three</a>`);
  });

  it("gives a style that can't be taken apart on as it is", () => {
    const text = open(`One <a data-oid="l" href="${NORTH}" style="color: tomato !important">two</a>`, { l: LINE });
    expect(html(link(text, "two", SOUTH))).toBe(`One <a data-oid="l" href="${SOUTH}" style="color: tomato !important">two</a>`);
  });

  it("puts a color and the line on the link itself, and on some of its words inside it", () => {
    const text = link(open("One two three"), "two three", NORTH);
    expect(html(color(text, "two three", "tomato"))).toBe(`One <a href="${NORTH}" style="color: tomato">two three</a>`);
    expect(html(color(text, "three", "tomato"))).toBe(`One <a href="${NORTH}" style="color: inherit">two <span style="color: tomato">three</span></a>`);
    const plain = underline(text, "two three");
    expect(html(plain)).toBe(`One <a href="${NORTH}" style="color: inherit; text-decoration: none">two three</a>`);
    expect(html(underline(plain, "two three"))).toBe(`One <a href="${NORTH}" style="color: inherit; text-decoration: underline">two three</a>`);
  });

  it("stays one link where some of its words get what the words around it have, or another look than theirs", () => {
    const styles = { b: { color: "blue", fontWeight: "700" }, l: { ...LINE, color: "blue" } };
    const around = `<b data-oid="b" style="color: blue">big `, own = `<a data-oid="l" href="${NORTH}" style="color: blue">`, text = open(`${around}${own}our plan</a></b>`, styles);
    expect(html(color(text, "our", "black"))).toBe(`${around}${own}<span style="color: black">our</span> plan</a></b>`);
    expect(html(color(text, "big our", "black"))).toBe(`<b>big </b><b data-oid="b" style="color: blue">${own}<span style="color: black">our</span> plan</a></b>`);
    const plain = `<a data-oid="l" href="${NORTH}">`;
    expect(html(color(open(`${around}${plain}our plan</a></b>`, { b: styles.b, l: LINE }), "plan", "black"))).toBe(`${around}${plain}our <span style="color: black">plan</span></a></b>`);
    const regular = open(`<b data-oid="b">big ${plain}our plan</a></b>`, { b: { fontWeight: "700" }, l: LINE });
    expect(html(styleDesignWords(regular, base, find(regular, "our"), { property: "font-weight", to: { value: "400", painted: "400" } })))
      .toBe(`<b data-oid="b">big ${plain}<span style="font-weight: 400">our</span> plan</a></b>`);
  });

  it("knows where a link ends", () => {
    const text = link(open("One two three"), "two", NORTH);
    expect([0, 3, 4, 5, 7, 8, 13].filter((at) => designLinkEndsAt(text, at))).toEqual([7]);
  });

  it("gives what is typed after it nothing of its own", () => {
    const text = open(`<b data-oid="b">One <a data-oid="l" href="${NORTH}" style="color: tomato"><i data-oid="i">two,</i></a></b>`, { b: {}, l: LINE, i: {} });
    expect(html(leaveDesignLink(text, find(text, ",")))).toBe(`<b data-oid="b">One <a data-oid="l" href="${NORTH}" style="color: tomato"><i data-oid="i">two</i></a>,</b>`);
  });
});

describe("an address as a person types it", () => {
  it("becomes one a browser understands", () => {
    expect(["", "north.one/launch", " example.com ", "example.com:8080/a?b#c", "münchen.de", "me@example.com", "http://example.com", "tel:+4930", "#top", "pricing.html", "pages/pricing.html#a", "../pricing.html"].map((typed) => designTypedLink(typed, "pages/home.html")))
      .toEqual(["", NORTH, "https://example.com", "https://example.com:8080/a?b#c", "https://münchen.de", "mailto:me@example.com", "http://example.com", "tel:+4930", "#top", "pricing.html", "pages/pricing.html#a", "../pricing.html"]);
    for (const other of ["north", "javascript:alert(1)", "data:text/html,x", "a b.com", "1.5", "//example.com", "file:///a.html", "https://me:word@example.com", "../../../etc/passwd", "../../pricing.html"])
      expect(designTypedLink(other, "pages/home.html"), other).toBeNull();
  });

  it("is shown without what everybody knows", () => {
    expect([NORTH, "mailto:me@example.com", "http://example.com", "#top", "https://localhost", ""].map((address) => designShownLink(address, "home.html")))
      .toEqual(["north.one/launch", "me@example.com", "http://example.com", "#top", "https://localhost", ""]);
  });
});
