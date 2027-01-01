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

    let title: String
    /// The answer it starts from.
    let quote: String
    private let sections: [String]
    /// It begins with the chat's first message.
    let isComplete: Bool

    /// Nil when the chat doesn't hold the answer any more.
    init?(_ page: SessionPage, title: String, from answer: String) {
        guard let end = page.items.firstIndex(where: { $0.id == answer }), case .words(let words) = page.items[end] else { return nil }
        self.init(page, title: title, items: page.items[...end], quote: Self.quote(words.text))
    }

    init(_ page: SessionPage, title: String) {
        self.init(page, title: title, items: page.items[...], quote: "")
    }

    private init(_ page: SessionPage, title: String, items: ArraySlice<SessionItem>, quote: String) {
        self.title = title
        self.quote = quote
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

    private var heading: String { "# \(title)\n\nhandoff transcript\n\n---" }
    var transcript: String { ([heading] + sections).joined(separator: "\n\n") }
    var prefix: String { Preamble.sideChat(self).text }

    private var header: String {
        if quote.isEmpty {
            return Self.opening + " kind=\"side_chat\">\nPrior conversation for context only.\n\n" + heading
        }
        let quoted = quote.components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n")
        return """
            \(Self.opening) from="\(title.replacing("\"", with: "'"))" kind="side_chat">
            This is a side chat branched from another conversation at the message quoted below. The transcript is that conversation up to and including the message, for context only; it is not a new request. Answer the user message that follows it.

            Branched from:
            \(quoted)

            \(heading)
            """
    }

    /// Keep the original boundaries. The words inside a message can look just like a new heading.
    nonisolated struct Preamble: Codable, Equatable, Sendable {
        let text: String
        let breaks: [Int]?

        static func sideChat(_ side: SessionSideChat) -> Self {
            var text = side.header
            var ends = [text.utf8.count]
            for section in side.sections {
                text += "\n\n" + section
                ends.append(text.utf8.count)
            }
            return Self(text: text + (side.isComplete ? "" : omitted) + end, breaks: ends)
        }

        static func saved(_ text: String, breaks: [Int]? = nil) -> Self {
            Self(text: text, breaks: breaks)
        }

        private static let omitted = "\n\nEarlier messages were omitted because the conversation exceeded the transcript read limit."
        private static let end = "\n" + SessionSideChat.closing

        /// Try the full history first. Only a new request can drop entries, never a delivery retry.
        func fitting(_ encode: (String?) throws -> CloudPendingSend) throws -> (CloudPendingSend, [Int]?) {
            do { return (try encode(text), breaks) } catch CloudPromptValidationError.tooLarge {}
            guard let breaks, let start = breaks.first, let last = breaks.last,
                  start >= 0, last <= text.utf8.count, zip(breaks, breaks.dropFirst()).allSatisfy(<) else {
                // Older queues have no boundaries. Never guess where a message ends.
                return (try encode(nil), nil)
            }
            let bytes = text.utf8
            let header = String(decoding: bytes.prefix(start), as: UTF8.self)
            var low = 1, high = breaks.count - 1
            var best: CloudPendingSend?
            while low <= high {
                let drop = (low + high) / 2
                let kept = bytes.dropFirst(breaks[drop]).prefix(last - breaks[drop])
                let prefix = header + String(decoding: kept, as: UTF8.self) + Self.omitted + Self.end
                do {
                    best = try encode(prefix)
                    high = drop - 1
                } catch CloudPromptValidationError.tooLarge {
                    low = drop + 1
                }
            }
            guard let best else { return (try encode(nil), nil) }
            let removed = breaks[low] - start
            return (best, breaks.dropFirst(low).map { $0 - removed })
        }
    }

    /// Worked out away from the screen, because a chat can be long.
    @concurrent static func prepare(_ page: SessionPage, title: String, from answer: String) async -> Preamble? {
        SessionSideChat(page, title: title, from: answer).map(Preamble.sideChat)
    }

    static let opening = "<context_handoff"
    private static let closing = "</context_handoff>\n\nUser message:\n"

    /// What a message that waits carries along, so that changing its words keeps it.
    static func prefix(of text: String, breaks: [Int]? = nil) -> String? {
        guard text.hasPrefix(opening) else { return nil }
        if let offset = breaks?.last, offset >= 0,
           let start = text.utf8.index(text.startIndex, offsetBy: offset, limitedBy: text.endIndex),
           let end = text.range(of: closing, range: start..<text.endIndex) {
            return String(text[..<end.upperBound])
        }
        guard let end = text.range(of: closing, options: .backwards) else { return nil }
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
            case .answered(_, let items):
                let answers = items.map { "- \(cut($0.prompt)) → \(cut($0.answer))" }
                return answers.isEmpty ? [] : ["### Question\n\n" + answers.joined(separator: "\n")]
            case .plan(let row) where row.isAgentText: return ["## Assistant\n\n" + cut(row.words)]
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
    func openSideChat(from answer: String? = nil) {
        guard canStartChat, !showsNewChat, let page = chat.page else { return }
        let generation = newDraft.generation
        let title = listedChat.name
        var history: NewChatContext.History?
        if let read = self.page?.read, read.key == key, read.nextRangeRequest != nil,
           let saved = read.snapshot, let source = SessionPageSource(self, chat) {
            let shown = source.snapshot
            let cutoff = answer.flatMap { id in shown.rows.first { $0.value.msgId == id }?.key }
                ?? (shown.messageCount - 1)
            history = .init(source: key, generation: read.generation, revision: saved.revision,
                            count: saved.messageCount, cutoff: cutoff,
                            overrides: shown.rows.filter { $0.key <= cutoff && saved.rows[$0.key] != $0.value },
                            showsNotes: source.inputs.showsNotes)
        }
        Task {
            let side = await SessionSideChat.context(page, title: title, answer: answer)
            guard let side, store.isVisible, canStartChat, !showsNewChat, generation == newDraft.generation,
                  let current = chat.page else { return }
            if let answer {
                guard let selected = page.items.first(where: { $0.id == answer }), current.items.contains(selected) else { return }
            } else if current.items != page.items { return }
            if let history {
                guard let read = self.page?.read, history.matches(read) else { return }
            }
            composeChat(context: NewChatContext(title: title, preamble: side, answer: answer,
                                                 history: side.text.utf8.count < SessionSideChat.longest ? history : nil))
        }
    }

    /// Fill in an earlier range without changing the scroll position or the page in the original chat.
    /// Capture the same revision and live tail as the tap. A later answer never belongs to this transfer.
    func earlierContext(_ initial: NewChatContext) async {
        guard let history = initial.history, history.source.workspace == workspace else { return }
        let draft = newDraft, editor = draft.editor
        func active() -> Bool {
            !Task.isCancelled && showsNewChat && canStartChat && scope.authorizes(.chat(history.source))
                && draft.valid && !draft.sending && draft.editor == editor && draft.context == initial
        }
        guard active(), var read = try? await scope.cache.read(history.source), history.matches(read) else { return }
        let reader = TranscriptReader(transport: store.transport, cache: scope.cache)
        let maker = SessionPageMaker()
        while active(), let current = read.snapshot {
            // A cancelled read may already have committed earlier rows to the cache.
            let rows = current.rows.filter { $0.key <= history.cutoff }.merging(history.overrides) { _, live in live }
            let snapshot = TranscriptSnapshot(revision: history.revision, messageCount: history.cutoff + 1, rows: rows,
                                              historyState: current.historyState, turnOpenings: current.turnOpenings)
            let earlier = await maker.make(snapshot, SessionPageInputs(showsNotes: history.showsNotes))
            guard let side = await SessionSideChat.context(earlier, title: initial.title, answer: initial.answer),
                  active() else { return }
            if read.nextRangeRequest == nil || side.text.utf8.count >= SessionSideChat.longest {
                draft.context = NewChatContext(title: initial.title, preamble: side, answer: initial.answer)
                return
            }
            guard scope.chats.online, let next = try? await reader.read(read, count: history.count, older: true),
                  history.matches(next), let loaded = next.snapshot, loaded.rows.count > current.rows.count else { return }
            read = next
        }
    }
}

extension SessionSideChat {
    @concurrent static func context(_ page: SessionPage, title: String, answer: String?) async -> Preamble? {
        if let answer { return await prepare(page, title: title, from: answer) }
        return .sideChat(SessionSideChat(page, title: title))
    }
}
