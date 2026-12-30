import { getSchema } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { closeHistory, history, redo, undo } from "@tiptap/pm/history";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { AttachmentNode } from "../composer-editor/nodes";
import { SentContent } from "../composer-editor/sent-content";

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
    ["nothing, where that was taken back", "First\nof all", [instead("Second"), instead("First\nof all")], null],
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
