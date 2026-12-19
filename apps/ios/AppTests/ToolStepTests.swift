import Testing
import Foundation
import ZerosCore
@testable import Zeros

private func fields(_ json: String) -> [String: CloudJSONValue] {
    try! JSONDecoder().decode([String: CloudJSONValue].self, from: Data(json.utf8))
}

private func page(_ rows: [(String, String, String, Int)]) throws -> TranscriptPage {
    var indexed: [Int: CloudIndexedMessage] = [:]
    for (index, record) in rows.enumerated() {
        let data = try JSONSerialization.data(withJSONObject: ["index": index, "msgId": record.0,
            "kind": record.1, "payload": record.2, "createdAt": record.3])
        indexed[index] = try JSONDecoder().decode(CloudIndexedMessage.self, from: data)
    }
    let key = ChatCacheKey(environment: "fixture", accountID: "a", organizationID: "o", workspaceID: "w", chatID: "c")
    let snapshot = TranscriptSnapshot(revision: 1, messageCount: indexed.count, rows: indexed, historyState: nil)
    return TranscriptPage(read: .init(key: key, generation: UUID(), snapshot: snapshot)) { _, _ in [] }
}

/// The Chat board's failed step: "Lint failed" in red, with the exit code the command gave on the right.
@Test func aFailedStepSaysSoWithItsExitCode() {
    let lint = ToolFace(fields: fields(#"{"toolKind":"execute","title":"pnpm lint","rawInput":{"command":"pnpm lint","description":"Lint"},"status":"failed","rawOutput":{"stdout":"error  Unexpected any","exitCode":1},"createdAt":1000,"settledAt":5000}"#))
    #expect(lint.title == "Lint failed" && lint.icon == .terminal)
    #expect(lint.exitCode == 1 && lint.result == "exit 1" && lint.duration == nil)
    // Providers wrap the code in an envelope; a code with a fraction is no code.
    #expect(ToolFace.exitCode(.object(["value": .object(["exitCode": .integer(2)])])) == 2)
    #expect(ToolFace.exitCode(.object(["success": .object(["exitCode": .integer(4)])])) == 4)
    #expect(ToolFace.exitCode(.object(["result": .object(["value": .object(["exitCode": .number(3)])])])) == 3)
    #expect(ToolFace.exitCode(.object(["exitCode": .number(1.5)])) == nil)
    #expect(ToolFace.exitCode(.string("exit 1")) == nil)
    // A failure with no code only says that it failed.
    let read = ToolFace(fields: fields(#"{"toolKind":"read","title":"Read","rawInput":{"file_path":"a.swift"},"status":"failed"}"#))
    #expect(read.title == "Read failed" && read.result == nil)
}

/// A settled command shows how long it took; one still running counts from when it started; a read shows what it read.
@Test func aSettledCommandShowsItsTimeAndARunningOneCounts() {
    let ran = ToolFace(fields: fields(#"{"toolKind":"execute","title":"pnpm test","rawInput":{"command":"pnpm test"},"status":"completed","createdAt":1000,"settledAt":63000}"#))
    #expect(!ran.running && ran.duration == "1m 02s" && ran.result == "1m 02s")
    let running = ToolFace(fields: fields(#"{"toolKind":"execute","title":"pnpm test","rawInput":{"command":"pnpm test"},"status":"in_progress","createdAt":1000}"#))
    #expect(running.running && running.startedAt == 1000 && running.duration == nil && running.result == nil)
    let pending = ToolFace(fields: fields(#"{"toolKind":"execute","title":"pnpm test","status":"pending"}"#))
    #expect(pending.running)
    let read = ToolFace(fields: fields(#"{"toolKind":"read","title":"Read","rawInput":{"file_path":"a.swift"},"rawOutput":"1\n2\n","status":"completed","createdAt":1000,"settledAt":9000}"#))
    #expect(read.duration == nil && read.result == "2 lines")
}

@Test func durationsReadAsOnTheChatBoard() {
    #expect(runDuration(milliseconds: 48_000) == "48s")
    #expect(runDuration(milliseconds: 62_000) == "1m 02s")
    #expect(runDuration(milliseconds: 134_000) == "2m 14s")
    #expect(runDuration(milliseconds: 3_900_000) == "1h 05m")
    // A turn's footer counts whole minutes: "Worked for 6m".
    #expect(workedDuration(milliseconds: 12_000) == "12s")
    #expect(workedDuration(milliseconds: 360_500) == "6m")
    #expect(workedDuration(milliseconds: 3_600_000) == "1h")
    #expect(workedDuration(milliseconds: 3_900_000) == "1h 5m")
    #expect(workedDuration(milliseconds: 999) == nil)
}

/// An opened edit shows its changed lines: Claude's patch with the file's own numbers, else the old and new text
/// compared here, with two lines of context.
@Test func anEditOpensToItsChangedLines() {
    let patched = ToolDiff.of(fields(#"{"rawOutput":{"structuredPatch":[{"oldStart":10,"oldLines":3,"newStart":10,"newLines":4,"lines":[" let a = 1","-let b = 2","+let b = 3","+let c = 4"," return","\\ No newline at end of file"]}]}}"#), input: [:])
    #expect(patched?.lines.map(\.change) == [.context, .removed, .added, .added, .context])
    #expect(patched?.lines.map(\.number) == [10, 11, 11, 12, 13])
    #expect(patched?.lines.map(\.text) == ["let a = 1", "let b = 2", "let b = 3", "let c = 4", "return"])

    let compared = ToolDiff.of(fields(#"{"content":[{"type":"diff","path":"A.swift","oldText":"a\nb\nc\nd\ne\nf","newText":"a\nb\nc\nD\ne\nf"}]}"#), input: [:])
    #expect(compared?.lines.map(\.text) == ["b", "c", "d", "D", "e", "f"])
    #expect(compared?.lines.map(\.change) == [.context, .context, .removed, .added, .context, .context])
    #expect(compared?.lines.allSatisfy { $0.number == nil } == true)

    // A new file's lines are numbered from one.
    let created = ToolDiff.compare(old: "", new: "x\ny\n")
    #expect(created.map(\.change) == [.added, .added] && created.map(\.number) == [1, 2])

    // A removal reads before the line that replaces it, and unchanged lines between changes stay.
    let mixed = ToolDiff.compare(old: "a\nb\nc", new: "a2\nb\nc2")
    #expect(mixed.map(\.change) == [.removed, .added, .context, .removed, .added])

    // Two edits in one step read apart; an edit's own strings stand in when there are no diff blocks.
    let two = ToolDiff.of(fields(#"{"content":[{"type":"diff","oldText":"a","newText":"b"},{"type":"diff","oldText":"c","newText":"d"}]}"#), input: [:])
    #expect(two?.lines.map(\.change) == [.removed, .added, .gap, .removed, .added])
    let strings = ToolDiff.of([:], input: fields(#"{"old_string":"x","new_string":"y"}"#))
    #expect(strings?.lines.map(\.text) == ["x", "y"])
    #expect(ToolDiff.of([:], input: [:]) == nil)
}

@Test func aLongEditKeepsItsFirstLinesAndCountsTheRest() {
    let long = (0..<500).map { "line \($0)" }.joined(separator: "\n")
    let bounded = ToolDiff.of([:], input: ["old_string": .string(""), "new_string": .string(long)])
    #expect(bounded?.lines.count == ToolDiff.limit && bounded?.more == 100)
    // Too large to compare line by line: the changed middle reads as replaced, without stalling.
    let old = (0..<600).map { "a\($0)" }.joined(separator: "\n"), new = (0..<600).map { "b\($0)" }.joined(separator: "\n")
    let replaced = ToolDiff.compare(old: old, new: new)
    #expect(replaced.count == 1200 && replaced.prefix(600).allSatisfy { $0.change == .removed })
    let wide = ToolDiff.compare(old: "", new: String(repeating: "x", count: 1000))
    #expect(ToolDiff.of([:], input: ["new_string": .string(String(repeating: "x", count: 1000))])?.lines.first?.text.count
            == ToolDiff.lineLimit + 1)
    #expect(wide.first?.text.count == 1000)
}

@Test func aModeSwitchNamesTheModeAsTheComposerDoes() {
    #expect(TranscriptEntry.switchedTo(mode: "plan") == "Switched to Plan mode")
    #expect(TranscriptEntry.switchedTo(mode: "bypassPermissions") == "Switched to Full access")
    #expect(TranscriptEntry.switchedTo(mode: "default") == "Switched to Ask")
    #expect(TranscriptEntry.switchedTo(mode: "review") == "Switched to review")
}

/// A turn that ends in a plan ran in Plan mode: the divider sits above that turn's first step, once.
@Test func planModeIsMarkedAboveTheTurnThatEndedInAPlan() throws {
    let review = "5f0c8a2e-3b7d-4c1e-9a6f-2d8e4b1c7a90"
    let plan = #"{"title":"ExitPlanMode","toolCallId":"x","status":"pending","rawInput":{"plan":"1. Do it"},"rawOutput":{"zerosPlanReview":""# + review + #""}}"#
    let rows: [(String, String, String, Int)] = [
        ("ask-1", "text", #"{"role":"user","text":"Fix it"}"#, 0),
        ("answer-1", "text", #"{"role":"agent","text":"Fixed."}"#, 1000),
        ("ask-2", "text", #"{"role":"user","text":"Plan the next step"}"#, 2000),
        ("look", "text", #"{"role":"agent","text":"Looking first."}"#, 3000),
        ("read", "tool", #"{"title":"Read","toolCallId":"r","toolKind":"read","status":"completed"}"#, 4000),
        ("plan", "tool", plan, 5000),
    ]
    let planned = try page(rows)
    let first = try #require(planned.groups.first { group in group.entries.contains { $0.id == "look" } })
    #expect(planned.planModeStarts == [first.id])
    #expect(try page(Array(rows.prefix(5))).planModeStarts.isEmpty)
}

/// "Thought for 8s": the provider's own figure, else the time until the agent's next step.
@Test func aThoughtSaysHowLongItTook() throws {
    let rows: [(String, String, String, Int)] = [
        ("ask", "text", #"{"role":"user","text":"Why?"}"#, 0),
        ("timed", "thinking", #"{"text":"Considering","durationMs":4200}"#, 1000),
        ("untimed", "thinking", #"{"text":"Weighing"}"#, 10_000),
        ("answer", "text", #"{"role":"agent","text":"Because."}"#, 18_000),
        ("last", "thinking", #"{"text":"Still going"}"#, 19_000),
    ]
    let entries = try page(rows).groups.flatMap(\.entries)
    #expect(entries.first { $0.id == "timed" }?.duration == 4200)
    #expect(entries.first { $0.id == "untimed" }?.duration == 8000)
    // Nothing follows the newest thought yet: it may still be thinking.
    #expect(entries.first { $0.id == "last" }?.duration == nil)
    // Stopped mid-thought: what follows is your next message, hours later, which isn't how long it thought.
    let stopped = try page(rows + [("again", "text", #"{"role":"user","text":"Go on"}"#, 11_000_000)])
    #expect(stopped.groups.flatMap(\.entries).first { $0.id == "last" }?.duration == nil)
}

/// An opened command keeps what was typed apart from what it printed.
@Test func anOpenedCommandKeepsItsCommandApartFromItsOutput() throws {
    let rows: [(String, String, String, Int)] = [
        ("ask", "text", #"{"role":"user","text":"Lint"}"#, 0),
        ("lint", "tool", #"{"title":"pnpm lint","toolCallId":"l","toolKind":"execute","status":"failed","rawInput":{"command":"pnpm lint","description":"Lint"},"rawOutput":{"stdout":"error  Unexpected any","exitCode":1}}"#, 1000),
        ("edit", "tool", #"{"title":"Edit","toolCallId":"e","toolKind":"edit","status":"completed","rawInput":{"file_path":"/r/A.swift","old_string":"a","new_string":"b"}}"#, 2000),
    ]
    let entries = try page(rows).groups.flatMap(\.entries)
    let lint = try #require(entries.first { $0.id == "lint" }?.tool)
    #expect(lint.command?.full == "pnpm lint")
    #expect(!lint.output.full.contains("pnpm lint") && lint.output.full.contains("Unexpected any"))
    #expect(lint.diff == nil)
    let edit = try #require(entries.first { $0.id == "edit" }?.tool)
    #expect(edit.command == nil && edit.diff?.lines.map(\.text) == ["a", "b"])
}

/// VoiceOver says how long a step took in words, as on the Accessibility board: "48 seconds", not "48s".
@Test func spokenDurationsAreWords() {
    #expect(spokenDuration(milliseconds: 999) == nil)
    let short = spokenDuration(milliseconds: 48_400)
    #expect(short?.contains("48") == true && short?.contains("second") == true && short?.contains("s ") != true)
    let long = spokenDuration(milliseconds: 134_000)
    #expect(long?.contains("2 minute") == true && long?.contains("14 second") == true)
}

/// A bad time in a payload reads as none instead of trapping, so the chat still opens.
@Test func absurdTimesReadAsNone() {
    #expect(CloudJSONValue.number(1e300).milliseconds == nil)
    #expect(CloudJSONValue.number(-.infinity).milliseconds == nil)
    #expect(CloudJSONValue.integer(.max).milliseconds == nil)
    #expect(CloudJSONValue.number(1_700_000_000_123.9).milliseconds == 1_700_000_000_123)
    #expect(CloudJSONValue.integer(1_700_000_000_123).milliseconds == 1_700_000_000_123)
}

/// The turn at work is the one after the newest message. This phone's own message the page doesn't have yet starts a
/// turn with nothing to show; one the page has, with a newer message from another device after it, is history.
@Test func theTurnAtWorkFollowsTheNewestMessage() throws {
    let shown = try page([
        ("mine", "text", #"{"role":"user","text":"Fix it"}"#, 0),
        ("done", "text", #"{"role":"agent","text":"Fixed."}"#, 1000),
        ("theirs", "text", #"{"role":"user","text":"Now the docs"}"#, 2000),
        ("writing", "text", #"{"role":"agent","text":"Writing them."}"#, 3000),
    ])
    #expect(shown.turnAtWork(busy: true, delivered: nil) == ["writing"])
    #expect(shown.turnAtWork(busy: false, delivered: nil).isEmpty)
    #expect(shown.turnAtWork(busy: true, delivered: "mine") == ["writing"])
    #expect(shown.turnAtWork(busy: true, delivered: "next").isEmpty)
}
