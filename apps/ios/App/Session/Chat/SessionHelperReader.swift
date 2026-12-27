import Foundation
import ZerosCore

/// Reads a helper's own row: what it is called, what it was asked, how it stands and what it brought back.
nonisolated enum SessionHelperReader {
    static func name(_ row: SessionRow) -> String {
        let input = row.input
        if let told = input.words("description", "name") { return SessionStepWords.short(told, 80) }
        // Codex names a helper by its place among the others: "/root/review_diff".
        if let last = input.words("agentPath")?.split(separator: "/").last { return SessionStepWords.tool(String(last)) }
        if let type = type(row) { return SessionStepWords.tool(type) }
        if let first = input.words("prompt", "task").flatMap({ SessionStepWords.firstLine($0, 60) }) { return first }
        return row.isHelper || row.title.isEmpty ? String(localized: "Helper") : SessionStepWords.short(row.title, 80)
    }

    private static func type(_ row: SessionRow) -> String? {
        let input = row.input
        return row.output.words("subagentType") ?? input.words("subagent_type", "subagentType")
            ?? input["subagentType"]?.objectValue?.words("name", "kind")
    }

    static func task(_ row: SessionRow) -> String? { row.input.words("prompt", "task", "message", "description") }

    /// Its id among the workspace's background tasks.
    static func taskID(_ row: SessionRow) -> String? { row.output.words("agentId") ?? row.input.words("resume") }

    static func wasSentAhead(_ row: SessionRow) -> Bool {
        row.input["run_in_background"] == .bool(true) || row.output["status"]?.text == "async_launched"
    }

    /// What it told the main agent. The words with which the provider only says that it began are no report.
    static func report(_ row: SessionRow) -> String {
        let output = row.output
        if row.hasFailed, let message = output.words("message") { return message }
        if output["status"]?.text == "async_launched" { return "" }
        let said = (row.fields["content"]?.blockText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if said.hasPrefix("Async agent launched successfully.") { return "" }
        if !said.isEmpty { return said }
        if let report = output.words("report") ?? row.outputValue?.words("report", "result", "text") { return report }
        if let text = row.fields["rawOutput"]?.text { return text.trimmingCharacters(in: .whitespacesAndNewlines) }
        return row.hasFailed ? SessionStepOutput.error(row) : ""
    }
}

/// How a helper stands, out of everything that tells about it.
nonisolated struct SessionHelperStanding: Equatable, Sendable {
    var state: SessionState
    var inBackground: Bool
    var endedAt: Int?
    /// What went wrong, in place of what it brought back.
    var trouble: String?

    /// `record`: the row the workspace keeps of it as a background task. `awaitsTasks`: `tasks` hasn't come yet. `isWorking`: the turn it belongs to runs now.
    /// `turnEnded`: that turn is over.
    init(_ row: SessionRow, record: SessionRow?, tasks: [SessionTask], awaitsTasks: Bool = false, isWorking: Bool, turnEnded: Bool) {
        let task = SessionHelperReader.taskID(row)
        let isListed = task.map { id in tasks.contains { $0.id == id } } ?? false
        let sentAhead = SessionHelperReader.wasSentAhead(row)
        inBackground = sentAhead || isListed || record != nil || (row.isOpen && turnEnded && isWorking)
        state = .done
        endedAt = record?.settledAt ?? (sentAhead ? nil : row.settledAt)
        let stopped = String(localized: "Stopped")

        if row.hasFailed {
            state = .failed
        } else if isListed {
            state = .running
        } else if let record, !record.isOpen {
            let end = record.output["status"]?.text?.lowercased()
            if end == "stopped" || end == "killed" {
                state = .failed
                trouble = stopped
            } else if record.hasFailed {
                state = .failed
                trouble = record.output.words("error", "summary")
            }
        } else if record != nil {
            // It is in the background and the list doesn't name it: over, or the list hasn't come yet.
            state = awaitsTasks || (isWorking && tasks.isEmpty) ? .running : .done
        } else if row.isOpen {
            // The rows of a turn that was stopped stay open for good.
            state = isWorking ? .running : .failed
            trouble = isWorking ? nil : stopped
        } else if sentAhead, isWorking, !turnEnded, tasks.isEmpty {
            // It has just begun, and the workspace's list hasn't come yet.
            state = .running
        }
        if state == .running { endedAt = nil }
    }
}
