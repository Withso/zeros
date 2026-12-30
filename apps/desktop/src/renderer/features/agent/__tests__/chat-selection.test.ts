// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { chatSelectionMarkdown } from "../chat-selection-markdown";
import {
  chatAttachmentName,
  deferredTurnsIntersectingRange,
  formatReply,
  INLINE_QUOTE_CHARACTER_LIMIT,
  normalizeSelectionText,
  parseReply,
  placePopup,
  POPUP_EDGE,
  POPUP_GAP,
  previewText,
  readChatSelection,
  replyMessage,
  replySendBlocker,
} from "../chat-selection";

const bounds = { top: 100, bottom: 700, left: 200, right: 1000 };
const rect = (top: number, bottom: number, left = 300, right = 700) => ({ top, bottom, left, right });

describe("selection text", () => {
  it("escapes literal leading heading and numbered-list markers in selected prose", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p># Heading as text<br>1. List as text<br>A # hashtag and 1. point</p><h2>Real heading</h2><ol><li>Real item</li></ol>";
    const range = document.createRange();
    range.selectNodeContents(root);
    expect(chatSelectionMarkdown(range)).toBe("\\# Heading as text\n1\\. List as text\nA # hashtag and 1. point\n\n## Real heading\n\n1. Real item");
  });
  it("renders deeply nested blocks separated by whitespace without repeated traversal", () => {
    const root = document.createElement("div");
    const depth = 19;
    root.innerHTML = "<div>\n  ".repeat(depth) + "<p># Nested prose</p>" + "</div>".repeat(depth);
    const range = document.createRange();
    range.selectNodeContents(root);
    const started = performance.now();
    expect(chatSelectionMarkdown(range)).toBe("\\# Nested prose");
    expect(performance.now() - started).toBeLessThan(300);
  });
  it("leaves out what a person ran under a command", () => {
    const root = document.createElement("div");
    root.innerHTML = '<div class="zeros-md-codeblock language-sh"><pre><code>pnpm test</code></pre></div><div data-command-run="ended"><span>Exited with code 0</span><pre>1 passed</pre></div><p>After</p>';
    const range = document.createRange();
    range.selectNodeContents(root);
    expect(chatSelectionMarkdown(range)).toBe("```sh\npnpm test\n```\n\nAfter");
  });
  it("preserves headings, blockquotes and thematic breaks in a selection", () => {
    const root = document.createElement("div");
    root.innerHTML = "<h1>One</h1><h2>Two</h2><blockquote><p>First</p><p>Second</p></blockquote><hr><p>After</p>";
    const range = document.createRange();
    range.selectNodeContents(root);
    expect(chatSelectionMarkdown(range)).toBe("# One\n\n## Two\n\n> First\n>\n> Second\n\n---\n\nAfter");

    range.selectNodeContents(root.querySelector("blockquote > p:last-child")!);
    expect(chatSelectionMarkdown(range)).toBe("> Second");
    range.selectNodeContents(root.querySelector("h2")!);
    expect(chatSelectionMarkdown(range)).toBe("## Two");
  });

  it("keeps prose punctuation, separates paragraphs and preserves local link pills", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p>my_var_name [1] and a &lt; b</p>\n<p>See <button data-local-link-pill="chat" data-local-link-href="zeros://chat/a"><span aria-hidden="true">icon</span><span data-local-link-label>Chat A</span></button> and <button data-local-link-pill="workspace"><span data-local-link-label>Workspace B</span></button> for details.<button>Copy</button></p>';
    const range = document.createRange();
    range.selectNodeContents(root);
    expect(chatSelectionMarkdown(range)).toBe("my_var_name [1] and a < b\n\nSee [Chat A](zeros://chat/a) and Workspace B for details.");

    range.selectNodeContents(root.querySelector("[data-local-link-label]")!);
    expect(chatSelectionMarkdown(range)).toBe("[Chat A](zeros://chat/a)");
  });

  it("keeps a table's alignment, line breaks and empty cells", () => {
    const root = document.createElement("div");
    root.innerHTML = '<table><thead><tr><th align="left">A</th><th align="center">B</th><th align="right">C</th><th>D</th></tr></thead><tbody><tr><td align="left">one<br>two</td><td align="center"></td><td align="right"><code>x|y</code></td><td>end</td></tr></tbody></table>';
    const range = document.createRange();
    range.selectNodeContents(root);
    expect(chatSelectionMarkdown(range)).toBe("| A | B | C | D |\n| :--- | :-: | ---: | --- |\n| one<br>two |  | `x\\|y` | end |");
  });

  it("quotes the selected content within a single table cell", () => {
    const root = document.createElement("div");
    root.innerHTML = '<table><tbody><tr><td>Before <strong>Ada</strong> after</td><td>Ready</td></tr></tbody></table>';
    const range = document.createRange();
    const cell = root.querySelector("td")!;
    range.setStart(cell.firstChild!, 7);
    range.setEnd(cell.lastChild!, 6);
    expect(chatSelectionMarkdown(range)).toBe("**Ada** after");
  });

  it("preserves the rendered code block language for a selection inside the code", () => {
    const root = document.createElement("div");
    root.innerHTML = '<div class="zeros-md-codeblock language-tsx"><pre><code>const x = &lt;div /&gt;;</code></pre></div>';
    const range = document.createRange();
    range.selectNodeContents(root.querySelector("code")!);
    expect(chatSelectionMarkdown(range)).toBe("```tsx\nconst x = <div />;\n```");
  });
  it("captures Markdown from the exact selected part of a formatted transcript", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p>Outside <a href="https://example.test/help">help</a></p><ul><li>First</li><li>Second</li></ul><table><thead><tr><th>Name</th><th>Status</th></tr></thead><tbody><tr><td>Ada</td><td>Ready</td></tr></tbody></table><pre><code>one();\n  two();</code></pre><p>Outside</p>';
    document.body.append(root);
    const selection = document.getSelection()!;
    try {
      const range = document.createRange();
      range.setStart(root.querySelector("a")!.firstChild!, 0);
      range.setEnd(root.querySelector("code")!.firstChild!, 15);
      selection.addRange(range);
      expect(readChatSelection(root)).toMatchObject({
        markdown: "[help](https://example.test/help)\n\n- First\n- Second\n\n| Name | Status |\n| --- | --- |\n| Ada | Ready |\n\n```\none();\n  two();\n```",
      });
    } finally {
      selection.removeAllRanges();
      root.remove();
    }
  });
  it("finds only deferred turns intersecting a selection with partial endpoints", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p id="anchor">Anchor text</p><div id="deferred" data-transcript-deferred=""></div><p id="tail">Tail text</p><div id="outside" data-transcript-deferred=""></div>';
    document.body.append(root);
    try {
      const range = document.createRange();
      range.setStart(document.querySelector("#anchor")!.firstChild!, 2);
      range.setEnd(document.querySelector("#tail")!.firstChild!, 4);
      expect(deferredTurnsIntersectingRange(root, range).map((node) => node.id)).toEqual(["deferred"]);
    } finally {
      root.remove();
    }
  });
  it("reads as the user sees it", () => {
    expect(normalizeSelectionText("\n\nTwo things  \r\n\n\n\n- one​\n- two \n\n")).toBe("Two things\n\n- one\n- two");
  });

  it("keeps joiners, which build emoji and shape scripts", () => {
    const family = "\u{1F469}\u200d\u{1F467}";
    expect(normalizeSelectionText(`${family} می\u200cخواهم`)).toBe(`${family} می\u200cخواهم`);
  });

  it("keeps indentation inside a selection", () => {
    expect(normalizeSelectionText("if (a) {\n  b();\n}")).toBe("if (a) {\n  b();\n}");
  });

  it("previews one line, clipped with an ellipsis", () => {
    expect(previewText("a\n\n  b\tc")).toBe("a b c");
    expect(previewText("x".repeat(30), 10)).toBe(`${"x".repeat(10)}…`);
  });
});

describe("replies", () => {
  it("quotes every line, blank ones included, then the reply", () => {
    expect(formatReply("first\n\nsecond", "  Great  ")).toBe("> first\n>\n> second\n\nGreat");
  });

  it("parses what it formats", () => {
    expect(parseReply(formatReply("What do you want\nto work on?", "Namaste\nthanks"))).toEqual({
      quote: "What do you want\nto work on?",
      reply: "Namaste\nthanks",
    });
  });

  it("leaves ordinary messages alone", () => {
    for (const text of ["Great", "> only a quote", "> quote\nno blank line", "> \n\nreply", "a\n> b\n\nc", ">quote\n\n  "]) {
      expect(parseReply(text), text).toBeNull();
    }
  });

  it("sends a short quote inline and a long one as a file", () => {
    expect(replyMessage("short", "ok")).toEqual({ text: "> short\n\nok", attachQuote: false });
    const long = replyMessage("word ".repeat(INLINE_QUOTE_CHARACTER_LIMIT), "ok");
    expect(long.attachQuote).toBe(true);
    expect(long.text.length).toBeLessThan(400);
    expect(parseReply(long.text)?.quote).toMatch(/…$/);
    expect(parseReply(long.text)?.reply).toBe("ok");
  });

  it("keeps the reply open while a send can't go yet", () => {
    const ready = { sendInFlight: false, provisioning: false, permission: "send" as const };
    expect(replySendBlocker(ready)).toBeNull();
    // A typed follow-up during plan review sends, as the composer's does.
    expect(replySendBlocker({ ...ready, permission: "revise-plan" })).toBeNull();
    expect(replySendBlocker({ ...ready, sendInFlight: true })?.title).toMatch(/still sending/);
    expect(replySendBlocker({ ...ready, provisioning: true })?.title).toMatch(/set up/);
    expect(replySendBlocker({ ...ready, permission: "hold" })?.title).toMatch(/permission/);
  });

  it("names attachments by local time", () => {
    const at = new Date(2026, 10, 22, 0, 31, 48);
    expect(chatAttachmentName("selection", at)).toBe("chat-selection-2026-11-22_00-31-48.txt");
    expect(chatAttachmentName("reply", at)).toBe("chat-reply-2026-11-22_00-31-48.txt");
  });
});

describe("popup placement", () => {
  const base = { bounds, width: 200, height: 34, pin: false };

  it("sits above the selection, centred on it", () => {
    expect(placePopup({ ...base, selection: rect(400, 460) })).toEqual({ x: 400, y: 400 - POPUP_GAP - 34, side: "top" });
  });

  it("drops below when the selection's first line is at the top of the view", () => {
    expect(placePopup({ ...base, selection: rect(110, 160) })).toEqual({ x: 400, y: 160 + POPUP_GAP, side: "bottom" });
  });

  it("rests inside the view when the selection fills it", () => {
    expect(placePopup({ ...base, selection: rect(20, 900) })).toEqual({ x: 400, y: bounds.top + POPUP_EDGE, side: "inside" });
    expect(placePopup({ ...base, selection: rect(120, 690) })?.side).toBe("inside");
  });

  it("stays inside the transcript beside a selection at either edge", () => {
    expect(placePopup({ ...base, selection: rect(400, 420, 205, 230) })?.x).toBe(bounds.left + POPUP_EDGE);
    expect(placePopup({ ...base, selection: rect(400, 420, 960, 999) })?.x).toBe(bounds.right - POPUP_EDGE - 200);
    // Wider than the transcript: start at its left edge.
    expect(placePopup({ ...base, width: 900, selection: rect(400, 420) })?.x).toBe(bounds.left + POPUP_EDGE);
  });

  it("hides a selection scrolled out of view, unless a reply is open", () => {
    expect(placePopup({ ...base, selection: rect(-300, -200) })).toBeNull();
    expect(placePopup({ ...base, selection: rect(800, 820) })).toBeNull();
    expect(placePopup({ ...base, selection: rect(400, 420, 0, 150) })).toBeNull();
    expect(placePopup({ ...base, pin: true, selection: rect(-300, -200) })).toEqual({ x: 400, y: bounds.top + POPUP_EDGE, side: "inside" });
    expect(placePopup({ ...base, pin: true, selection: rect(800, 820) })).toEqual({
      x: 400, y: bounds.bottom - POPUP_EDGE - 34, side: "inside",
    });
  });

  it("keeps a growing reply on the side it opened on while it fits", () => {
    const selection = rect(300, 320);
    expect(placePopup({ ...base, height: 120, previous: "bottom", selection })?.side).toBe("bottom");
    expect(placePopup({ ...base, height: 120, previous: null, selection })?.side).toBe("top");
    // Past the room below, it moves above.
    expect(placePopup({ ...base, height: 190, previous: "bottom", selection: rect(500, 520) })?.side).toBe("top");
  });
});
