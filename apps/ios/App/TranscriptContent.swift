import Foundation
import ZerosCore

nonisolated struct TranscriptTool: Equatable, Sendable {
    let mergeKey: String?
    let row: SessionRow
}

/// A plan the agent wrote in Plan mode, waiting for approval while `pending`. A plan the workspace set aside (its
/// turn ended before an answer) carries the review id the answer names.
nonisolated struct TranscriptPlan: Equatable, Sendable {
    let text: String
    let reviewID: String?
    let pending: Bool
}

/// One stored row, for what the app asks of a chat beside showing it. `SessionPage` is what stands on the screen.
nonisolated struct TranscriptEntry: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case user(String), answer, tool(TranscriptTool), thinking, question, plan(TranscriptPlan), other
        case unsupported, hidden
    }
    let id: String
    let parent: String?
    let content: Content
    /// When the row was stored, in milliseconds; nil when unknown.
    var createdAt: Int?

    init(id: String, kind: String, payload: String, createdAt: Int? = nil) {
        self.id = id
        self.createdAt = createdAt
        let row = SessionRow(id: id, kind: kind, payload: payload, createdAt: createdAt), f = row.fields
        guard !f.isEmpty else {
            parent = nil
            content = .unsupported
            return
        }
        parent = f["parentToolId"]?.string
        if f["display"] == .string("quiet") || (kind == "text" && f["retracted"] == .bool(true)) {
            content = .hidden
            return
        }
        switch kind {
        case "thinking": content = .thinking
        case "text":
            guard let text = f["text"]?.string else { content = f["role"] == .string("thought") ? .thinking : .unsupported; return }
            switch f["role"] {
            case .string("user"): content = .user(text)
            case .string("agent"), .string("assistant"): content = .answer
            case .string("thought"): content = .thinking
            case .string("system"): content = .other
            default: content = .unsupported
            }
        case "tool":
            guard let title = f["title"]?.string, f["toolCallId"]?.string != nil else { content = .unsupported; return }
            // Claude's ExitPlanMode with a plan body is a plan to review, drawn as its own card.
            if title.caseInsensitiveCompare("ExitPlanMode") == .orderedSame,
               let body = f["rawInput"]?.objectValue?["plan"]?.string,
               !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                content = .plan(.init(text: body, reviewID: f["rawOutput"]?.objectValue?["zerosPlanReview"]?.string,
                                      pending: f["status"] == .string("pending")))
                return
            }
            content = .tool(.init(mergeKey: f["mergeKey"]?.string, row: row))
        case "question":
            guard case let .array(questions) = f["questions"] else { content = .unsupported; return }
            content = questions.contains { $0.objectValue?["prompt"]?.string != nil } ? .question : .unsupported
        case "error_notice", "mode_switch": content = .other
        case "subagent":
            content = parent != nil && (f["marker"] == .string("start") || f["marker"] == .string("end")) ? .hidden : .unsupported
        default: content = .unsupported
        }
    }

    var tool: TranscriptTool? { if case .tool(let tool) = content { tool } else { nil } }

    /// A message you wrote, which starts a turn.
    var isUser: Bool { if case .user = content { true } else { false } }
}

private extension CloudJSONValue {
    nonisolated var string: String? { if case .string(let text) = self { text } else { nil } }
}

nonisolated struct TranscriptGroup: Identifiable {
    let id: String
    var entries: [TranscriptEntry]
}

nonisolated struct TranscriptPage: Sendable {
    let read: ChatCacheRead
    private(set) var lastCompaction: (index: Int, call: String)?
    private(set) var compacting: Int?
    var groups: [TranscriptGroup] = []
    var children: [String: [TranscriptEntry]] = [:]

    /// Read away from the screen: a long chat has hundreds of rows.
    @concurrent static func reading(_ read: ChatCacheRead) async -> TranscriptPage { TranscriptPage(read: read) }

    init(read: ChatCacheRead) {
        self.read = read
        guard let snapshot = read.snapshot else { return }
        let ids = Set(snapshot.rows.values.map(\.msgId))
        var openings = Set<String>()
        var entries: [(Int?, TranscriptEntry)] = []
        for index in snapshot.rows.keys.sorted() {
            guard let row = snapshot.rows[index] else { continue }
            if let opening = snapshot.turnOpenings[index], !ids.contains(opening.msgId), openings.insert(opening.msgId).inserted {
                entries.append((nil, .init(id: opening.msgId, kind: opening.kind, payload: opening.payload, createdAt: opening.createdAt)))
            }
            entries.append((index, .init(id: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt)))
        }
        struct MergeSlot: Hashable { let parent: String?; let key: String }
        var latest: [MergeSlot: String] = [:]
        for (_, entry) in entries {
            if let key = entry.tool?.mergeKey { latest[.init(parent: entry.parent, key: key)] = entry.id }
        }
        var previousTool: Int?
        // Every row outside a subagent, in order, before repeated edits fold into the last one: a turn's changes count
        // each edit it made.
        var unfolded: [TranscriptEntry] = []
        for (index, entry) in entries {
            guard entry.content != .hidden else { continue }
            if entry.parent == nil { unfolded.append(entry) }
            if entry.parent == nil, let row = entry.tool?.row, SessionLineReader.isCompaction(row) {
                if row.status == "completed", let index { lastCompaction = (index, row.callID) }
                if row.isOpen { compacting = index }
            }
            if let key = entry.tool?.mergeKey, let winner = latest[.init(parent: entry.parent, key: key)], winner != entry.id { continue }
            if let parent = entry.parent {
                children[parent, default: []].append(entry)
            } else {
                if entry.tool != nil, let index, previousTool == index - 1 {
                    groups[groups.count - 1].entries.append(entry)
                } else {
                    groups.append(.init(id: entry.id, entries: [entry]))
                }
                previousTool = entry.tool != nil ? index : nil
            }
        }
        changes = Self.changes(unfolded)
        parkedPlan = Self.parkedPlan(groups.flatMap(\.entries))
        asksQuestion = Self.asksQuestion(groups.flatMap(\.entries))
    }

    /// The chat's newest row is a question from the agent: open the live connection to answer it.
    private(set) var asksQuestion = false

    nonisolated static func asksQuestion(_ entries: [TranscriptEntry]) -> Bool {
        for entry in entries.reversed() {
            switch entry.content {
            case .question: return true
            case .hidden, .unsupported, .thinking: continue
            default: return false
            }
        }
        return false
    }

    /// The plan the phone can answer: the newest set-aside plan with no message from you after it, as the Mac reads it.
    private(set) var parkedPlan: TranscriptPlan?

    nonisolated static func parkedPlan(_ entries: [TranscriptEntry]) -> TranscriptPlan? {
        for entry in entries.reversed() {
            switch entry.content {
            case .user: return nil
            case .plan(let plan) where plan.pending && plan.reviewID.map(isReviewID) == true: return plan
            default: continue
            }
        }
        return nil
    }

    private nonisolated static func isReviewID(_ id: String) -> Bool { id.utf8.count == 36 && UUID(uuidString: id) != nil }

    /// The files the newest turn changed, in the order it first touched them, once it has an answer. It may still be
    /// running. Empty again as soon as you wrote something after it.
    private(set) var changes: [TurnChange] = []

    nonisolated static func changes(_ entries: [TranscriptEntry]) -> [TurnChange] {
        let turn = entries[((entries.lastIndex(where: \.isUser).map { $0 + 1 }) ?? 0)...]
        return turn.contains { $0.content == .answer } ? TurnChange.all(turn.compactMap(\.tool?.row)) : []
    }
}

/// One file a turn changed, with its lines added and removed over every edit.
nonisolated struct TurnChange: Equatable, Sendable {
    /// The full path, which tells two files with one name apart.
    var path: String
    var kind: ChangedFile.Kind
    var added: Int
    var removed: Int

    /// The file's name, as the row shows it.
    var file: String { SessionStepWords.name(path) }

    /// Over the steps of one turn. What a failed step wanted to change isn't in a file.
    static func all(_ steps: [SessionRow]) -> [TurnChange] {
        var changes: [TurnChange] = []
        for step in steps where !step.hasFailed && ["edit", "delete", "move"].contains(step.toolKind) {
            let files = SessionDiff(step)?.files ?? []
            // A deleted or moved file has no lines to show, but it is a change.
            guard !files.isEmpty else {
                for path in SessionStepFiles.paths(step) { change(&changes, path, step.toolKind == "delete" ? .deleted : .modified) }
                continue
            }
            for file in files {
                guard let path = file.path else { continue }
                if let old = file.movedFrom, let index = changes.firstIndex(where: { $0.path == old }) { changes[index].path = path }
                let kind: ChangedFile.Kind = switch file.change {
                case .created: .added
                case .deleted: .deleted
                case .moved: .renamed
                case .edited where step.toolKind == "delete": .deleted
                // Claude says of a file it wrote whether it is new.
                case .edited: step.output["type"]?.text == "create" ? .added : .modified
                }
                change(&changes, path, kind, added: file.added, removed: file.removed)
            }
        }
        return changes
    }

    private static func change(_ changes: inout [TurnChange], _ path: String, _ kind: ChangedFile.Kind, added: Int = 0, removed: Int = 0) {
        guard let index = changes.firstIndex(where: { $0.path == path }) else {
            return changes.append(TurnChange(path: path, kind: kind, added: added, removed: removed))
        }
        // A file that came and went in one turn left nothing.
        if changes[index].kind == .added, kind == .deleted { changes.remove(at: index); return }
        changes[index].added += added
        changes[index].removed += removed
        // A new file stays new while the agent works on it, and an edit doesn't undo a new name.
        if kind != .modified, changes[index].kind != .added { changes[index].kind = kind }
        if kind == .modified, changes[index].kind == .deleted { changes[index].kind = .modified }
    }
}

/// Markdown as the reader sees it: emphasis, links and code marks dropped, line breaks kept.
nonisolated func plainText(markdown: String) -> String {
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace,
                                                          failurePolicy: .returnPartiallyParsedIfPossible)
    guard let parsed = try? AttributedString(markdown: markdown, options: options) else { return markdown }
    return String(parsed.characters)
}
