import Testing
import Foundation
import ZerosCore
@testable import Zeros

private func fields(_ json: String) -> [String: CloudJSONValue] {
    try! JSONDecoder().decode([String: CloudJSONValue].self, from: Data(json.utf8))
}

/// A long script stays out of the row: it shows as one truncated line, and the row says what ran.
@Test func heredocNeverBecomesTheTitle() {
    let script = "cat > /tmp/find_mcp.py <<'EOF'\nimport json, os, sys\nEOF"
    let payload = try! JSONEncoder().encode(["toolKind": "execute", "title": script])
    var f = try! JSONDecoder().decode([String: CloudJSONValue].self, from: payload)
    f["rawInput"] = .object(["command": .string(script)])
    let face = ToolFace(fields: f)
    #expect(face.label == "Run")
    #expect(face.target == "cat > /tmp/find_mcp.py <<'EOF' …")
    #expect(!face.label.contains("\n"))
}

@Test func describedCommandUsesItsDescription() {
    let face = ToolFace(fields: fields(#"{"toolKind":"execute","title":"pnpm test","rawInput":{"command":["bash","-lc","pnpm test:ios"],"description":"Run iOS unit tests"}}"#))
    #expect(face.label == "Run iOS unit tests")
    #expect(face.target == nil)
    #expect(ToolFace.command(.array([.string("/bin/bash"), .string("-lc"), .string("echo hi")])) == "echo hi")
}

@Test func readEditAndSearchMatchTheMacWording() {
    let read = ToolFace(fields: fields(#"{"toolKind":"read","title":"Read File","rawInput":{"file_path":"/a/b/WorkspaceHome.swift"},"rawOutput":"1\n2\n3\n"}"#))
    #expect(read.label == "Read" && read.target == "WorkspaceHome.swift" && read.targetIsFile && read.trailing == "3 lines")
    let edit = ToolFace(fields: fields(#"{"toolKind":"edit","title":"Edit","rawInput":{"file_path":"x/A.swift"},"content":[{"type":"diff","oldText":"a\nb\nc","newText":"a\nc\nd\ne"}]}"#))
    #expect(edit.added == 2 && edit.removed == 1)
    let search = ToolFace(fields: fields(#"{"toolKind":"search","title":"grep","rawInput":{"pattern":"PuzzleGlyph("}}"#))
    #expect(search.label == "Search" && search.target == "\"PuzzleGlyph(\"")
    let failed = ToolFace(fields: fields(#"{"toolKind":"execute","title":"pnpm lint","rawInput":{"command":"pnpm lint","description":"Lint"},"status":"failed"}"#))
    // A failed step keeps its own icon; the row says it failed, in red.
    #expect(failed.failed && failed.icon == .terminal && failed.title == "Lint failed")
    let other = ToolFace(fields: fields(#"{"title":"TodoWrite\nmore"}"#))
    #expect(other.label == "TodoWrite …")
}

@Test func aFinishedRunFoldsIntoOneSentence() {
    let r = ToolFace(icon: .read, label: "Read", activity: .explored)
    let x = ToolFace(icon: .terminal, label: "Run", activity: .ran)
    #expect(runSummary([r, r, x]) == "Explored 2 files, ran 1 command")
    #expect(runDuration(milliseconds: 100_000) == "1m 40s")
    #expect(runDuration(milliseconds: 500) == nil)
}
