import Foundation

/// "Another chat" as something you bring: one text file with every message you wrote and the answer each turn ended
/// with, without the work in between. It is the Mac's concise transcript (transcript-format.ts), word for word, but
/// for the rules that only rows need which older desktop versions saved.
public struct ChatTranscriptDocument: Sendable, Equatable {
    /// Markdown, in the way the Mac writes it.
    public let text: String
    /// "fix-the-login.concise.txt". The agent reads the name too, so it says what kind of transcript this is.
    public let fileName: String
    /// What the row and the attachment call the chat.
    public let title: String
    /// Older messages didn't fit, and the text says so at its top.
    public let leavesOutOlder: Bool

    /// What to say when there is no document.
    public static let nothingToBring = "No answers in that chat yet."

    /// Nil when the chat has nothing to bring. `rows` run from old to new. `isComplete` is false when reading stopped
    /// before the first message. `folder` is where the chat's agent works.
    public init?(title: String?, firstPrompt: String?, folder: String?, rows: [CloudIndexedMessage],
                 isComplete: Bool = true) {
        let head = Self.head(title: title, folder: folder)
        let sections = Turn.all(in: rows).map(\.section).filter { !$0.isEmpty }
        guard !sections.isEmpty else { return nil }

        // Filled from the newest: what you just talked about is worth more than how it began.
        var kept: [String] = []
        var length = head.utf16.count
        for section in sections.reversed() {
            length += section.utf16.count + 2
            guard length <= Self.lengthLimit else { break }
            kept.append(section)
        }
        let isCut = kept.count < sections.count
        if kept.isEmpty, let newest = sections.last {
            kept = [newest.cut(to: Self.lengthLimit - head.utf16.count - 128) + "\n…"]
        }
        leavesOutOlder = isCut || !isComplete
        text = ([head] + (leavesOutOlder ? [Self.olderLeftOut] : []) + kept.reversed()).joined(separator: "\n\n") + "\n"
        self.title = Self.label(title: title, firstPrompt: firstPrompt)
        fileName = Self.fileName(for: self.title)
    }

    static let lengthLimit = 2_000_000
    static let olderLeftOut = "_… earlier messages omitted (transcript too large to copy in full)._"

    private static func head(title: String?, folder: String?) -> String {
        let title = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let folder = (folder ?? "").isEmpty ? "" : (folder ?? "") + " · "
        return "# \(title.isEmpty ? "Untitled chat" : title)\n\n\(folder)concise transcript\n\n---"
    }

    /// The chat's title, or how its first message begins while it has none.
    public static func label(title: String?, firstPrompt: String?) -> String {
        let title = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        // The Mac saves "Untitled" until a title was written.
        guard title.isEmpty || title == "Untitled" else { return title }
        let prompt = (firstPrompt ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard prompt.utf16.count > 40 else { return prompt.isEmpty ? "Untitled chat" : prompt }
        return prompt.cut(to: 40).trimmedEnd + "…"
    }

    static func fileName(for label: String) -> String {
        let words = label.lowercased().unicodeScalars.split { !("a"..."z").contains($0) && !("0"..."9").contains($0) }
        let name = words.map(String.init).joined(separator: "-").prefix(48)
        let trimmed = name.hasSuffix("-") ? name.dropLast() : name
        return (trimmed.isEmpty ? "chat" : trimmed) + ".concise.txt"
    }
}

/// Which pages of a chat to read for its transcript, from the newest back, until the first message or until there is
/// more than any document holds:
///
///     var pages = ChatTranscriptPages(chatID: id, messageCount: count)
///     while let request = pages.next { try pages.take(await transport.range(key, request: request).result) }
public struct ChatTranscriptPages: Sendable {
    public let chatID: String
    /// From old to new.
    public private(set) var rows: [CloudIndexedMessage] = []
    /// False when reading stopped before the first message.
    public var isComplete: Bool { held?.lowerBound == 0 }

    private var count: Int?
    private var held: Range<Int>?
    private var length = 0
    private var pagesTaken = 0

    /// `messageCount` is the chat's `historyCache.messageCount`, when its summary has one.
    public init(chatID: String, messageCount: Int?) {
        self.chatID = chatID
        count = messageCount
    }

    /// Nil when there is nothing more to read.
    public var next: CloudHistoryRequest? {
        // An empty range answers with the count.
        guard let count else { return .range(chatId: chatID, fromIndex: 0, toIndex: 0) }
        guard let held else {
            // The summary can be a few messages old. The server cuts what lies past the end.
            let from = max(0, count - Self.pageLength + 100)
            return .range(chatId: chatID, fromIndex: from, toIndex: from + Self.pageLength)
        }
        guard length < Self.lengthLimit, pagesTaken < 200 else { return nil }
        if held.upperBound < count {
            return .range(chatId: chatID, fromIndex: held.upperBound,
                          toIndex: min(count, held.upperBound + Self.pageLength))
        }
        guard held.lowerBound > 0 else { return nil }
        return .range(chatId: chatID, fromIndex: max(0, held.lowerBound - Self.pageLength), toIndex: held.lowerBound)
    }

    /// Takes the answer to `next`. Messages can be deleted while the pages are read; then nothing fits together any
    /// more, and this throws. Reading from the start again is all there is to do.
    public mutating func take(_ page: TranscriptRange) throws {
        pagesTaken += 1
        let wasCounted = count != nil
        count = page.messageCount
        guard wasCounted else { return }

        let range = page.fromIndex..<max(page.fromIndex, page.toIndex)
        guard page.rows.count == range.count else { throw UnreadableList() }
        if let held {
            guard page.messageCount >= held.upperBound, !range.isEmpty else { throw UnreadableList() }
            if range.upperBound == held.lowerBound {
                rows = page.rows + rows
                self.held = range.lowerBound..<held.upperBound
            } else if range.lowerBound == held.upperBound {
                rows += page.rows
                self.held = held.lowerBound..<range.upperBound
            } else {
                throw UnreadableList()
            }
        } else if range.isEmpty, page.messageCount > 0 {
            // The chat has become much shorter than its summary says. The count is known now, so ask again.
            return
        } else {
            rows = page.rows
            held = range
        }
        length += page.rows.reduce(0) { $0 + $1.payload.utf16.count }
    }

    private static let pageLength = CloudHistoryRequest.rangeLimit
    /// Twice what a document holds: most of what a chat saves is the work in between.
    private static let lengthLimit = 4_000_000
}

/// Your message and what came after it, up to the next one.
private struct Turn {
    /// Nil when something else began the turn, or when your message can't be read.
    var prompt: SavedMessage?
    /// The message that began the agent's work. A message sent while it works ("steer") names that one.
    var id: String?
    var events: [SavedMessage] = []

    /// Your message and the answer, or nothing.
    var section: String {
        ([prompt.map(\.written)].compactMap { $0 } + answers.map(\.written)).joined(separator: "\n\n")
    }

    static func all(in rows: [CloudIndexedMessage]) -> [Turn] {
        var turns: [Turn] = []
        // An agent can go on with its work after your next message. Those rows name their turn.
        var late: [(id: String, events: [SavedMessage])] = []

        for message in shown(rows) {
            let began = message.role == "user" ? message.steeredTurnId ?? message.id : nil
            if let began, !(message.localNote && message.steeredTurnId != nil && turns.last?.id == began) {
                // Zeros's own note is no message of yours.
                turns.append(message.localNote ? Turn(id: began, events: [message])
                    : Turn(prompt: message.text == nil ? nil : message, id: began))
            } else if began == nil, let turn = message.turnId, turn != turns.last?.id {
                if let index = late.firstIndex(where: { $0.id == turn }) { late[index].events.append(message) }
                else { late.append((turn, [message])) }
            } else {
                if turns.isEmpty { turns.append(Turn()) }
                turns[turns.count - 1].events.append(message)
            }
        }
        var earlier: [Turn] = []
        for (id, events) in late {
            if let index = turns.lastIndex(where: { $0.id == id }) { turns[index].events += events }
            else { earlier.append(Turn(id: id, events: events)) }
        }
        return earlier + turns
    }

    /// Without what a chat never shows, and without a helper's own work: its row in the chat stands for that.
    private static func shown(_ rows: [CloudIndexedMessage]) -> [SavedMessage] {
        let messages = rows.map(SavedMessage.init).filter { !$0.isHidden }
        let calls = Set(messages.compactMap(\.toolCallId))
        return messages.filter { message in message.parentToolId.map { !calls.contains($0) } ?? true }
    }

    /// What the agent called its answer, wherever it stands, and the text the turn ended with.
    private var answers: [SavedMessage] {
        var isAnswer = events.map(\.isMarkedAsAnswer)
        for index in events.indices.reversed() where !events[index].standsAside {
            guard events[index].belongsToEnding else { break }
            isAnswer[index] = true
        }
        return zip(events, isAnswer).filter { $1 && $0.kind == "text" && !($0.text ?? "").trimmedEnd.isEmpty }.map(\.0)
    }
}

/// The few fields of a saved row that a transcript needs. A tool's output can be megabytes, so nothing else is read,
/// and a field that isn't as expected counts as missing.
private struct SavedMessage: Decodable {
    var id = ""
    var kind = ""
    var role, text, phase, display, turnId, parentToolId, toolCallId, toolKind, code: String?
    var steeredTurnId, retryText, autoAction, wakeup, trigger: String?
    var isGone = false, localNote = false, redacted = false
    var attachments: [Attachment] = []
    var localFrom: Chat?
    var modelFallback: ModelFallback?

    struct Attachment: Decodable { let name, mimeType: String }
    struct Chat: Decodable { let title, link: String }
    struct ModelFallback: Decodable { let provider: String, reason, scope: String? }
    private struct Present: Decodable { init(from decoder: Decoder) {} }
    private struct Wakeup: Decodable { let source: String? }
    private struct Input: Decodable { let trigger: String? }

    private enum Keys: CodingKey {
        case role, text, phase, display, turnId, parentToolId, toolCallId, toolKind, code
        case steeredTurnId, retryText, autoAction, wakeupNotice, rawInput
        case retracted, queued, resumeBoundary, localNote, redacted, attachments, localFrom, modelFallback
    }

    /// A row that can't be read keeps its place, as one of no known kind.
    init(_ row: CloudIndexedMessage) {
        let read = try? JSONDecoder().decode(Self.self, from: Data(row.payload.utf8))
        self = read ?? Self()
        id = row.msgId
        kind = read == nil || row.kind == "text" && text == nil ? "" : row.kind
    }

    private init() {}

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        func read<T: Decodable>(_ key: Keys) -> T? { try? fields.decodeIfPresent(T.self, forKey: key) }
        func words(_ key: Keys) -> String? { (read(key) as String?).flatMap { $0.isEmpty ? nil : $0 } }
        text = read(.text)
        (role, phase, display, turnId) = (words(.role), words(.phase), words(.display), words(.turnId))
        (parentToolId, toolCallId, toolKind) = (words(.parentToolId), words(.toolCallId), words(.toolKind))
        (code, steeredTurnId, retryText) = (words(.code), words(.steeredTurnId), words(.retryText))
        autoAction = words(.autoAction)
        wakeup = (read(.wakeupNotice) as Wakeup?).map { $0.source ?? "" }
        trigger = (read(.rawInput) as Input?)?.trigger
        isGone = [.retracted, .queued, .resumeBoundary].contains { read($0) == true }
        localNote = (read(.localNote) as Present?) != nil
        redacted = read(.redacted) ?? false
        attachments = read(.attachments) ?? []
        localFrom = read(.localFrom)
        modelFallback = read(.modelFallback)
    }

    /// Withdrawn, never sent, or a note for the log only.
    var isHidden: Bool {
        if kind == "mode_switch" { return true }
        if kind == "text", isGone { return true }
        if kind == "text", role == "agent" || role == "thought", text == "", !redacted { return true }
        switch modelFallback?.provider {
        case "claude":
            return modelFallback?.reason != "refusal" && (display == "quiet" || modelFallback?.scope != "session")
        case "codex":
            return display == "quiet" || modelFallback?.reason == "unknown" && modelFallback?.scope == "local"
        default: return display == "quiet"
        }
    }

    var isMarkedAsAnswer: Bool {
        kind == "text" && role == "agent" && wakeup == nil && (phase == "final_answer" || phase == "partial_answer")
    }

    /// Can come after an answer without being more work: a background task that ends, a note, how much use is left, and
    /// a kind of row this app doesn't know.
    var standsAside: Bool {
        switch kind {
        case "text": localNote || wakeup == "provider_activity"
        case "tool": toolKind == "background_task"
        case "error_notice":
            parentToolId == nil && ["claude-background-", "claude-rate-limit:"].contains { code?.hasPrefix($0) == true }
        case "thinking", "question", "subagent": false
        default: true
        }
    }

    /// Text that isn't narration, and the few rows that stand between or after it at a turn's end.
    var belongsToEnding: Bool {
        switch kind {
        case "text": wakeup == nil && (role == "system" || role == "agent" && phase != "commentary")
        case "tool":
            toolKind == "budget_stop" || toolKind == "harness_switch" || toolKind == "compaction" && trigger == "manual"
        default: false
        }
    }

    /// Its section of the document.
    var written: String {
        guard role == "user" else {
            return "## \(role == "system" ? "System" : "Assistant")\n\n" + Self.limited(text ?? "")
        }
        // Zeros tells an agent when work it handed on is over. The bubble shows less than the agent got.
        let isHandover = autoAction == "handover-result"
        let head = if isHandover { "Zeros note" }
            else if let localFrom { "Agent message · from \"\(localFrom.title)\" (\(localFrom.link))" }
            else if let autoAction { "User · sent by Zeros (\(autoAction))" }
            else { "User" }
        let body = Self.limited((isHandover ? retryText : nil) ?? text ?? "")
        let names = attachments.map { "\($0.name) (\($0.mimeType))" }.joined(separator: ", ")
        return "## \(head)\n\n\(body.isEmpty ? "_(empty message)_" : body)"
            + (names.isEmpty ? "" : "\n\nAttachments: " + Self.limited(names))
    }

    /// One message may take this much of the document.
    private static func limited(_ text: String) -> String {
        let text = text.trimmedEnd
        guard text.utf16.count > 20_000 else { return text }
        let start = text.cut(to: 20_000)
        return start + "\n… (\(text.utf16.count - start.utf16.count) more characters)"
    }
}

private extension String {
    /// At most `length` UTF-16 units, never half an emoji.
    func cut(to length: Int) -> String {
        String(utf16.prefix(length)) ?? String(utf16.prefix(length - 1)) ?? ""
    }

    var trimmedEnd: String { String(self[..<(lastIndex { !$0.isWhitespace }.map(index(after:)) ?? startIndex)]) }
}
