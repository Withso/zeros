// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import { parseFindQuery } from "@/renderer/shared/lib/find-query";
import { createFindFolds, type FindTarget } from "../find/find-folds";
import { messageFindParts } from "../find/find-message-text";
import {
  collectFindText,
  collectPreviews,
  collectRowText,
  countMatches,
  FIND_BREAK,
  findMatches,
  FindSource,
  joinFindText,
} from "../find/find-text";
import type { AgentMessage } from "../use-agent-session";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
// jsdom has no constructed style sheets. The diff element only needs its lines.
CSSStyleSheet.prototype.replaceSync ??= () => {};

const count = (text: string, query: string) => countMatches(text, parseFindQuery(query)!);
const element = (html: string) => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host.firstElementChild!;
};
const marked = (row: Element, query: string) => findMatches(collectFindText(row), parseFindQuery(query)!).map((range) => {
  const live = document.createRange();
  live.setStart(range.startContainer, range.startOffset);
  live.setEnd(range.endContainer, range.endOffset);
  return live.toString();
});

describe("the query", () => {
  it("is plain text in any case, and part of a word counts", () => {
    expect(count("Cookie cookies COOKIE", "cook")).toBe(3);
    expect(count("a.b a+b axb", "a.b")).toBe(1);
    expect(count("(x) [y] $1 \\n", "$1 \\n")).toBe(1);
    expect(count("Größe STRASSE", "größe")).toBe(1);
    expect(parseFindQuery("  ")).toBeNull();
  });

  it("finds each spelling of an accent, and every letter finds itself", () => {
    for (const [query, text] of [
      ["caf\u00e9", "cafe\u0301"], ["cafe\u0301", "caf\u00e9"], ["\ud55c", "\u1112\u1161\u11ab"], ["\u1112\u1161\u11ab", "\ud55c"],
      ["\u0958", "\u0958"], ["\u09df", "\u09df"], ["\ufb2a", "\ufb2a"],
    ]) {
      const { pattern, words } = parseFindQuery(query)!;
      expect([query, [...text.matchAll(pattern)].length, words.every((word) => word.test(text))]).toEqual([query, 1, true]);
    }
  });

  it("cuts a pasted file, which no pattern could hold", () => {
    expect(parseFindQuery("(".repeat(100_000))!.text).toHaveLength(1_000);
  });

  it("finds a phrase across a line break but never across two blocks", () => {
    expect(count("the session\n  cookie", "session cookie")).toBe(1);
    expect(count(joinFindText(["the session", "cookie"]), "session cookie")).toBe(0);
  });

  it("formats a text only when it holds the words", () => {
    const format = vi.fn(() => "one cookie");
    const source = new FindSource("one **cookie**", format);
    expect(source.count(parseFindQuery("bread")!)).toBe(0);
    expect(format).not.toHaveBeenCalled();
    expect(source.count(parseFindQuery("one cookie")!)).toBe(1);
    source.correct(parseFindQuery("one cookie")!, 0);
    expect(source.count(parseFindQuery("one cookie")!)).toBe(0);
  });
});

describe("the words of a row in the page", () => {
  it("marks a match across inline elements and leaves decoration out", () => {
    const row = element(`<div data-find-row="m">The <strong>ses</strong>sion<span aria-hidden="true"> cookie</span><button data-find-skip="">cookie</button><p>cookie</p></div>`);
    expect(marked(row, "session")).toEqual(["session"]);
    expect(marked(row, "cookie")).toEqual(["cookie"]);
    expect(collectFindText(row).text).toBe(`The session${FIND_BREAK}cookie${FIND_BREAK}`);
  });

  it("reads a row's head apart from its detail and from the rows inside it", () => {
    const row = element(`<div data-find-row="a">Agent<div data-find-body="">detail</div><div data-find-row="b">child</div></div>`);
    expect(collectRowText(row, "head")!.text).not.toMatch(/detail|child/);
    expect(marked(row.querySelector("[data-find-body]")!, "detail")).toEqual(["detail"]);
    expect(collectRowText(row, "body")!.text).not.toMatch(/Agent|child/);
    expect(collectRowText(element(`<div data-find-row="a">Bash</div>`), "body")).toBeNull();
  });

  it("marks a closed step's preview without counting it", () => {
    const row = element(`<div data-find-row="a">Bash <span data-tool-preview="">pnpm cookie</span></div>`);
    expect(marked(row, "cookie")).toEqual([]);
    expect(collectPreviews(row).map(({ text }) => text)).toEqual(["pnpm cookie"]);
  });

  it("reads the lines of a diff from its shadow root, once they are drawn", () => {
    const row = element(`<div data-find-row="a"><div data-find-body=""><diffs-container></diffs-container></div></div>`);
    const diff = row.querySelector("diffs-container")!;
    const shadow = diff.shadowRoot ?? diff.attachShadow({ mode: "open" });
    expect(collectRowText(row, "body")).toBeNull();
    shadow.innerHTML = `<div data-column-number="">12</div><div data-line="">save(<span>cookie</span>)</div><div data-line="">done</div>`;
    expect(collectRowText(row, "body")!.text.split(FIND_BREAK).filter(Boolean)).toEqual(["save(cookie)", "done"]);
  });
});

describe("the words of a sent message", () => {
  const words = (fields: object, query: string) => messageFindParts({ kind: "text", id: "m", role: "user", createdAt: 1, text: "", ...fields } as AgentMessage)
    .reduce((total, { head }) => total + head.count(parseFindQuery(query)!), 0);

  it("are read as typed, with the names of what was attached", () => {
    expect(words({ text: "Fix the **cookie**" }, "**cookie**")).toBe(1);
    expect(words({ text: "x", segments: [{ type: "text", text: "Look at " }, { type: "mention", label: "cookie.ts" }, { type: "text", text: " now" }] }, "cookie.ts")).toBe(1);
  });

  it("leave out what the chat does not show", () => {
    expect(words({ text: "cookie", retracted: true }, "cookie")).toBe(0);
    expect(words({ text: "cookie", moderation: { mode: "hide" } }, "cookie")).toBe(0);
  });
});

describe("folds", () => {
  it("opens every closed fold around a match, and says when nothing is left to open", () => {
    const folds = createFindFolds();
    const target: FindTarget = { key: "t1", part: "body", path: ["a1", "t1"] };
    const opened: string[] = [];
    const fold = (name: string, holds: boolean) => {
      const own = { open: false, reveal: () => { opened.push(name); own.open = true; }, holds: () => holds };
      return folds.register({ current: own });
    };
    fold("group", true);
    fold("elsewhere", false);
    const unregister = fold("row", true);
    expect(folds.reveal(target)).toBe(true);
    expect(opened).toEqual(["group", "row"]);
    expect(folds.reveal(target)).toBe(false);
    unregister();
  });
});
