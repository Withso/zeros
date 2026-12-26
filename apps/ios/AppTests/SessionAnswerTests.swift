import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What the menus of a message and an answer open: details, plain text, days and names; and the fold of a long message.
struct SessionAnswerTests {
    /// Thursday, December 24, 2026, 14:00 in London.
    private static let when: SessionWhen = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/London")!
        let locale = Locale(identifier: "en_GB")
        calendar.locale = locale
        return SessionWhen(now: Date(timeIntervalSince1970: 1_798_120_800), calendar: calendar, locale: locale)
    }()
    private static let morning = 1_798_103_520

    private func date(daysAgo days: Int) -> Date { Date(timeIntervalSince1970: Double(Self.morning - days * 86_400)) }

    @Test func aMessageSaysWhenItWasSent() {
        #expect(Self.when.sent(date(daysAgo: 0)) == "Sent today, 09:12")
        #expect(Self.when.sent(date(daysAgo: 1)) == "Sent yesterday, 09:12")
        #expect(Self.when.sent(date(daysAgo: 4)) == "Sent on 20 December, 09:12")
        #expect(Self.when.moment(date(daysAgo: 0)) == "Today, 09:12")
        #expect(Self.when.dated(date(daysAgo: 0)) == "24 December, 09:12")
        #expect(Self.when.dated(date(daysAgo: 366)) == "23 December 2025, 09:12")
    }

    @Test func detailsReadAsTheFrame() {
        let start = Self.morning * 1000
        let turn = SessionTurn(agent: "claude", model: "claude-opus-5-6", effort: "high", startedAt: start, endedAt: start + 12_300,
                               read: 48_200, cached: 41_000, written: 1_140, dollars: 0.09)
        let details = SessionDetails(turn, options: nil, when: Self.when)
        #expect(details.run.map(\.label) == ["Agent", "Model", "Started", "Worked for"])
        #expect(details.run.map(\.value) == ["Claude Code", "Opus 5.6, High", "Today, 09:12", "12s"])
        #expect(details.tokens.map(\.label) == ["Read", "From the cache", "Written"])
        #expect(details.tokens.map(\.value) == ["48,200", "41,000", "1,140"])
        #expect(details.cost.map(\.label) == ["Cost"] && details.cost.first?.value.hasSuffix("0.09") == true)
    }

    @Test func detailsLeaveOutWhatNobodyKnows() {
        #expect(SessionDetails(SessionTurn(), options: nil, when: Self.when).isEmpty)
        let some = SessionDetails(SessionTurn(agent: "codex", written: 5, dollars: 0.001), options: nil, when: Self.when)
        #expect(some.run.map(\.label) == ["Agent"] && some.tokens.map(\.label) == ["Written"])
        // Something that cost less than a cent didn't cost nothing.
        #expect(some.cost.first?.value.hasPrefix("Less than") == true)
    }

    @Test func anAnswerBecomesPlainText() {
        let item = { (marker: String, text: String, checked: Bool?) in
            SessionBlock.Item(marker: marker, checked: checked, depth: 0, blocks: [.text(AttributedString(text))])
        }
        let blocks: [SessionBlock] = [
            .heading(2, AttributedString("Run stream")), .text(AttributedString("It draws it.")),
            .list([item("•", "Beat: 95 ms", nil), item("", "Slide", true)]), .divider,
            .code("let a = 1\nlet b = 2", language: "swift"),
            .table([[AttributedString("Where"), AttributedString("Beat")], [AttributedString("Mac"), AttributedString("95 ms")]]),
        ]
        #expect(SessionPlainText(blocks).text == """
            Run stream

            It draws it.

            • Beat: 95 ms
            ☑ Slide

            let a = 1
            let b = 2

            Where\tBeat
            Mac\t95 ms
            """)
        #expect(SessionPlainText(text: "as **written**").text == "as **written**")
    }

    @Test func onlyALongMessageFolds() {
        #expect(!SessionFold.folds("how does the run stream loader work on iOS?"))
        #expect(!SessionFold.folds(String(repeating: "line\n", count: 9)))
        #expect(SessionFold.folds(String(repeating: "line\n", count: 12)))
        #expect(SessionFold.folds(String(repeating: "word ", count: 90)))
        #expect(SessionFold.start(String(repeating: "x", count: 100_000)).count < 1_000)
    }
}
