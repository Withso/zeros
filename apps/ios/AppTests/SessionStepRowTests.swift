import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// A step's row, its boxes, and the group a sheet reads.
@MainActor struct SessionStepRowTests {
    private func step(_ kind: SessionStep.Kind = .command, state: SessionState = .done, payload: String = "{}",
                      id: String = "step") -> SessionStep {
        SessionStep(row: SessionRow(id: id, kind: "tool", payload: payload, createdAt: 1_000), kind: kind, title: "Ran it",
                    doing: "Running it", state: state)
    }

    private func numbers(_ range: ClosedRange<Int>) -> String { range.map(String.init).joined(separator: "\n") }

    // MARK: The right end of a row

    @Test func aRunningStepCountsAndAFinishedOneSaysWhatItDid() {
        var running = step(state: .running)
        running.added = 3
        #expect(SessionStepCorner.of(running) == nil)
        running.startedAt = 5
        #expect(SessionStepCorner.of(running) == .time(since: 5))

        var edited = step(.edited)
        edited.startedAt = 5
        edited.added = 6
        edited.removed = 2
        #expect(SessionStepCorner.of(edited) == .lines(added: 6, removed: 2))
        edited.added = 0
        edited.removed = 0
        #expect(SessionStepCorner.of(edited) == nil)

        var tasks = step(.tasks)
        tasks.note = "3 of 5"
        #expect(SessionStepCorner.of(tasks) == .note("3 of 5"))
        #expect(SessionStepCorner.of(step()) == nil)
    }

    // MARK: Long boxes

    @Test func aLongOutputShowsItsEndAndALongCommandItsStart() {
        #expect(SessionBoxPart.of(numbers(1...100), lines: 3, spare: 1, columns: 10, atStart: false) == "98\n99\n100")
        #expect(SessionBoxPart.of(numbers(1...100), lines: 3, spare: 1, columns: 10, atStart: true) == "1\n2\n3")
        // A few lines more aren't worth a tap.
        #expect(SessionBoxPart.of(numbers(1...4), lines: 3, spare: 1, columns: 10, atStart: false) == nil)
    }

    @Test func aLineThatWrapsCountsAsOftenAsItDoes() {
        let long = String(repeating: "a", count: 45)
        #expect(SessionBoxPart.of("first\n" + long, lines: 3, spare: 0, columns: 10, atStart: false) == String(long.suffix(30)))
        #expect(SessionBoxPart.of(long + "\nlast", lines: 3, spare: 0, columns: 10, atStart: true) == String(long.prefix(30)))
    }

    @Test func aBoxOffersToShowAllAndSaysWhatIsMissing() {
        let output = SessionStepBox(id: 0, title: "Output", content: .output(numbers(1...100), leftOut: 7), copyText: "all")
        let part = SessionBoxFace(output, of: step(), unfolded: false)
        #expect(part.reach == .part && part.missing == nil && part.copyText == "all")
        guard case let .text(words, endsLast) = part.content else { Issue.record("No text"); return }
        #expect(endsLast && String(words.characters).hasSuffix("99\n100") && !String(words.characters).hasPrefix("1\n"))

        let whole = SessionBoxFace(output, of: step(), unfolded: true)
        #expect(whole.reach == .unfolded && whole.missing != nil)
        guard case let .text(all, _) = whole.content else { Issue.record("No text"); return }
        #expect(String(all.characters) == numbers(1...100))

        let short = SessionBoxFace(SessionStepBox(id: 0, title: "Error", content: .error("no\n\n", leftOut: 0), copyText: "no"),
                                   of: step(), unfolded: false)
        #expect(short.reach == .all && short.isError)
        #expect(short.content == .text(AttributedString("no"), endsLast: true))
    }

    @Test func aFilesOutputBeginsAtItsStart() {
        let file = SessionStepBox(id: 0, title: "Row.swift", content: .output(numbers(1...100), leftOut: 0), copyText: "")
        guard case let .text(words, endsLast) = SessionBoxFace(file, of: step(.read), unfolded: false).content else {
            Issue.record("No text")
            return
        }
        #expect(!endsLast && String(words.characters).hasPrefix("1\n2\n"))
    }

    @Test func aLongChangeShowsItsFirstLines() {
        let lines = (1...60).map { ToolDiff.Line(change: .added, number: $0, text: "line \($0)") }
        let box = SessionStepBox(id: 0, title: "Change", content: .change(lines, more: 0), copyText: "")
        guard case .change(let shown) = SessionBoxFace(box, of: step(.edited), unfolded: false).content else {
            Issue.record("No change")
            return
        }
        #expect(shown.count == SessionBoxFace.changeLines && shown.first?.number == 1)
    }

    @Test func theKindOfFileComesFromEveryShapeOfAnEdit() {
        #expect(SessionBoxFace.language(of: step(payload: #"{"rawInput":{"file_path":"App/Row.swift"}}"#)) == "swift")
        #expect(SessionBoxFace.language(of: step(payload: #"{"content":[{"type":"diff","path":"src/row.TS"}]}"#)) == "ts")
        #expect(SessionBoxFace.language(of: step(payload: #"{"rawInput":{"changes":[{"path":"a/b.py"}]}}"#)) == "py")
        #expect(SessionBoxFace.language(of: step(payload: #"{"rawInput":{"path":"apps/.env"}}"#)) == nil)
        #expect(SessionBoxFace.language(of: step()) == nil)
    }

    // MARK: The group of a sheet

    @Test func aGroupIsFoundWhereverItStands() {
        func work(_ id: String, _ title: String) -> SessionWork { SessionWork(id: id, steps: [step(id: id)], title: title) }
        var page = SessionPage(items: [.work(work("a", "Read 1 file")), .note(id: "n", text: "")])
        page.live = SessionLive(text: "Thinking", since: nil, work: work("b", "Edited 1 file"))
        page.helpers["h"] = SessionHelper(id: "h", name: "Review", task: nil, state: .running, line: nil, startedAt: nil, endedAt: nil,
                                          inBackground: false, taskID: nil, items: [.work(work("c", "Ran 1 command"))], live: nil)
        #expect(page.work("a")?.title == "Read 1 file")
        #expect(page.work("b")?.title == "Edited 1 file")
        #expect(page.work("c")?.title == "Ran 1 command")
        #expect(page.work("d") == nil)
    }

    @Test func aHelpersStepKnowsItsPage() {
        let row = step(.helper, payload: #"{"toolCallId":"call"}"#)
        let helper = SessionHelper(id: "call", name: "Review", task: nil, state: .done, line: nil, startedAt: nil, endedAt: nil,
                                   inBackground: false, taskID: nil, items: [], live: nil)
        #expect(row.helper(in: SessionPage(helpers: ["call": helper])) == "call")
        #expect(row.helper(in: SessionPage()) == nil)
        #expect(step(.command, payload: #"{"toolCallId":"call"}"#).helper(in: SessionPage(helpers: ["call": helper])) == nil)
    }

    // MARK: Open steps

    @Test func aStepOpensWithItsBoxesAndGoesOnWithItsOutput() async {
        let state = SessionStepsState()
        func command(_ output: String) -> SessionStep {
            step(state: .running, payload: #"{"rawInput":{"command":"ls"},"rawOutput":"\#(output)"}"#)
        }
        await state.update(command("a"))
        #expect(!state.isOpen("step"))
        await state.open(command("a"), with: nil)
        #expect(state.boxes["step"]?.map(\.copyText) == ["ls", "a"])
        await state.update(command("a b"))
        #expect(state.boxes["step"]?.last?.copyText == "a b")
        state.close("step", with: nil)
        await state.update(command("a b c"))
        #expect(!state.isOpen("step"))
    }

    @Test func everyKindHasItsOwnIcon() {
        let kinds: [SessionStep.Kind] = [.thought, .said, .read, .picture, .edited, .deleted, .moved, .command, .searched, .listed, .web,
                                         .opened, .helper, .connector, .pullRequest, .skill, .tasks, .waited, .other]
        #expect(Set(kinds.map(\.icon)).count == kinds.count)
    }
}
