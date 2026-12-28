import Foundation
import ZerosCore

/// The rows of a chat by who they belong to: the chat itself, or one of its helpers.
nonisolated struct SessionRowIndex {
    /// The chat's own rows, without those that say nothing.
    private(set) var top: [SessionRow] = []
    /// A quiet fallback still explains why a turn used a different model.
    private(set) var fallbackTurns: Set<String> = []
    /// A helper's rows by the id of its call.
    private(set) var children: [String: [SessionRow]] = [:]
    /// The workspace's record of a background task, by the task's id.
    private var records: [String: SessionRow] = [:]
    private var helperTasks: Set<String> = []
    private var commands: Set<String> = []

    init(_ rows: [SessionRow]) {
        var seen: Set<String> = [], calls: Set<String> = []
        var opening: String?
        for row in rows where seen.insert(row.id).inserted {
            if row.parent == nil {
                if row.startsTurn { opening = row.id }
                if let opening, row.fields["modelFallback"]?.objectValue != nil { fallbackTurns.insert(opening) }
            }
            if row.kind == "tool" {
                calls.insert(row.callID)
                if row.toolKind == "background_task" {
                    if let task = row.input.words("taskId") { records[task] = row }
                } else if row.isHelper {
                    if let task = SessionHelperReader.taskID(row) { helperTasks.insert(task) }
                } else if row.toolKind == "execute", let command = row.input.words("command") {
                    commands.insert(command)
                }
            }
            // A message that was hidden can still have started a turn.
            guard !row.isHidden || row.startsTurn else { continue }
            if let parent = row.parent { children[parent, default: []].append(row) } else { top.append(row) }
        }
        // A row never belongs to itself, and what belongs to a call that isn't loaded waits for it.
        children = children.filter { calls.contains($0.key) }
    }

    func isHelper(_ row: SessionRow) -> Bool {
        row.isHelper || (row.kind == "tool" && row.toolKind != "background_task" && children[row.callID] != nil)
    }

    func record(of row: SessionRow) -> SessionRow? { SessionHelperReader.taskID(row).flatMap { records[$0] } }

    /// The record of a background task beside the call that started it. The call tells more, so the record is left out.
    func isDouble(_ row: SessionRow) -> Bool {
        guard row.toolKind == "background_task" else { return false }
        if let task = row.input.words("taskId"), helperTasks.contains(task) { return true }
        return row.input.words("command").map(commands.contains) ?? false
    }
}

/// The part of a chat between two of your messages.
nonisolated struct SessionStretch: Equatable, Sendable {
    let rows: Range<Int>
    /// Your message, which can be a hidden one of the workspace. Nil before the first one, and for a helper.
    let turn: String?
    let startedAt: Int?
    let endedAt: Int?

    static func all(_ rows: [SessionRow]) -> [SessionStretch] {
        let starts = rows.indices.filter { rows[$0].startsTurn }
        guard let first = starts.first else {
            return rows.isEmpty ? [] : [SessionStretch(rows: rows.indices, turn: nil, startedAt: rows[0].createdAt, endedAt: nil)]
        }
        var stretches = first == 0 ? [] : [SessionStretch(rows: 0..<first, turn: nil, startedAt: rows[0].createdAt, endedAt: nil)]
        for (index, start) in starts.enumerated() {
            let range = start..<(index + 1 < starts.count ? starts[index + 1] : rows.count)
            let row = rows[start]
            var ended = row.fields["turnSummary"]?.objectValue?["endedAt"]?.milliseconds
            // The agent went on by itself after the end that was written down.
            if let end = ended, rows[range].contains(where: { ($0.createdAt ?? 0) > end && !$0.isYours }) { ended = nil }
            stretches.append(SessionStretch(rows: range, turn: row.id, startedAt: row.createdAt, endedAt: ended))
        }
        return stretches
    }
}

/// Which of the agent's texts are its answer, and which it said while it worked.
nonisolated struct SessionAnswers {
    /// The places of the rows that are part of an answer.
    private(set) var rows: Set<Int> = []
    /// The last words, with nothing after them.
    private(set) var last: Int?

    /// `isOver`: the agent has come to the end of this stretch. Until then nobody can tell for words without a mark.
    /// `shown`: the places of the charts and pages it shows, which are part of what it says.
    init(_ rows: [SessionRow], in stretch: Range<Int>, isOver: Bool, shown: Set<Int> = []) {
        // Before it wakes up again, the agent had come to an end too.
        var isAtEnd = isOver, isLast = isOver
        for index in stretch.reversed() where !shown.contains(index) {
            let row = rows[index]
            if row.isAgentText, !row.isNotice {
                let phase = row.fields["phase"]?.text, isMarked = phase == "final_answer" || phase == "partial_answer"
                if row.words.isEmpty { continue }
                if isMarked || (isAtEnd && phase != "commentary") {
                    self.rows.insert(index)
                    if isLast { last = index }
                } else {
                    isAtEnd = false
                }
                isLast = false
            } else if row.kind == "error_notice", row.fields["severity"]?.text == "error", row.fields["recoverable"] != .bool(true) {
                // A terminal notice can follow the final answer. It has no row of its own in the chat.
                continue
            } else if row.fields["wakeupNotice"]?.objectValue != nil {
                isAtEnd = true
                isLast = false
            } else if !row.isAside {
                isAtEnd = false
                isLast = false
            }
        }
    }
}

nonisolated extension SessionRow {
    /// Agent text that the workspace wrote, not the agent.
    var isNotice: Bool {
        guard kind == "text" else { return false }
        if role == "system" || ["wakeupNotice", "localNote", "modelFallback"].contains(where: { fields[$0]?.objectValue != nil }) { return true }
        return isFeedback
    }

    /// What a hook or a check told the agent. It is a step like any other.
    var isFeedback: Bool {
        id.hasPrefix("claude-feedback-") || id.hasPrefix("unsupported-verification:") || id.contains("-unsupported-verification:")
    }

    /// It can come after an answer and doesn't make it less of one.
    var isAside: Bool {
        if isHidden || isNotice || kind == "mode_switch" { return true }
        if kind == "error_notice" {
            let code = fields["code"]?.text ?? ""
            return code.hasPrefix("claude-background-") || code.hasPrefix("claude-rate-limit:")
        }
        return kind == "tool" && ["background_task", "compaction", "budget_stop", "harness_switch", "model_switch"].contains(toolKind)
    }
}
