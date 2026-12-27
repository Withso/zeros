import Foundation
import ZerosCore

/// A second chat of the workspace that knows this one up to an answer. What it knows travels, unseen in the chat, before
/// the words of its first message, as on the Mac. The agent reads these words, so they are never translated.
nonisolated struct SessionSideChat: Equatable, Sendable {
    /// The steps that go along whole: enough to see where the work stood, without every command before it.
    static let steps = 20
    static let longestQuote = 600
    /// The longest words of one message, and of one step's input or output.
    static let longestWords = 20_000
    static let longestPayload = 2_000
    /// Even before JSON escaping, any more history than this cannot fit.
    static let longest = PromptAttachment.maxRequestBytes

    nonisolated enum Preamble: Equatable, Sendable {
        case sideChat(SessionSideChat)
        case saved(String)
    }

    let title: String
    /// The answer it starts from.
    let quote: String
    private let sections: [String]
    /// It begins with the chat's first message.
    let isComplete: Bool

    /// Nil when the chat doesn't hold the answer any more.
    init?(_ page: SessionPage, title: String, from answer: String) {
        guard let end = page.items.firstIndex(where: { $0.id == answer }), case .words(let words) = page.items[end] else { return nil }
        let items = page.items[...end]
        self.title = title
        quote = Self.quote(words.text)
        var kept: [String] = [], length = 0, whole = true
        for section in Self.sections(items).reversed() {
            guard kept.isEmpty || length + section.utf8.count <= Self.longest else {
                whole = false
                break
            }
            kept.append(section)
            length += section.utf8.count + 2
        }
        sections = kept.reversed()
        isComplete = whole && page.startsHere
    }

    private func transcript(dropping count: Int) -> String {
        (["# \(title)\n\nhandoff transcript\n\n---"] + sections.dropFirst(count)).joined(separator: "\n\n")
    }

    var transcript: String { transcript(dropping: 0) }
    var prefix: String { prefix(dropping: 0) }

    /// Stands before the first message's own words.
    private func prefix(dropping count: Int) -> String {
        let quoted = quote.components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n")
        let omitted = isComplete && count == 0 ? ""
            : "\n\nEarlier messages were omitted because the conversation exceeded the transcript read limit."
        return """
            \(Self.opening) from="\(title.replacing("\"", with: "'"))" kind="side_chat">
            This is a side chat branched from another conversation at the message quoted below. The transcript is that conversation up to and including the message, for context only; it is not a new request. Answer the user message that follows it.

            Branched from:
            \(quoted)

            \(transcript(dropping: count))\(omitted)
            \(Self.closing)
            """
    }

    /// Keep the longest suffix of whole messages the actual request can carry, including the copy in retryText.
    /// Try the complete chat first, since shortening it also adds an omission notice.
    func fitting(_ encode: (String?) throws -> CloudPendingSend) throws -> CloudPendingSend {
        do { return try encode(prefix) } catch CloudPromptValidationError.tooLarge {}
        var low = 1, high = sections.count
        var best: CloudPendingSend?
        while low <= high {
            let count = (low + high) / 2
            do {
                best = try encode(prefix(dropping: count))
                high = count - 1
            } catch CloudPromptValidationError.tooLarge {
                low = count + 1
            }
        }
        // Even the quote can be too much. The original message still has to pass the same check.
        return try best ?? encode(nil)
    }

    /// Worked out away from the screen, because a chat can be long.
    @concurrent static func prepare(_ page: SessionPage, title: String, from answer: String) async -> SessionSideChat? {
        SessionSideChat(page, title: title, from: answer)
    }

    static let opening = "<context_handoff"
    private static let closing = "</context_handoff>\n\nUser message:\n"

    /// What a message that waits carries along, so that changing its words keeps it.
    static func prefix(of text: String) -> String? {
        guard text.hasPrefix(opening), let end = text.range(of: closing, options: .backwards) else { return nil }
        return String(text[..<end.upperBound])
    }

    // MARK: The chat as text

    private static func quote(_ text: String) -> String {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines).replacing(#/\n{3,}/#, with: "\n\n")
        guard words.count > longestQuote else { return words }
        return words.prefix(longestQuote - 1).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    private static func sections(_ items: ArraySlice<SessionItem>) -> [String] {
        let all = items.reduce(0) { count, item in if case .work(let work) = item { count + work.steps.count } else { count } }
        var step = 0
        return items.flatMap { item -> [String] in
            switch item {
            case .message(let message): return [section(message)]
            case .words(let words): return ["## Assistant\n\n" + cut(words.text)]
            case .work(let work):
                let shown = work.steps.enumerated().filter { step + $0.offset >= all - steps }.map { section($0.element) }
                step += work.steps.count
                return shown
            case .helpers(let helpers): return helpers.helpers.map(section)
            case .answered(let row):
                let answers = SessionAnsweredQuestion.all(in: row.fields).map { "- \(cut($0.prompt)) → \(cut($0.answer))" }
                return answers.isEmpty ? [] : ["### Question\n\n" + answers.joined(separator: "\n")]
            case .plan, .line, .note, .unknown: return []
            }
        }
    }

    private static func section(_ message: SessionMessage) -> String {
        let words = message.text.isEmpty ? "_(empty message)_" : cut(message.text)
        let files = message.attachments.map(\.name).joined(separator: ", ")
        return "## User\n\n" + words + (files.isEmpty ? "" : "\n\nAttachments: " + files)
    }

    private static func section(_ step: SessionStep) -> String {
        if step.kind == .said, let words = step.row.fields["text"]?.text { return "## Assistant\n\n" + cut(words) }
        if step.kind == .thought { return "### Thinking\n\n" + cut(step.row.fields["text"]?.text ?? "_(empty)_") }
        let state = step.state == .failed ? " — failed" : step.state == .running ? " — in progress" : ""
        var parts = ["### Tool · " + step.title + state]
        if let input = payload(step.row.fields["rawInput"]) { parts.append("Input:\n" + fenced(head(input))) }
        if let output = payload(step.row.fields["rawOutput"]) { parts.append("Output:\n" + fenced(tail(output))) }
        return parts.joined(separator: "\n\n")
    }

    private static func section(_ helper: SessionHelper) -> String {
        "### Tool · Helper: " + helper.name + (helper.line.map { "\n\n" + cut($0) } ?? "")
    }

    private static func payload(_ value: CloudJSONValue?) -> String? {
        guard let value, value != .null else { return nil }
        if case .string(let text) = value { return text.isEmpty ? nil : text }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(value) else { return nil }
        let text = String(decoding: data, as: UTF8.self)
        return text == "{}" || text == "[]" ? nil : text
    }

    private static func cut(_ text: String) -> String {
        text.count <= longestWords ? text : text.prefix(longestWords) + "\n… (\(text.count - longestWords) more characters)"
    }

    private static func head(_ text: String) -> String { text.count <= longestPayload ? text : text.prefix(longestPayload) + "\n…" }

    /// A command tells at its end how it went.
    private static func tail(_ text: String) -> String { text.count <= longestPayload ? text : "…\n" + text.suffix(longestPayload) }

    /// A fence longer than any in the text, so that the text can't end it.
    private static func fenced(_ text: String) -> String {
        let longest = text.matches(of: #/`+/#).map { $0.output.count }.max() ?? 0
        let fence = String(repeating: "`", count: max(3, longest + 1))
        return fence + "\n" + text + "\n" + fence
    }
}

extension SessionModel {
    /// Opens a second chat of the workspace that takes this one along, up to the answer. Nothing is sent until you write.
    func openSideChat(from answer: String) {
        guard let page = chat.page else { return }
        let title = store.metadata.map(sessionTitle) ?? String(localized: "New chat"), choice = store.picked ?? store.lastRun
        Task {
            guard let side = await SessionSideChat.prepare(page, title: title, from: answer),
                  let next = workspaces.startSession(in: workspace, from: store.key.chatID, fresh: true),
                  let target = scope.chats.store(for: next) else { return }
            target.sender.preamble = .sideChat(side)
            target.picked = choice
            open(chat: next)
        }
    }
}
