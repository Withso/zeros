import Foundation
import ZerosCore

/// What a question's card says. Pure, so it can be tested without a screen.
nonisolated enum SessionQuestionWords {
    /// An agent writes its question in Markdown; the card shows it as plain words.
    static func title(_ item: LiveQuestion.Item) -> String {
        plainText(markdown: item.approvalPrompt ?? item.prompt).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func placeholder(_ item: LiveQuestion.Item) -> String {
        if LiveAskDraft.isOptional(item) { return String(localized: "Optional") }
        if let name = words(item.field?.label) { return name }
        return item.secret ? String(localized: "Key or password") : String(localized: "Required")
    }

    /// A form's title: the tool's own message, or who asks when it sent none.
    static func title(_ form: LiveQuestion.Form?) -> String {
        if let message = words(form?.message) { return message }
        guard let server = words(form?.server) else { return String(localized: "A connected tool asks for some details") }
        return String(localized: "\(server) asks for some details")
    }

    /// The tool behind a form whose own message doesn't name it: the card always says who asks.
    static func asker(_ form: LiveQuestion.Form?) -> String? {
        guard let server = words(form?.server), !title(form).localizedCaseInsensitiveContains(server) else { return nil }
        return server
    }

    /// The title of what is on screen: the whole form, or the question that is its turn.
    static func title(of question: LiveQuestion, on page: Int) -> String {
        question.isForm ? title(question.form) : title(question.items[page])
    }

    /// The question on screen. A form stands on one page.
    static func page(_ draft: LiveAskDraft, of question: LiveQuestion) -> Int {
        question.isForm ? 0 : min(max(draft.page, 0), question.items.count - 1)
    }

    /// How many questions can be reached: up to the first one without an answer, so that none is passed over unseen.
    static func reachable(_ draft: LiveAskDraft, of question: LiveQuestion) -> Int {
        let open = question.items.firstIndex { draft.answer(to: $0) == nil } ?? question.items.count - 1
        return max(open, page(draft, of: question)) + 1
    }

    /// Claude and Codex write "(Recommended)" at the end of an option's label. The card shows it as a mark of its own;
    /// what is sent back stays the label as it came.
    static func label(_ label: String) -> (words: String, recommended: Bool) {
        let mark = "(recommended)"
        let whole = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard whole.lowercased().hasSuffix(mark) else { return (label, false) }
        let words = whole.dropLast(mark.count).trimmingCharacters(in: .whitespacesAndNewlines)
        return words.isEmpty ? (label, false) : (words, true)
    }

    /// "2 of 3".
    static func counter(_ page: Int, of count: Int) -> String { String(localized: "\(page + 1) of \(count)") }

    /// The folded card's second line: the ready answers, or what to do when there are none. A secret has its own field,
    /// so its card never asks for it here.
    static func small(_ question: LiveQuestion, on page: Int, written: String) -> String? {
        if question.isForm { return question.items.compactMap(\.field?.label).joined(separator: ", ") }
        let item = question.items[page]
        if !item.options.isEmpty { return item.options.map { label($0.label).words }.joined(separator: ", ") }
        return item.secret || !written.isEmpty ? nil : String(localized: "Write your answer below")
    }

    /// The draft with the secrets in it, only for as long as it takes to read it.
    static func filled(_ draft: LiveAskDraft, with secrets: [String: String], for question: LiveQuestion) -> LiveAskDraft {
        var whole = draft
        for item in question.items where item.secret {
            if let text = secrets[item.id], !text.isEmpty { whole.write(text, for: item) }
        }
        return whole
    }

    private static func words(_ text: String?) -> String? {
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        return text
    }
}

/// The time a question has left before the workspace goes on without an answer. As on the Mac it shows only near the
/// end: a clock that runs all the time reads as pressure.
nonisolated enum SessionQuestionTime {
    static let window = 300

    /// "0:42" in the last five minutes, else nil.
    static func left(until end: Date, at now: Date) -> String? {
        // A moment on the whole second may read a hair more than it.
        let seconds = Int((end.timeIntervalSince(now) - 0.001).rounded(.up))
        guard seconds > 0, seconds <= window else { return nil }
        let rest = seconds % 60
        return "\(seconds / 60):\(rest < 10 ? "0" : "")\(rest)"
    }

    /// When the card has something new to say: once a second in the last five minutes, and not before.
    static func ticks(from start: Date, until end: Date) -> [Date] {
        [start] + stride(from: window, through: 0, by: -1).map { end.addingTimeInterval(-Double($0)) }.filter { $0 > start }
    }
}

/// The buttons under a question.
nonisolated struct SessionQuestionButtons: Equatable {
    enum Side: Equatable { case back, skip, decline }
    enum Main: Equatable { case next, send, again }

    /// The quiet one at the left.
    let side: Side?
    /// As narrow as its word, since the bright one is what you most likely want.
    let narrow: Bool
    /// The bright one; nil where the message field sends the answer.
    let main: Main?
    let title: String
    /// The bright one can be pressed.
    let ready: Bool

    /// `ending`: the time that is left shows. `changed`: whether the card changed since its answer left, nil when a new
    /// card can't know.
    init(_ question: LiveQuestion, draft: LiveAskDraft, ending: Bool = false, unconfirmed: Bool = false, changed: Bool? = nil) {
        let page = SessionQuestionWords.page(draft, of: question), item = question.items[page]
        let last = question.isForm || page == question.items.count - 1
        let several = !question.isForm && question.items.count > 1
        let secret = question.items.contains(where: \.secret)
        let whole = draft.answers(to: question) != nil

        side = if several, page > 0 { .back } else if question.isForm || question.allowsDecline { .decline }
            else if ending || secret { .skip } else { nil }
        narrow = side == .back || (side == .skip && !secret)

        if !last {
            main = .next
            title = String(localized: "Next")
            ready = draft.answer(to: item) != nil
        } else if unconfirmed {
            main = .again
            title = String(localized: "Try again")
            ready = whole || changed != true
        } else {
            let elsewhere = !several && !question.isForm && !item.secret && item.options.isEmpty && !whole
            main = elsewhere ? nil : .send
            title = if several || question.isForm { String(localized: "Send") }
                else if item.multiSelect, let answer = draft.answer(to: item) { Self.send(answer) }
                else { side == nil ? String(localized: "Send answer") : String(localized: "Send") }
            ready = whole
        }
    }

    /// "Send 3 answers" where more than one can be picked, so you see that all of them go.
    private static func send(_ answer: LiveAnswer) -> String {
        sessionCounted("Send ^[\(answer.selectedOptionIds.count + (answer.freeText == nil ? 0 : 1)) answer](inflect: true)")
    }
}
