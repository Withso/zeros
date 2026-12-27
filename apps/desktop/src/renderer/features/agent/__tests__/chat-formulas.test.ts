// @vitest-environment jsdom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatSelectionMarkdown } from "../chat-selection-markdown";
import { copyFormulaSources, formulaSourceCopy, readChatSelection } from "../chat-selection";
import { LocalLinksContext } from "../local-links/context";
import { createStreamingMarkdownRenderer, renderMarkdownSegments } from "../markdown";
import { TextMessage } from "../renderers/text-message";
import type { RendererContext } from "../renderers/types";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

const library = vi.hoisted(() => ({ imports: 0 }));
vi.mock("katex", async (importOriginal) => {
  library.imports++;
  return importOriginal();
});

const answer = [
  "Retry *after* $d_n = b \\cdot 2^{n}$ seconds, up to $60:",
  "",
  "\\[",
  "d_n = \\min(b, 60)",
  "\\]",
  "",
  "| Name | Value |",
  "| - | - |",
  "| \\(b\\) | base |",
  "",
  "Then stop.",
].join("\n");
const ctx = { isStreaming: false, attachmentImagesActive: false, chatId: "chat" } as RendererContext;
const message = (id: string, text: string) => ({ id, kind: "text" as const, role: "agent" as const, createdAt: 1, text });

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const show = (...texts: string[]) => act(async () => root.render(h(TooltipProvider, null,
  h("div", { onCopy: copyFormulaSources }, texts.map((text, index) =>
    h(TextMessage, { key: index, message: message(`m${index}`, text), ctx }))))));
const drawn = () => vi.waitFor(async () => {
  await act(async () => {});
  expect(host.querySelector("math")).not.toBeNull();
});

function select(start: Node, startOffset: number, end: Node, endOffset: number): Range {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}
const all = (element: Element) => select(element, 0, element, element.childNodes.length);
function copy(target: Element) {
  const data = new Map<string, string>();
  const event = Object.assign(new Event("copy", { bubbles: true, cancelable: true }),
    { clipboardData: { setData: (type: string, value: string) => data.set(type, value) } });
  act(() => void target.dispatchEvent(event));
  return { data, prevented: event.defaultPrevented };
}

describe("formulas in the chat", () => {
  // Runs first: later tests load the library for good.
  it("loads the drawing library only once an answer has a formula, and only that answer changes", async () => {
    await show("It costs $5 or $6, see `$PATH`.", "Plain.");
    expect(library.imports).toBe(0);
    const plain = host.querySelector(".zeros-md-prose")!;
    const before = plain.firstChild;
    const redraws = vi.fn();
    new MutationObserver(redraws).observe(plain, { childList: true, subtree: true, characterData: true, attributes: true });

    await show("It costs $5 or $6, see `$PATH`.", answer);
    expect(host.querySelectorAll("code.zeros-md-formula")).toHaveLength(3);
    expect(host.querySelector("code.zeros-md-formula")!.textContent).toBe("$d_n = b \\cdot 2^{n}$");
    await drawn();
    expect(host.querySelectorAll("math")).toHaveLength(3);
    expect(host.querySelectorAll("code.zeros-md-formula")).toHaveLength(0);
    expect(plain.firstChild).toBe(before);
    expect(redraws).not.toHaveBeenCalled();

    await show(answer, answer);
    expect(host.querySelectorAll("math")).toHaveLength(6);
    expect(library.imports).toBe(1);
  });

  it("draws beside local links", async () => {
    const links = { enabled: true, cloud: false, computers: false, scheme: "zeros" } as never;
    await act(async () => root.render(h(TooltipProvider, null, h(LocalLinksContext.Provider, { value: links },
      h(TextMessage, { message: message("m", "See zeros://open?chat=abc for $x_1$."), ctx })))));
    await drawn();
    const math = host.querySelector("[data-formula] > math")!;
    expect(math.namespaceURI).toBe("http://www.w3.org/1998/Math/MathML");
    expect(math.querySelector("msub")!.textContent).toBe("x1");
  });

  it("leaves a message the person wrote alone", async () => {
    await act(async () => root.render(h(TooltipProvider, null,
      h(TextMessage, { message: { ...message("m", "What is $x_1$?"), role: "user" as const }, ctx }))));
    expect(host.querySelector("[data-formula]")).toBeNull();
    expect(host.textContent).toContain("$x_1$");
  });
});

describe("copying formulas", () => {
  const prose = () => host.querySelector(".zeros-md-prose")!;
  beforeEach(async () => {
    await show(answer);
    await drawn();
  });

  it("gives a selection its original formulas as Markdown", () => {
    expect(chatSelectionMarkdown(all(prose()))).toBe(
      "Retry *after* $d_n = b \\cdot 2^{n}$ seconds, up to $60:\n\n\\[\nd_n = \\min(b, 60)\n\\]\n\n| Name | Value |\n| --- | --- |\n| \\(b\\) | base |\n\nThen stop.");
  });

  it("comes back as the same formulas", () => {
    const copied = chatSelectionMarkdown(all(prose()));
    const formulas = (text: string) => renderMarkdownSegments(text, { formulas: true, breaks: true })
      .flatMap((segment) => segment.type === "html" ? segment.formulas?.list ?? [] : []);
    expect(formulas(copied).map((formula) => formula.source)).toEqual(formulas(answer).map((formula) => formula.source));
  });

  it("takes a whole formula for a selection that starts, ends or stays inside one", () => {
    const [inline] = prose().querySelectorAll("math");
    const letters = document.createTreeWalker(inline, NodeFilter.SHOW_TEXT);
    const first = letters.nextNode()!;
    const second = letters.nextNode()!;
    const after = inline.parentElement!.nextSibling!;
    expect(chatSelectionMarkdown(select(first, 0, second, 1))).toBe("$d_n = b \\cdot 2^{n}$");
    expect(formulaSourceCopy(select(first, 0, second, 1))!.text).toBe("$d_n = b \\cdot 2^{n}$");
    expect(chatSelectionMarkdown(select(second, 0, after, 8))).toBe("$d_n = b \\cdot 2^{n}$ seconds");
    expect(formulaSourceCopy(select(second, 0, after, 8))!.text).toBe("$d_n = b \\cdot 2^{n}$ seconds");
  });

  it("puts the original formula on the ordinary clipboard", () => {
    const paragraph = prose().querySelector("p")!;
    const size = host.innerHTML.length;
    all(paragraph);
    const { data, prevented } = copy(paragraph);
    expect(prevented).toBe(true);
    expect(data.get("text/plain")).toBe("Retry after $d_n = b \\cdot 2^{n}$ seconds, up to $60:");
    expect(data.get("text/html")).toContain("<em>after</em>");
    expect(data.get("text/html")).not.toContain("<math");
    expect(host.innerHTML).toHaveLength(size);
    expect(document.getSelection()!.toString()).not.toBe("");
  });

  it("copies a table with its formulas as written, without its copy button", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Table actions"] button')!.click());
    expect(writeText).toHaveBeenCalledWith("| Name | Value |\n| - | - |\n| \\(b\\) | base |");
    all(prose());
    const html = copy(prose()).data.get("text/html");
    expect(html).toContain("<table>");
    expect(html).not.toContain("<button");
  });

  it("leaves a selection without a formula to the browser", () => {
    const last = prose().lastElementChild!;
    all(last);
    expect(copy(last)).toEqual({ data: new Map(), prevented: false });
    document.getSelection()!.removeAllRanges();
    expect(copy(last).prevented).toBe(false);
  });

  it("quotes the original formula in a reply", () => {
    all(prose().querySelector("p")!);
    const selection = readChatSelection(host);
    expect(selection?.quote).toBe("Retry after $d_n = b \\cdot 2^{n}$ seconds, up to $60:");
    expect(selection?.markdown).toBe("Retry *after* $d_n = b \\cdot 2^{n}$ seconds, up to $60:");
    all(prose().lastElementChild!);
    expect(readChatSelection(host)?.quote).toBe("Then stop.");
  });
});

describe("formulas in a live answer", () => {
  const options = { breaks: true, formulas: true };
  it("never changes a finished paragraph while a later one is written", () => {
    const parse = createStreamingMarkdownRenderer(options);
    let finished: string[] = [];
    for (let length = 1; length <= answer.length; length++) {
      const text = answer.slice(0, length);
      const html = parse(text).map((segment) => segment.type === "html" ? segment.html : "").join("");
      const blocks = Array.from(new DOMParser().parseFromString(html, "text/html").body.children, (block) => block.outerHTML);
      const complete = blocks.slice(0, -1);
      expect(complete.slice(0, finished.length), text).toEqual(finished);
      finished = complete;
    }
    expect(parse(`${answer}\n`)).toEqual(renderMarkdownSegments(`${answer}\n`, options));
  });

  it("keeps an unclosed formula as code, one element that only grows", () => {
    const parse = createStreamingMarkdownRenderer(options);
    const text = "The delay:\n\n\\[\nd_n = \\min\\left(b \\cdot 2^{n}, 60\\right)\n\\]";
    const from = text.indexOf("\\[") + 2;
    for (let length = from; length < text.length; length++) {
      const [segment] = parse(text.slice(0, length));
      const body = new DOMParser().parseFromString(segment.type === "html" ? segment.html : "", "text/html").body;
      expect(body.children).toHaveLength(2);
      const [code] = body.children[1].children;
      expect(code.className).toBe("zeros-md-formula zeros-md-formula-display");
      expect(text.slice(from - 2, length)).toContain(code.textContent);
      expect(code.textContent!.length).toBeGreaterThanOrEqual(length - from);
    }
  });

  it("keeps reusing a finished code block behind a formula", () => {
    const parse = createStreamingMarkdownRenderer(options);
    const prefix = "Given \\(x\\):\n\n\\[\nx = 1\n\\]\n\n```ts\nconst a = 1;\n```\n\n";
    const first = parse(`${prefix}Tail`);
    const next = parse(`${prefix}Tail grows with $y$ now`);
    expect(next[0]).toBe(first[0]);
    expect(next[1]).toBe(first[1]);
    expect(next).toEqual(renderMarkdownSegments(`${prefix}Tail grows with $y$ now`, options));
  });
});
