import { describe, expect, it } from "vitest";
import { EditorState, Text, type Transaction } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import {
  alignBlame,
  blameLineLabel,
  blameShaAt,
  blameTitle,
  editorBlame,
  gitLineCount,
  setEditorBlame,
} from "../git-blame-gutter";

const commit = (author: string) => ({ author, authorTime: Date.UTC(2026, 0, 5), summary: `${author}'s change` });
const blame = {
  commits: { a: commit("Ada"), b: commit("Grace") },
  ranges: [
    { sha: "a", start: 1, count: 2 },
    { sha: "b", start: 3, count: 1 },
    { sha: "a", start: 5, count: 1 },
  ],
  lines: 5,
};
const text = (value: string) => Text.of(value.split("\n"));
const saved = text("one\ntwo\nthree\nfour\nfive\n");

function owners(state: EditorState): (string | null)[] {
  const value = state.field(editorBlame);
  return Array.from({ length: state.doc.lines }, (_, index) =>
    blameShaAt(value, state.doc.line(index + 1).from),
  );
}
function stateFor(doc: string) {
  const state = EditorState.create({ doc, extensions: [editorBlame] });
  return state.update({ effects: setEditorBlame.of(alignBlame(blame, saved, state.doc)) }).state;
}

describe("git blame gutter", () => {
  it("counts lines as Git does", () => {
    expect(gitLineCount("")).toBe(0);
    expect(gitLineCount("a")).toBe(1);
    expect(gitLineCount("a\n")).toBe(1);
    expect(gitLineCount("a\r\nb\r\n")).toBe(2);
    expect(gitLineCount("a\n\nb")).toBe(3);
  });

  it("puts each commit on its saved lines and leaves uncommitted lines empty", () => {
    expect(owners(stateFor("one\ntwo\nthree\nfour\nfive\n"))).toEqual(["a", "a", "b", null, "a", null]);
  });

  it("keeps commits on the unchanged top and bottom of an unsaved draft", () => {
    expect(owners(stateFor("one\ntwo\nNEW\nthree!\nfour\nfive\n"))).toEqual(["a", "a", null, null, null, "a", null]);
    expect(owners(stateFor("five\n"))).toEqual(["a", null]);
    expect(owners(stateFor(""))).toEqual([null]);
  });

  it("follows lines an edit moves and drops the commit from a line whose text changed", () => {
    let state = stateFor("one\ntwo\nthree\nfour\nfive\n");
    // Enter at the end of a line, then at the start of another: both keep their commit.
    state = state.update({ changes: { from: state.doc.line(2).to, insert: "\ninserted" } }).state;
    expect(owners(state)).toEqual(["a", "a", null, "b", null, "a", null]);
    state = state.update({ changes: { from: state.doc.line(4).from, insert: "\n" } }).state;
    expect(owners(state)).toEqual(["a", "a", null, null, "b", null, "a", null]);
    state = state.update({ changes: { from: state.doc.line(5).from + 2, insert: "x" } }).state;
    expect(owners(state)).toEqual(["a", "a", null, null, null, null, "a", null]);
    // Enter in the middle of a line splits it: neither half is the commit's.
    state = state.update({ changes: { from: state.doc.line(2).from + 1, insert: "\n" } }).state;
    expect(owners(state)).toEqual(["a", null, null, null, null, null, null, "a", null]);
    // Deleting whole lines moves the ones below without touching their commit.
    state = state.update({ changes: { from: 0, to: state.doc.line(7).from } }).state;
    expect(owners(state)).toEqual([null, "a", null]);
    expect(state.field(editorBlame).commits).toBe(blame.commits);
  });

  it("keeps every commit through several edits in one transaction", () => {
    const start = stateFor("one\ntwo\nthree\nfour\nfive\n");
    const state = start.update({
      changes: [
        { from: start.doc.line(1).to, insert: "\nadded" },
        { from: start.doc.line(3).from, to: start.doc.line(3).to, insert: "THREE" },
      ],
    }).state;
    expect(owners(state)).toEqual(["a", null, "a", null, null, "a", null]);
  });

  it("restores every commit when Undo or Discard brings back the saved text, with no new Git reply", () => {
    const saved = "one\ntwo\nthree\nfour\nfive\n";
    const expected = ["a", "a", "b", null, "a", null];
    let state = EditorState.create({ doc: saved, extensions: [editorBlame, history()] });
    state = state.update({ effects: setEditorBlame.of(alignBlame(blame, state.doc, state.doc)) }).state;
    const line = state.doc.line(3);
    state = state.update({ changes: { from: line.from, to: line.to, insert: "THREE" }, userEvent: "input" }).state;
    expect(owners(state)[2]).toBeNull();
    undo({ state, dispatch: (transaction: Transaction) => { state = transaction.state; } });
    expect(state.doc.toString()).toBe(saved);
    expect(owners(state)).toEqual(expected);

    // Discard replaces the whole draft with the saved file.
    state = state.update({ changes: { from: 0, insert: "draft\n" } }).state;
    state = state.update({ changes: { from: state.doc.line(4).from, insert: "x" } }).state;
    expect(owners(state)).toEqual([null, "a", "a", null, null, "a", null]);
    state = state.update({ changes: { from: 0, to: state.doc.length, insert: saved } }).state;
    expect(owners(state)).toEqual(expected);
  });

  it("replaces the annotations when a new blame arrives", () => {
    const state = stateFor("one\ntwo\nthree\nfour\nfive\n");
    const next = state.update({
      effects: setEditorBlame.of(alignBlame({ commits: {}, ranges: [], lines: 0 }, saved, state.doc)),
    }).state;
    expect(owners(next)).toEqual([null, null, null, null, null, null]);
  });

  it("labels the first line of each run, uncommitted runs included, and nothing before a blame arrives", () => {
    const labels = (state: EditorState) =>
      Array.from({ length: state.doc.lines }, (_, index) =>
        blameLineLabel(state.field(editorBlame), state.doc, state.doc.line(index + 1).from),
      );
    const unloaded = EditorState.create({ doc: "one\ntwo\n", extensions: [editorBlame] });
    expect(labels(unloaded)).toEqual([null, null, null]);
    // The empty line after a final newline is not a line of the file.
    expect(labels(stateFor("one\ntwo\nthree\nfour\nfive\n"))).toEqual([
      { sha: "a", labelled: true },
      { sha: "a", labelled: false },
      { sha: "b", labelled: true },
      { sha: null, labelled: true },
      { sha: "a", labelled: true },
      null,
    ]);
    const untracked = EditorState.create({ doc: "new\nfile", extensions: [editorBlame] });
    const loaded = untracked.update({
      effects: setEditorBlame.of(alignBlame({ commits: {}, ranges: [], lines: 0 }, untracked.doc, untracked.doc)),
    }).state;
    expect(labels(loaded)).toEqual([
      { sha: null, labelled: true },
      { sha: null, labelled: false },
    ]);
    const typed = loaded.update({ changes: { from: 0, insert: "x" } }).state;
    expect(labels(typed)[0]).toEqual({ sha: null, labelled: true });
  });

  it("names the commit, author and summary on hover", () => {
    const title = blameTitle("abcdef0123", commit("Ada"));
    expect(title).toContain("abcdef0 · Ada · ");
    expect(title).toContain("2026");
    expect(title.endsWith("\nAda's change")).toBe(true);
    expect(blameTitle("abcdef0123", undefined)).toBe("abcdef0");
    expect(blameTitle(null, undefined)).toBe("Not committed yet");
  });
});
