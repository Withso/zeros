import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The changed lines of an edit, from every shape in which an agent stores them.
struct SessionDiffTests {
    private typealias Script = SessionRowsScript

    private func diff(_ input: Script.Fields, output: CloudJSONValue? = nil, _ more: Script.Fields = [:]) -> SessionDiff? {
        Script.rows([.tool("Edit", "edit", input, output: output, more)]).first.flatMap(SessionDiff.init)
    }

    /// "31-  let waiting: Bool".
    private func text(_ diff: SessionDiff?) -> [String] {
        diff?.files.flatMap(\.lines).map { line in
            let sign = switch line.change { case .added: "+"; case .removed: "-"; case .context: " "; case .gap: "…" }
            return (line.number.map(String.init) ?? "") + sign + line.text
        } ?? []
    }

    @Test("33: Claude’s patch with the file’s own numbers") func structuredPatch() {
        let change = diff(["file_path": "/w/ActivityLead.swift", "old_string": "x", "new_string": "y"], output: ["structuredPatch": [
            ["oldStart": 31, "oldLines": 2, "newStart": 31, "newLines": 2, "lines": ["-  let waiting: Bool", "+  let on: Bool", "   let metrics: RowMetrics"]],
            ["oldStart": 60, "oldLines": 0, "newStart": 61, "newLines": 1, "lines": ["+    .frame(width: metrics.lead)", "\\ No newline at end of file"]]]])
        #expect(text(change) == ["31-  let waiting: Bool", "31+  let on: Bool", "32   let metrics: RowMetrics", "…", "61+    .frame(width: metrics.lead)"])
        #expect(change?.added == 2)
        #expect(change?.removed == 1)
        #expect(change?.files.first?.copyText == "-  let waiting: Bool\n+  let on: Bool\n   let metrics: RowMetrics\n…\n+    .frame(width: metrics.lead)")
    }

    @Test func claudesOldAndNewText() {
        #expect(text(diff(["file_path": "a", "old_string": "a\nb", "new_string": "a\nc"])).map { $0.drop(while: \.isNumber) } == [" a", "-b", "+c"])
        let several = diff(["file_path": "a", "edits": [["old_string": "a", "new_string": "b"], ["old_string": "c", "new_string": ""]]])
        #expect(several?.added == 1)
        #expect(several?.removed == 2)
        #expect(several?.files.first?.lines.contains { $0.change == .gap } == true)
        let written = diff(["file_path": "a", "content": "one\ntwo\n"], output: ["structuredPatch": []])
        #expect(written?.added == 2)
        #expect(written?.removed == 0)
    }

    @Test func codexNamesEachChange() {
        let change = diff(["changes": [
            ["path": "/w/New.swift", "kind": ["type": "add"], "diff": "one\ntwo\n"],
            ["path": "/w/Old.swift", "kind": ["type": "delete"], "diff": "gone\n"],
            ["path": "/w/A.swift", "kind": ["type": "update", "move_path": "/w/B.swift"], "diff": "@@ -5,2 +5,2 @@\n keep\n-old\n+new\n"],
            ["path": "/w/C.swift", "kind": ["type": "update", "move_path": .null], "unified_diff": "--- a/C.swift\n+++ b/C.swift\n@@ -1 +1 @@\n-1\n+2\n"]]])
        #expect(change?.files.map(\.path) == ["/w/New.swift", "/w/Old.swift", "/w/B.swift", "/w/C.swift"])
        #expect(change?.files.map(\.change) == [.created, .deleted, .moved, .edited])
        #expect(change?.files.map(\.movedFrom) == [nil, nil, "/w/A.swift", nil])
        #expect(change?.files.map(\.added) == [2, 0, 1, 1])
        #expect(change?.files.map(\.removed) == [0, 1, 1, 1])
        #expect(change?.files[2].lines.map(\.number) == [5, 6, 6])
    }

    @Test func cursorsPatchAndItsCounts() {
        let patch = "--- a/App/A.swift\n+++ b/App/A.swift\n@@ -10,2 +10,3 @@ func run()\n keep\n-old\n+new\n+more"
        let change = diff(["path": "App/A.swift"], output: ["value": ["diffString": .string(patch), "linesAdded": 2, "linesRemoved": 1]])
        #expect(text(change) == ["10 keep", "11-old", "11+new", "12+more"])
        let counted = diff(["path": "App/A.swift"], output: ["value": ["linesAdded": 6, "linesRemoved": 2]])
        #expect(counted?.added == 6)
        #expect(counted?.removed == 2)
        #expect(counted?.files.first?.lines.isEmpty == true)
    }

    @Test func diffBlocksInTheRow() {
        let change = diff([:], output: nil, ["content": [["type": "diff", "path": "a.swift", "oldText": "a", "newText": "b"], ["type": "diff", "path": "b.swift", "oldText": .null, "newText": "x\ny"]]])
        #expect(change?.files.map(\.path) == ["a.swift", "b.swift"])
        #expect(change?.added == 3)
        #expect(change?.removed == 1)
    }

    @Test func anEditWithoutAChangeHasNone() {
        #expect(diff(["file_path": "a"]) == nil)
        #expect(diff([:]) == nil)
        #expect(diff(["changes": []]) == nil)
    }

    @Test("36: a deleted file counts its lines") func deleted() {
        let gone: Script.Fields = ["path": "OldLoader.swift", "kind": ["type": "delete"], "diff": .string(String(repeating: "x\n", count: 88))]
        let step = Script.step(.tool("Edit files", "edit", ["changes": [.object(gone)]]))
        #expect(step?.title == "Deleted OldLoader.swift")
        #expect(step?.removed == 88)
        #expect(step?.added == 0)
        #expect(Script.step(.edit("a.swift", status: "failed"))?.added == nil)
    }

    @Test func aBigChangeShowsItsBeginning() {
        let lines = (1...1_000).map { "line \($0)" }.joined(separator: "\n") + "\n" + String(repeating: "y", count: 3_000)
        let input: Script.Fields = ["file_path": "a", "content": .string(lines)]
        let file = diff(input)?.files.first
        #expect(file?.added == 1_001)
        #expect(file?.shown.lines.count == ToolDiff.limit)
        #expect(file?.shown.more == 1_001 - ToolDiff.limit)
        #expect(file?.shown.lines.allSatisfy { $0.text.count <= ToolDiff.lineLimit + 1 } == true)
    }

    @Test("108: what a whole turn changed, one file each") func aTurnAddsItsStepsUp() {
        let rows = Script.rows([
            .tool("Write", "edit", ["file_path": "/w/New.swift", "content": "one\ntwo\n"], output: ["type": "create", "structuredPatch": []]),
            .tool("Edit", "edit", ["file_path": "/w/New.swift", "old_string": "two", "new_string": "2"]),
            .tool("Edit", "edit", ["changes": [
                ["path": "/w/A.swift", "kind": ["type": "update", "move_path": "/w/B.swift"], "diff": "@@ -5,2 +5,2 @@\n keep\n-old\n+new\n"],
                ["path": "/w/Old.swift", "kind": ["type": "delete"], "diff": "gone\n"],
                ["path": "/w/Short.swift", "kind": ["type": "add"], "diff": "one\n"]]]),
            .tool("Edit", "edit", ["changes": [["path": "/w/Short.swift", "kind": ["type": "delete"], "diff": "one\n"]]]),
        ])
        #expect(TurnChange.all(rows) == [
            TurnChange(path: "/w/New.swift", kind: .added, added: 3, removed: 1),
            TurnChange(path: "/w/B.swift", kind: .renamed, added: 1, removed: 1),
            TurnChange(path: "/w/Old.swift", kind: .deleted, added: 0, removed: 1),
        ])
    }

    @Test func aRemovedLineThatLooksLikeAHeadStays() {
        let lines = SessionDiff.lines(patch: "@@ -1,2 +1 @@\n--- a comment\n keep")
        #expect(lines.map(\.text) == ["-- a comment", "keep"])
        #expect(lines.map(\.change) == [.removed, .context])
    }
}
