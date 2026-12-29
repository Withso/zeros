import Testing
import Foundation
import ZerosCore
@testable import Zeros

/// Providers wrap a command's exit code in an envelope; a code with a fraction is no code.
@Test func theExitCodeIsFoundInEveryEnvelope() {
    #expect(ToolFace.exitCode(.object(["exitCode": .integer(1)])) == 1)
    #expect(ToolFace.exitCode(.object(["value": .object(["exitCode": .integer(2)])])) == 2)
    #expect(ToolFace.exitCode(.object(["success": .object(["exitCode": .integer(4)])])) == 4)
    #expect(ToolFace.exitCode(.object(["result": .object(["value": .object(["exitCode": .number(3)])])])) == 3)
    #expect(ToolFace.exitCode(.object(["exitCode": .number(1.5)])) == nil)
    #expect(ToolFace.exitCode(.string("exit 1")) == nil)
}

@Test func durationsReadAsOnTheChatBoard() {
    #expect(runDuration(milliseconds: 48_000) == "48s")
    #expect(runDuration(milliseconds: 62_000) == "1m 02s")
    #expect(runDuration(milliseconds: 134_000) == "2m 14s")
    #expect(runDuration(milliseconds: 3_900_000) == "1h 05m")
}

/// Two texts compared here, with two lines of context.
@Test func aChangeIsWorkedOutFromTheTwoTexts() {
    let compared = ToolDiff.compare(old: "a\nb\nc\nd\ne\nf", new: "a\nb\nc\nD\ne\nf")
    #expect(compared.map(\.text) == ["b", "c", "d", "D", "e", "f"])
    #expect(compared.map(\.change) == [.context, .context, .removed, .added, .context, .context])
    #expect(compared.allSatisfy { $0.number == nil })

    // A new file's lines are numbered from one.
    let created = ToolDiff.compare(old: "", new: "x\ny\n")
    #expect(created.map(\.change) == [.added, .added] && created.map(\.number) == [1, 2])

    // A removal reads before the line that replaces it, and unchanged lines between changes stay.
    let mixed = ToolDiff.compare(old: "a\nb\nc", new: "a2\nb\nc2")
    #expect(mixed.map(\.change) == [.removed, .added, .context, .removed, .added])
}

@Test func aVeryLargeChangeReadsAsReplaced() {
    // Too large to compare line by line: the changed middle reads as replaced, without stalling.
    let old = (0..<600).map { "a\($0)" }.joined(separator: "\n"), new = (0..<600).map { "b\($0)" }.joined(separator: "\n")
    let replaced = ToolDiff.compare(old: old, new: new)
    #expect(replaced.count == 1200 && replaced.prefix(600).allSatisfy { $0.change == .removed })
}

/// A bad time in a payload reads as none instead of trapping, so the chat still opens.
@Test func absurdTimesReadAsNone() {
    #expect(CloudJSONValue.number(1e300).milliseconds == nil)
    #expect(CloudJSONValue.number(-.infinity).milliseconds == nil)
    #expect(CloudJSONValue.integer(.max).milliseconds == nil)
    #expect(CloudJSONValue.number(1_700_000_000_123.9).milliseconds == 1_700_000_000_123)
    #expect(CloudJSONValue.integer(1_700_000_000_123).milliseconds == 1_700_000_000_123)
}
