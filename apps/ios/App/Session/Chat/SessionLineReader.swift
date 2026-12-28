import Foundation
import ZerosCore

/// The thin lines of a chat: what changed about the agent, and when room was made.
nonisolated enum SessionLineReader {
    /// An unanswered failed or cancelled attempt leaves the last answer in place. Unknown history breaks the comparison.
    struct Switches {
        private var previous: (agent: String, model: String?, answer: Int)?

        mutating func line(for stretch: SessionStretch, answer: Int?, turn: SessionTurn?, in rows: SessionRowIndex) -> SessionLine? {
            let opening = rows.top[stretch.rows.lowerBound]
            let status = opening.fields["turnSummary"]?.objectValue?["status"]?.text
            if stretch.turn != nil, answer == nil, status == "failed" || status == "cancelled" { return nil }
            let before = previous
            previous = nil
            guard let id = stretch.turn, let answer, let turn, let agent = turn.agent, !agent.isEmpty,
                  !rows.fallbackTurns.contains(id) else { return nil }
            guard !opening.isHidden, status == "completed" || (status == nil && turn.endedAt != nil) else { return nil }
            let model = turn.model.flatMap { $0.isEmpty ? nil : AgentNames.model(id: $0) }
            previous = (agent, model, answer)
            guard let before else { return nil }
            let name: String
            if agent != before.agent {
                let product = AgentNames.product(agentID: agent, name: agent)
                name = model.map { "\(product), \($0)" } ?? product
            } else {
                guard let model, let old = before.model, model != old else { return nil }
                name = model
            }
            // A Mac switch can sit on either side of the next user message.
            for row in rows.top[(before.answer + 1)..<answer] where row.kind == "tool" {
                guard row.toolKind == "model_switch" || row.toolKind == "harness_switch", row.input["toModeId"]?.text == nil else { continue }
                if let to = row.input.words("toAgentId"), to != agent { continue }
                if let to = row.input.words("toModel"), let model, AgentNames.model(id: to) != model { continue }
                return nil
            }
            return SessionLine(id: "switch-" + id, text: SessionLineReader.now(name))
        }
    }

    /// Nil for a row that is no such line. `working`: the turn it stands in runs now.
    static func text(_ row: SessionRow) -> String? {
        if row.kind == "mode_switch" { return row.fields["to"]?.text.map { switched(to: $0) } }
        if let fallback = row.fields["modelFallback"]?.objectValue {
            return fallback["toModel"]?.text.map { now(AgentNames.model(id: $0)) }
        }
        guard row.kind == "tool" else { return nil }
        switch row.toolKind {
        case "harness_switch": return changed(row)
        case "model_switch": return now(label(row))
        default: return row.title == "EnterPlanMode" && !row.hasFailed ? switched(to: "plan") : nil
        }
    }

    static func isCompaction(_ row: SessionRow) -> Bool { row.kind == "tool" && row.toolKind == "compaction" }

    /// Making room, while it happens and after. When it failed a card says so, above the field.
    static func compaction(_ row: SessionRow, working: Bool) -> SessionLine? {
        if row.isOpen {
            return working ? SessionLine(id: row.id, text: String(localized: "Compacting the chat…"), working: true) : nil
        }
        return row.hasFailed ? nil : SessionLine(id: row.id, text: String(localized: "Context compacted"))
    }

    private static func changed(_ row: SessionRow) -> String {
        if let mode = row.input["toModeId"]?.text { return switched(to: mode) }
        let label = label(row)
        guard row.input["harnessChanged"] == .bool(true), let agent = row.input["toAgentId"]?.text else { return now(label) }
        let name = AgentNames.product(agentID: agent, name: label)
        return row.input["toModel"]?.text == nil || label == name ? now(name) : now("\(name), \(label)")
    }

    /// The name that the app which switched put into the title, "Switched to Claude Sonnet 5.6", else the model's id.
    private static func label(_ row: SessionRow) -> String {
        let start = "Switched to "
        let name = row.title.hasPrefix(start) ? String(row.title.dropFirst(start.count))
            : row.input.words("toModel", "toAgentId") ?? row.title
        return AgentNames.model(name.hasPrefix("claude-") ? AgentNames.model(id: name) : name, agentName: "Claude")
    }

    private static func now(_ name: String) -> String { String(localized: "Now with \(name)") }

    /// "Switched to Plan", by the names in the message field.
    private static func switched(to mode: String) -> String {
        switch mode {
        case "plan": String(localized: "Switched to Plan")
        case "bypass", "bypassPermissions", "danger", "full-access", "agent": String(localized: "Switched to Full access")
        case "default", "ask": String(localized: "Switched to Ask")
        case "acceptEdits", "accept-edits": String(localized: "Switched to Accept edits")
        case "auto": String(localized: "Switched to Auto")
        default: String(localized: "Switched to \(SessionStepWords.tool(mode))")
        }
    }
}
