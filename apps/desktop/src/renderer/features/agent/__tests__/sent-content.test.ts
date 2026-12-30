import { getSchema } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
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

let draft: ProseMirrorNode;
function follow(sent: string, ...changes: Change[]) {
  let state = EditorState.create({ schema, doc: doc(sent) });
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
    ["a line in the middle, on its own", "One\nTwo", [before("Two", "New"), tr => tr.split(at(tr, "Two"))], "New"],
    ["a line after several that were sent", "One\nTwo\nThree", [enter, typed("Four")], "Four"],
    ["lines from elsewhere", "One\nTwo", [lines("src/a.ts:3\nsrc/a.ts:4")], "src/a.ts:3\nsrc/a.ts:4"],
    ["nothing, where a sent part was taken out", "[plan] First of all", [without("of all")], null],
    ["nothing, where only a line was begun", "First", [enter], null],
    ["what replaced all of it", "First", [instead("Second")], "Second"],
    ["nothing, where that was taken back", "First\nof all", [instead("Second"), instead("First\nof all")], null],
    ["what is left of what came", "First", [typed(" and more"), without(" more")], "and"],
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

  it("finds the draft again behind a waiting message that was changed meanwhile", () => {
    const { content, state } = follow("First", typed(" and more"), tr => { draft = tr.doc; return shows("First")(tr); }, typed("!"));
    expect([content.away, textOf(content.left())]).toEqual([true, "and more"]);
    // The waiting message reads as the sent one did. It is another one.
    expect(content.back(doc("First and more"), state.doc)).toBe(false);
    const { tr } = state.apply(shows("First and more")(state.tr));
    expect([content.back(draft, tr.doc), content.away]).toEqual([true, false]);
    expect([content.leave(tr), textOf(tr.doc)]).toEqual([true, "and more"]);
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
