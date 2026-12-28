// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { collectFindText } from "../find/find-text";
import { LocalLinksContext, type LocalLinksContextValue } from "../local-links/context";
import { TextMessage } from "../renderers/text-message";
import type { RendererContext } from "../renderers/types";

const WORKSPACES = {
  "this Mac": "/Users/fixture/project",
  Cloud: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
  "another computer": "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
};
const LINKS: LocalLinksContextValue = { enabled: true, scheme: "zeros", index: null, navigate: () => {} };

const ANSWERS: Record<string, string> = {
  paragraphs: "First, *some* **bold** words and ~~old~~ ones.\nA second line.\n\nA [site](https://example.test/a?b=1&c=2), then `code`.\n\n---\n\nLast.",
  lists: "Before\n\n- one\n- two with `src/a.ts`\n\n- three makes it loose\n\n3. starts at three\n4. four\n\n- [x] done\n- [ ] open\n\nAfter",
  "nested lists": "1. outer\n   - inner one\n   - inner two\n     1. deep\n2. next\n\n   A paragraph in it.\n\n   - again\n3. last\n\nAfter",
  code: "Run this:\n\n```ts\nconst a = 1;\n```\n\nThen:\n\n- in a list\n\n  ```sh\n\n  pnpm test\n  ```\n\n    indented code\n\nDone.",
  tables: "| a | `b` |\n| :- | -: |\n| 1 | [x](https://example.test) |\n| 2 | `src/b.ts` |\n\nBetween\n\n- item\n\n  | c |\n  | - |\n  | 3 |\n\nAfter\n\n| d |\n| - |\n| 4 |",
  quotes: "> quoted\n> more\n>\n> - with a list\n\n> [!NOTE]\n> A callout.\n\nAfter",
  formulas: "Wait $d_n = b \\cdot 2^{n}$ seconds, up to $60.\n\n\\[\nd_n = \\min(b, 60)\n\\]\n\n| n | \\(d_n\\) |\n| - | - |\n| 1 | $2b$ |\n\nThen stop.",
  "links explained at the end": "See [the guide][1] and [the list].\n\nNothing here.\n\n- also [the guide][1]\n\n[1]: https://example.test/guide\n[the list]: https://example.test/list",
  "file chips": "Open `src/app.ts:12` and [the file](src/b.ts), then `/etc/hosts` and `~/notes.md`.\n\n![shot](shots/home.png) beside words.\n\n1. `src/auth/callback.ts` saves it.\n2. `/var/log/app.log` has it.",
  headings: "Title\n===\n\nSmaller\n---\n\n# One\n\n###### Six with `src/a.ts`\n\nText",
  "links to chats": "Plain words first.\n\nAsk zeros://chat/33333333-3333-4333-8333-333333333333 about it.\n\n[Named](zeros://workspace/abc) and `zeros://chat/x`.\n\n| who |\n| - |\n| zeros://chat/44444444-4444-4444-8444-444444444444 |",
  "written HTML": "<details open><summary>More</summary>\n\nInside `src/a.ts`.\n\n</details>\n\n<kbd>a</kbd> bare words <b>x</b> &amp; &lt;more&gt;\n\n<ol start=\"4\" reversed><li>four</li></ol>\n\n<img src=\"https://example.test/a.png\" width=\"40\" alt=\"\">\n\nEnd",
};

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Reduced motion: no fade-in, so the page is the answer and nothing else.
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

interface Shown { live?: boolean; cwd?: string; links?: LocalLinksContextValue; active?: boolean }
const answer = (text: string, { live = false, cwd = WORKSPACES["this Mac"], links, active = true }: Shown = {}) =>
  h(TooltipProvider, null, h(LocalLinksContext.Provider, { value: links ?? { ...LINKS, enabled: false } },
    h(TextMessage, {
      message: { id: "answer", kind: "text", role: "agent", createdAt: 1, text },
      ctx: { isStreaming: live, lastMessageId: "answer", attachmentCwd: cwd, attachmentImagesActive: active } as unknown as RendererContext,
    })));
const show = (text: string, shown?: Shown) => act(() => root.render(answer(text, shown)));
const write = (text: string, shown?: Shown) => show(text, { live: true, ...shown });
const page = (from: ParentNode = host) => from.querySelector<HTMLElement>(".zeros-agent-md")!;
const block = (text: string) => [...page().querySelectorAll<HTMLElement>("p, li, td, blockquote")].find((el) => el.textContent!.startsWith(text))!;

/** The same answer in a page of its own. */
async function opened<T>(text: string, shown: Shown, read: (page: HTMLElement) => T): Promise<T> {
  const other = document.body.appendChild(document.createElement("div"));
  const reader = createRoot(other);
  await act(async () => reader.render(answer(text, shown)));
  try {
    return read(page(other));
  } finally {
    act(() => reader.unmount());
    other.remove();
  }
}
/** Generated ids are the only thing two copies of a page may differ in. */
const markup = (el: Element) => {
  const copy = el.cloneNode(true) as Element;
  for (const node of copy.querySelectorAll("[id], [aria-describedby], [aria-controls]"))
    for (const name of ["id", "aria-describedby", "aria-controls"]) node.removeAttribute(name);
  return copy;
};
function expectSamePage(actual: Element, expected: Element) {
  const [a, b] = [markup(actual), markup(expected)];
  if (!a.isEqualNode(b)) expect(a.innerHTML).toBe(b.innerHTML);
  expect(a.isEqualNode(b)).toBe(true);
}

describe("an answer written piece by piece", () => {
  const cases = Object.entries(ANSWERS).flatMap(([kind, text]) =>
    Object.entries(WORKSPACES).map(([place, cwd]) => ({ kind, place, text, cwd })));

  it.each(cases)("ends as the page it is when opened finished: $kind, $place", async ({ text, cwd }) => {
    const shown = { cwd, links: LINKS };
    for (let end = 1; end < text.length; end += 5) await write(text.slice(0, end), shown);
    await write(text, shown);
    await act(async () => root.render(answer(text, shown)));
    if (text.includes("\\min")) await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector("math")).not.toBeNull();
    });
    await opened(text, shown, (finished) => expectSamePage(page(), finished));
  });

  it.each(Object.entries(ANSWERS))("shows at every step what a fresh page would: %s", async (_kind, text) => {
    const shown = { live: true, links: LINKS };
    for (let end = 3; end <= text.length + 6; end += 7) {
      await write(text.slice(0, end), shown);
      await opened(text.slice(0, end), shown, (fresh) => expectSamePage(page(), fresh));
    }
  });

  it("follows a correction and an answer that starts over", async () => {
    for (const text of ["One\n\nTwo\n\nThree", "One\n\nTwo, corrected\n\nThree", "One", "", "New\n\n- list"]) {
      await write(text);
      await opened(text, { live: true }, (fresh) => expectSamePage(page(), fresh));
    }
  });
});

function select(node: Node, from: number, to: number): string {
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(node, to);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  return document.getSelection()!.toString();
}

describe("finished parts of an answer that is still written", () => {
  const START = "Safari is strict about this.\n\n1. `src/auth/callback.ts` saves it.\n2. `src/auth/session.ts` sets it.\n\nI am now";
  // What each step adds, and whether the finished parts may be touched by it.
  const STEPS = [" checking", " more.\n\nNext", "\n\n| a | b |", "\n| - | - |", "\n| 1 | 2 |", "\n| 3 | 4 |",
    "\n\nAsk zeros://chat/33333333-3333-4333-8333-333333333333", " now.\n\n![shot](shots/home.png)", "\n\nSee `/etc/hosts`.", "\n\n```ts\nconst a = 1;\n```\n\nEnd"];

  it.each(Object.entries(WORKSPACES))("keep their elements and a selection in them, on %s", async (_place, cwd) => {
    const shown = { cwd, links: LINKS };
    await write(START, shown);
    const [paragraph, chip] = [block("Safari"), page().querySelector("[data-file-path='src/auth/callback.ts']")!];
    const selected = select(paragraph.firstChild!, 0, 16);
    let text = START;
    for (const step of STEPS) {
      await write(text += step, shown);
      expect(paragraph.isConnected && chip.isConnected, step).toBe(true);
      expect(document.getSelection()!.toString(), step).toBe(selected);
    }
    // The end of the turn is one more update.
    await show(text, shown);
    expect(paragraph.isConnected && chip.isConnected).toBe(true);
    expect(document.getSelection()!.toString()).toBe(selected);
    expect(block("Safari")).toBe(paragraph);
  });

  it("keeps earlier items of a list and rows of a table that grow", async () => {
    await write("- first item\n- second item\n- thi");
    const item = block("first");
    const selected = select(item.firstChild!, 0, 5);
    await write("- first item\n- second item\n- third\n- four");
    expect(block("first")).toBe(item);
    expect(document.getSelection()!.toString()).toBe(selected);
    await write("- first item\n- second item\n- third\n- four\n\n| a |\n| - |\n| one |\n| tw");
    const cell = block("one");
    await write("- first item\n- second item\n- third\n- four\n\n| a |\n| - |\n| one |\n| two |\n\nAfter");
    expect(block("one")).toBe(cell);
    expect(block("first")).toBe(item);
  });

  it("changes only the paragraph whose link is explained at the end", async () => {
    await write("Plain words.\n\nSee [the guide][1].\n\nMore words.\n\nEnd");
    const [before, after] = [block("Plain"), block("More")];
    expect(page().querySelector("a")).toBeNull();
    await write("Plain words.\n\nSee [the guide][1].\n\nMore words.\n\nEnd\n\n[1]: https://example.test/guide");
    expect(page().querySelector("a")!.getAttribute("href")).toBe("https://example.test/guide");
    expect(block("Plain")).toBe(before);
    expect(block("More")).toBe(after);
  });

  it("replaces a paragraph that turns into a heading or a table", async () => {
    await write("Before\n\nTitle");
    const before = block("Before");
    await write("Before\n\nTitle\n---");
    expect(page().querySelector("h2")!.textContent).toBe("Title");
    await write("Before\n\nTitle\n---\n\n| a |");
    expect(page().querySelector("table")).toBeNull();
    await write("Before\n\nTitle\n---\n\n| a |\n| - |");
    expect(page().querySelector("table")).not.toBeNull();
    expect(block("Before")).toBe(before);
  });

  it("keeps the words find marked and the words copy takes", async () => {
    await write("Find the cookie here.\n\nStill");
    const text = () => collectFindText(page()).text;
    const node = block("Find").firstChild as Text;
    const range = new StaticRange({ startContainer: node, startOffset: 9, endContainer: node, endOffset: 15 });
    await write("Find the cookie here.\n\nStill writing\n\n| cookie |\n| - |");
    expect(range.startContainer.isConnected).toBe(true);
    await opened("Find the cookie here.\n\nStill writing\n\n| cookie |\n| - |", { live: true }, (fresh) =>
      expect(text()).toBe(collectFindText(fresh).text));
  });

  it("stays while the chat is hidden and shown again", async () => {
    await write("Kept words.\n\nStill");
    const kept = block("Kept");
    await write("Kept words.\n\nStill writing", { active: false });
    await write("Kept words.\n\nStill writing this");
    expect(block("Kept")).toBe(kept);
    expect(page().textContent).toContain("Still writing this");
  });
});

describe("the part of an answer that is still written", () => {
  const selected = () => document.getSelection()!.toString();

  it.each(Object.entries(WORKSPACES))("keeps what is selected in it while it grows, on %s", async (_place, cwd) => {
    const shown = { cwd, links: LINKS };
    let text = "Before.\n\nI am now checking the ways";
    await write(text, shown);
    const words = select(block("I am").firstChild!, 5, 17);
    expect(words).toBe("now checking");
    for (const step of [" to sign", " in, with `src/a.ts`", " and **more**", ".\n\nNext", " one"]) {
      await write(text += step, shown);
      expect(selected(), step).toBe(words);
    }
    await show(text, shown);
    expect(selected()).toBe(words);
  });

  it("keeps a selection that began above it, and the way it was drawn", async () => {
    await write("Before this.\n\nI am now checking");
    const [above, growing] = [block("Before").firstChild!, block("I am").firstChild!];
    document.getSelection()!.setBaseAndExtent(growing, 8, above, 7);
    const words = selected();
    await write("Before this.\n\nI am now checking the ways");
    const { anchorNode, anchorOffset, focusNode, focusOffset } = document.getSelection()!;
    expect(selected()).toBe(words);
    expect([anchorNode, anchorOffset, focusNode, focusOffset]).toEqual([block("I am").firstChild, 8, above, 7]);
  });

  it("keeps what is selected in code that grows", async () => {
    await write("Run:\n\n```\nconst first = 1;\nconst sec");
    const lines = page().querySelector("code")!;
    const node = document.createTreeWalker(lines, NodeFilter.SHOW_TEXT).nextNode()!;
    const words = select(node, 6, 11);
    expect(words).toBe("first");
    await write("Run:\n\n```\nconst first = 1;\nconst second = 2;\ncon");
    expect(page().textContent).toContain("second = 2");
    expect(selected()).toBe(words);
  });

  it("leaves alone what is selected elsewhere, and lets go of words that were corrected", async () => {
    const other = document.body.appendChild(document.createElement("p"));
    other.textContent = "Another place";
    await write("I am now checking");
    const words = select(other.firstChild!, 0, 7);
    await write("I am now checking the ways");
    expect(selected()).toBe(words);
    other.remove();
    select(block("I am").firstChild!, 5, 17);
    await write("I was never there");
    expect(selected()).not.toContain("never");
  });
});

describe("a finished answer", () => {
  it("is put on the page in one piece when it was never seen written", async () => {
    const parts = vi.spyOn(Document.prototype, "createElement");
    await show(ANSWERS.lists);
    expect(parts.mock.calls.map(([tag]) => tag)).not.toContain("li");
    parts.mockRestore();
  });
});
