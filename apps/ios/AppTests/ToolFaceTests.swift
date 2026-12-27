import Testing
import Foundation
import ZerosCore
@testable import Zeros

/// Codex runs its commands in a shell; the row shows what was typed.
@Test func aShellAroundACommandIsTakenOff() {
    #expect(ToolFace.command(.array([.string("/bin/bash"), .string("-lc"), .string("echo hi")])) == "echo hi")
    #expect(ToolFace.command(.array([.string("git"), .string("status")])) == "git status")
    #expect(ToolFace.command(.string("")) == nil)
}

/// A long script stays out of the row: it shows as one line.
@Test func aScriptIsOneLine() {
    #expect(ToolFace.oneLine("cat > /tmp/find.py <<'EOF'\nimport json, os, sys\nEOF", limit: 120) == "cat > /tmp/find.py <<'EOF' …")
    #expect(ToolFace.oneLine("  one   two\n", limit: 120) == "one two")
    #expect(ToolFace.oneLine("one two", limit: 3) == "one…")
}
