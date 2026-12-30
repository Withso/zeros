import { getSchema } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { closeHistory, history, redo, undo } from "@tiptap/pm/history";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { AttachmentNode } from "../composer-editor/nodes";
import { SentContent, type SentState } from "../composer-editor/sent-content";

const schema = getSchema([Document, Paragraph, Text, AttachmentNode]);
/** A line each. `[a]` is a file. */
const line = (text: string) => schema.nodes.paragraph!.create(null, text.split(/(\[\w+\])/).filter(Boolean).map(part =>
  part.startsWith("[") ? schema.nodes.attachment!.create({ attachmentId: part, name: part }) : schema.text(part)));
const doc = (text: string) => schema.nodes.doc!.create(null, text.split("\n").map(line));
const textOf = (node: ProseMirrorNode | null) => node && node.children.map(row => row.children.map(child => child.text ?? String(child.attrs.attachmentId)).join("")).join("\n");

type Change = (tr: Transaction) => Transaction;
/** Where a word of the box stands. */
const at = (tr: Transaction, word: string) => {
  let found = -1;
  tr.doc.descendants((node, pos) => { const index = node.isText ? node.text!.indexOf(word) : -1; if (found < 0 && index >= 0) found = pos + index; });
  return found;
};
const typed = (text: string): Change => tr => tr.insertText(text, tr.doc.content.size - 1);
const first = (text: string): Change => tr => tr.insertText(text, 1);
const before = (word: string, text: string): Change => tr => tr.insertText(text, at(tr, word));
const enter: Change = tr => tr.split(tr.doc.content.size - 1);
const added = (file: string): Change => tr => tr.insert(tr.doc.content.size - 1, line(file).content);
const without = (word: string): Change => tr => tr.delete(at(tr, word), at(tr, word) + word.length);
const lines = (text: string): Change => tr => tr.insert(tr.doc.content.size, doc(text).content);
const instead = (text: string): Change => tr => tr.replaceWith(0, tr.doc.content.size, doc(text).content);
/** One letter after the other, as they are typed, and taken away again. */
const letters = (text: string): Change[] => [...text].map(typed);
const back = (count: number): Change[] => Array.from({ length: count }, () => tr => tr.delete(tr.doc.content.size - 2, tr.doc.content.size - 1));
/** Not typed: the editor's own way to show another document. */
const shows = (text: string): Change => tr => instead(text)(tr).setMeta("preventUpdate", true);

function follow(sent: string, ...changes: Change[]) {
  let state = EditorState.create({ schema, doc: doc(sent), plugins: [history()] });
  const content = new SentContent(state.doc);
  for (const change of changes) {
    const tr = change(state.tr);
    content.follow(tr);
    state = state.apply(tr);
  }
  return { content, state };
}

describe("what stays in the box once its message is out", () => {
  it.each<[string, string, Change[], string | null]>([
    ["nothing, where nothing came", "First", [], null],
    ["words typed on", "First", [typed(" and more")], "and more"],
    ["words in front", "First", [first("Also this. ")], "Also this. "],
    ["words in the middle", "Fix the login", [before("login", "old ")], "old "],
    ["words at both ends, not run together", "First", [first("Before"), typed("after")], "Before after"],
    ["a file", "[plan]First", [added("[log] ")], "[log] "],
    ["a file and words around it", "[plan] First", [typed(" "), added("[log] "), typed("why?")], "[log] why?"],
    ["the same words again", "again", [typed(" again")], "again"],
    ["the next lines", "First", [enter, typed("Second"), enter, typed("Third")], "Second\nThird"],
    ["the next lines, set apart by empty ones", "First", [enter, enter, enter, typed("Second")], "Second"],
    ["a line in front", "First", [first("Before"), tr => tr.split(7)], "Before"],
    ["lines around it", "First", [first("Before"), tr => tr.split(7), enter, typed("After")], "Before\nAfter"],
    ["a file in front and words behind", "First", [tr => tr.insert(1, line("[log]").content), typed(" why?")], "[log] why?"],
    ["a line in the middle, on its own", "One\nTwo", [before("Two", "New"), tr => tr.split(at(tr, "Two"))], "New"],
    ["a line after several that were sent", "One\nTwo\nThree", [enter, typed("Four")], "Four"],
    ["lines from elsewhere", "One\nTwo", [lines("src/a.ts:3\nsrc/a.ts:4")], "src/a.ts:3\nsrc/a.ts:4"],
    ["nothing, where a sent part was taken out", "[plan] First of all", [without("of all")], null],
    ["nothing, where only a line was begun", "First", [enter], null],
    ["what replaced all of it", "First", [instead("Second")], "Second"],
    ["the same words, where nothing of the sent ones was left", "First\nof all", [instead("Second"), instead("First\nof all")], "First\nof all"],
    ["new words that begin as the sent ones did", "First", [...back(5), ...letters("Find the other bug")], "Find the other bug"],
    ["new words that begin with a sent one, taken out word by word", "Fix the login", [without("login"), without("the "), without("Fix "), ...letters("Fix the logout")], "Fix the logout"],
    ["new words that begin with all of the sent ones", "yes", [...back(3), ...letters("yes, and more")], "yes, and more"],
    ["nothing, where a letter was taken out and written again", "First", [...back(2), ...letters("st")], null],
    ["what came after a letter was taken out and written again", "First", [...back(2), ...letters("st and more")], "and more"],
    ["what is left of what came", "First", [typed(" and more"), without(" more")], "and"],
    ["two lines that came around a sent one, taken out by hand", "First", [first("Before"), tr => tr.split(7), enter, typed("After"), without("First")], "Before\n\nAfter"],
    ["what replaced all of it, as it was written", "First", [instead("\n  Second")], "\n  Second"],
    ["another text, where nothing of it was left", "First", [without("First"), shows("\n Second\n")], "\n Second\n"],
    ["another text that reads as it does", "First", [without("First"), shows("First")], "First"],
    ["another text instead of it", "First", [shows("Second")], "Second"],
    ["one that ends as it does", "First\nof all", [shows("Second\nof all")], "Second\nof all"],
    ["one that only begins as it does", "First\nof all", [shows("First")], "First"],
    ["one that begins as it does, changed and changed back", "First", [without("First"), shows("First"), typed("!"), without("!")], "First"],
    ["a text above it", "First", [shows("Second\n\nFirst")], "Second"],
    ["a text below it", "First\nof all", [shows("First\nof all\n\n Second\n")], " Second\n"],
    ["a text above it that reads as a line of it that was taken out", "First\nof all", [tr => tr.delete(0, 7), shows("First\nof all")], "First"],
    ["a text above it and what came since", "First\nof all", [typed(" and more"), shows("Second\n\nFirst\nof all and more"), typed("!")], "Second\n\nand more!"],
    ["a text below it and what came since", "First", [first("Now: "), shows("Now: First\n\nSecond"), before("First", "at ")], "Now: at \n\nSecond"],
    ["one text after the other", "First", [shows("Second\nFirst"), shows("Third\n\nSecond\nFirst")], "Third\n\nSecond"],
    ["a line that was begun after it", "First\nSecond", [without("Second"), typed("Third"), enter], "Third\n"],
  ])("%s", (_name, sent, changes, expected) => {
    const { content, state } = follow(sent, ...changes), { tr } = state, stays = content.leave(tr);
    expect(stays ? textOf(tr.doc) : null).toBe(expected);
  });

  it("keeps the place where the person writes on", () => {
    const { content, state } = follow("First\nof all", enter, typed("Second"), first("Now: ")), tr = state.apply(state.tr.insertText("!", at(state.tr, "Second") + 3)).tr;
    content.follow(state.tr.insertText("!", at(state.tr, "Second") + 3));
    expect(content.leave(tr)).toBe(true);
    expect(textOf(tr.doc)).toBe("Now: \nSec!ond");
  });

  it("looks away while the box shows something that isn't the draft", () => {
    const { content, state } = follow("First", typed(" and more"));
    content.away = true;
    // It reads as the sent one did.
    let other = state.apply(shows("First")(state.tr)), tr = typed("!")(other.tr);
    for (const change of [shows("First")(state.tr), tr]) content.follow(change);
    expect(textOf(content.left())).toBe("and more");
    other = other.apply(tr);
    content.away = false;
    tr = shows("First and more")(other.tr);
    content.follow(tr);
    ({ tr } = other.apply(tr));
    expect([content.leave(tr), textOf(tr.doc)]).toEqual([true, "and more"]);
  });

  it.each<[string, Change[], string | null]>([
    ["what was written since", [typed(" and more")], "and more"],
    ["a word of it that was deleted", [typed(" and more"), tr => closeHistory(without("rst")(tr))], "and more"],
    ["all of it", [instead("Second")], null],
  ])("knows what undo and redo bring back (%s)", (_name, changes, expected) => {
    // Sent as fast as it was written: undo takes both, as one step.
    let state = EditorState.create({ schema, doc: doc(""), plugins: [history()] });
    state = state.apply(typed("First")(state.tr));
    const content = new SentContent(state.doc), run = (tr: Transaction) => { content.follow(tr); state = state.apply(tr); };
    for (const change of changes) run(change(state.tr));
    if (changes.length === 1 && expected) { undo(state, run); expect(textOf(state.doc)).toBe(""); redo(state, run); }
    else undo(state, run);
    const { tr } = state;
    expect(content.leave(tr) ? textOf(tr.doc) : null).toBe(expected);
  });
});

describe("undo and redo", () => {
  /** Each change is a step of its own. */
  function steps(sent: string, ...changes: (Change | "undo" | "redo")[]) {
    let state = EditorState.create({ schema, doc: doc(sent), plugins: [history()] });
    const content = new SentContent(state.doc), run = (tr: Transaction) => { content.follow(tr); state = state.apply(tr); };
    for (const change of changes) {
      if (change === "undo") undo(state, run);
      else if (change === "redo") redo(state, run);
      else run(change(closeHistory(state.tr)));
    }
    return [textOf(state.doc), textOf(content.left())];
  }
  it.each<[string, (Change | "undo" | "redo")[], [string, string | null]]>([
    ["a sent word that was deleted", [...back(2), "undo", "undo", typed(" more")], ["First more", "more"]],
    ["what was written since, back and forth", [typed(" and"), typed(" more"), "undo", "undo", "redo", "redo"], ["First and more", "and more"]],
    ["new words like a part of the sent ones, where what followed them is taken back", [...back(5), typed("Fi"), typed("x"), "undo"], ["Fi", "Fi"]],
    ["new words like a part of the sent ones, deleted and brought back", [...back(5), typed("Fi"), ...back(2), "undo", "undo", typed("nd")], ["Find", "Find"]],
    ["new words like a part of the sent ones, taken back and written again", [...back(5), typed("Fi"), "undo", "redo", typed("nd")], ["Find", "Find"]],
    ["all of the sent words, replaced and brought back", [instead("Second"), "undo"], ["First", null]],
    ["a sent word that one change took out while it put another elsewhere", [typed(" more"), tr => without("rst")(first("x")(tr)), "undo"], ["First more", "more"]],
    ["the sent words from behind new ones", [...back(2), typed("nd"), "undo", "undo", "undo"], ["First", null]],
  ])("%s", (_name, changes, expected) => expect(steps("First", ...changes)).toEqual(expected));

  it("keeps what is new in any state that reads the same", () => {
    expect(steps("a", typed("a"), tr => tr.insertText("a", 2), tr => tr.delete(2, 3), first("a"), "undo", "undo", tr => tr.delete(1, 2))).toEqual(["aa", "aa"]);
  });
});

/** The box is left, and another one is opened with an editor of its own. */
function reopened(content: SentContent, shows?: ProseMirrorNode) {
  const next = getSchema([Document, Paragraph, Text, AttachmentNode]), state = JSON.parse(JSON.stringify(content.state())) as SentState;
  const box = EditorState.create({ schema: next, doc: next.nodeFromJSON(shows?.toJSON() ?? state.doc), plugins: [history()] });
  return { content: SentContent.from(state, box.doc), state: box };
}

it("goes on in a box that is opened after it, and only where that shows the same", () => {
  const { content } = follow("ok", first("look at this, "), added("[log]"));
  let { content: next, state } = reopened(content);
  expect(textOf(next.left())).toBe("look at this, [log]");
  for (const change of [typed(" ok"), before("look", "Now ")]) { const tr = change(state.tr); next.follow(tr); state = state.apply(tr); }
  expect(textOf(next.left())).toBe("Now look at this, [log] ok");
  // Deleted there and written again, it is new, and changed back it is what was sent.
  const { content: same } = reopened(follow("ok", ...back(2), ...letters("ok")).content), { content: changed } = reopened(follow("ok", ...back(1)).content);
  changed.follow(typed("k")(EditorState.create({ doc: changed["doc"] }).tr));
  expect([textOf(same.left()), changed.left()]).toEqual(["ok", null]);
  expect(textOf(reopened(content, doc("ok and ok")).content.left())).toBe("ok and ok");
});

it("keeps no more for a long text than for a short one", () => {
  const { content } = follow("First", ...letters("abcdefghij".repeat(300)).map((change, index): Change => tr => change(tr).setTime(1000 + index * 100)));
  expect([content["since"], content["before"].length]).toEqual([[{ from: 6, to: 3006 }], 1]);
  expect(follow("First", first("a"), typed("b"), without("a"), without("b")).content["since"]).toEqual([]);
});

/** The same steps in a twin of the box where no two letters are alike, which tells of each whether it is new. */
it.each([["one step after the other", true, false], ["as fast as they come", false, false], ["and left and opened again", true, true]])("never takes a new letter, whatever is typed, deleted, undone and redone (%s)", (_name, apart, leaves) => {
  let seed = 11;
  const random = (below: number) => (seed = seed * 16_807 % 2_147_483_647) % below, isNew = (letter: string) => letter >= "\u5e00";
  for (let round = 0; round < 4000; round++) {
    const sent = Array.from({ length: 1 + random(4) }, () => "ab"[random(2)]).join("");
    let next = 0x5e00, time = 1000;
    const [box, twin] = [sent, String.fromCharCode(...[...sent].map((_, index) => 0x4e00 + index))].map(text => ({ state: EditorState.create({ schema, doc: doc(text), plugins: [history()] }) })) as [{ state: EditorState }, { state: EditorState }];
    let content = new SentContent(box.state.doc);
    const both = (change: (state: EditorState, run: (tr: Transaction) => void, letter: string) => void, letter = "") => {
      change(box.state, tr => { content.follow(tr); box.state = box.state.apply(tr); }, letter);
      change(twin.state, tr => { twin.state = twin.state.apply(tr); }, String.fromCharCode(next++));
    };
    for (let step = 0; step < 12; step++) {
      const { size } = box.state.doc.firstChild!.content, what = random(10), end = random(3) > 0;
      time += apart || random(2) ? 1000 : 10;
      if (leaves && !random(4)) {
        ({ content, state: box.state } = reopened(content));
        twin.state = EditorState.create({ schema, doc: twin.state.doc, plugins: [history()] });
      }
      if (what < 4) { const place = 1 + (end ? size : random(size + 1)); both((state, run, letter) => run(state.tr.setTime(time).insertText(letter, place)), "ab"[random(2)]); }
      else if (what < 8 && size) { const to = end ? size + 1 : 2 + random(size), from = Math.max(1, to - 1 - random(3)); both((state, run) => run(state.tr.setTime(time).delete(from, to))); }
      else if (what > 7) both((state, run) => (what === 8 ? undo : redo)(state, run));
      const letters = [...twin.state.doc.textContent], text = box.state.doc.textContent;
      // Changed back to what was sent, it is that again.
      if (text === sent && letters.some(isNew)) break;
      const says = letters.map((_, index) => content["since"].some(({ from, to }) => from <= index + 1 && index + 1 < to)), read = (which: boolean[]) => [...text].filter((_, index) => which[index]).join("");
      const came = read(letters.map(isNew)), left = read(says);
      if (![...left].reduce((rest, letter) => rest.startsWith(letter) ? rest.slice(1) : rest, came)) continue;
      else expect.fail(`${sent}: of the new "${came}" only "${left}" stays`);
    }
  }
});

/** Any mix of letters, lines and files, wherever they go in: of those all stay in their order, and nothing else does. */
it("keeps all that came and nothing that was sent, wherever it went in", () => {
  let seed = 7;
  const random = (below: number) => (seed = seed * 16_807 % 2_147_483_647) % below;
  for (let round = 0; round < 400; round++) {
    const words = Array.from({ length: 1 + random(4) }, () => ["aa", "b [f]", "cc", "[f][f]"][random(4)]).join("\n");
    let state = EditorState.create({ schema, doc: doc(words) });
    const content = new SentContent(state.doc);
    for (let step = 0; step < 1 + random(6); step++) {
      const places: number[] = [];
      state.doc.descendants((node, pos) => { if (node.isTextblock) for (let index = 0; index <= node.content.size; index++) places.push(pos + 1 + index); });
      const place = places[random(places.length)]!, what = random(5);
      const tr = what === 0 ? state.tr.split(place) : what === 1 ? state.tr.insert(place, line("[N]").content)
        : what === 2 ? state.tr.insert(state.doc.resolve(place)[random(2) ? "before" : "after"](), doc("ZY").content) : state.tr.insertText("XYZ"[random(3)]!, place);
      content.follow(tr);
      state = state.apply(tr);
    }
    const came = (node: ProseMirrorNode) => textOf(node)!.replace(/[^XYZN]/g, ""), { tr } = state, stays = content.leave(tr);
    tr.doc.check();
    expect([stays ? textOf(tr.doc)!.replace(/[\s[\]]/g, "") : "", words]).toEqual([came(state.doc), words]);
  }
});
