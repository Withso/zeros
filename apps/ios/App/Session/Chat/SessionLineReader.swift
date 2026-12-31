import Foundation
import ZerosCore

/// Changes of mode or model and compaction notices.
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
            return SessionLineReader.now(name, id: "switch-" + id)
        }
    }

    static func change(_ row: SessionRow, afterApproval: Bool) -> SessionLine? {
        if let mode = row.kind == "mode_switch" ? row.fields["to"]?.text
            : row.toolKind == "harness_switch" ? row.input["toModeId"]?.text : nil {
            let from = row.fields["from"]?.text ?? row.input["fromModeId"]?.text
            if afterApproval, from == nil || from == "plan", fullAccess.contains(mode) || mode == "execute" { return nil }
            return switched(to: mode, id: row.id)
        }
        if let fallback = row.fields["modelFallback"]?.objectValue {
            return fallback["toModel"]?.text.map { now(AgentNames.model(id: $0), id: row.id) }
        }
        guard row.kind == "tool" else { return nil }
        switch row.toolKind {
        case "harness_switch": return now(changed(row), id: row.id)
        case "model_switch": return now(label(row), id: row.id)
        default: return row.title == "EnterPlanMode" && !row.hasFailed ? switched(to: "plan", id: row.id) : nil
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
        let label = label(row)
        guard row.input["harnessChanged"] == .bool(true), let agent = row.input["toAgentId"]?.text else { return label }
        let name = AgentNames.product(agentID: agent, name: label)
        return row.input["toModel"]?.text == nil || label == name ? name : "\(name), \(label)"
    }

    /// The name that the app which switched put into the title, "Switched to Claude Sonnet 5.6", else the model's id.
    private static func label(_ row: SessionRow) -> String {
        let start = "Switched to "
        let name = row.title.hasPrefix(start) ? String(row.title.dropFirst(start.count))
            : row.input.words("toModel", "toAgentId") ?? row.title
        return AgentNames.model(name.hasPrefix("claude-") ? AgentNames.model(id: name) : name, agentName: "Claude")
    }

    private static func now(_ name: String, id: String) -> SessionLine {
        SessionLine(id: id, text: String(localized: "Now with \(name)"), switchName: name)
    }

    private static let fullAccess = ["bypass", "bypassPermissions", "danger", "full-access", "agent"]

    private static func switched(to mode: String, id: String) -> SessionLine {
        let name = switch mode {
        case "plan": String(localized: "Plan")
        case _ where fullAccess.contains(mode): String(localized: "Full access")
        case "default", "ask": String(localized: "Ask")
        case "acceptEdits", "accept-edits": String(localized: "Accept edits")
        case "auto": String(localized: "Auto")
        default: SessionStepWords.tool(mode)
        }
        return SessionLine(id: id, text: String(localized: "Switched to \(name)"), switchName: name)
    }
}

nonisolated extension SessionRow {
    var planApproval: Bool? {
        if permission == "allowed" { return true }
        if permission == "denied" { return false }
        if output["zerosInputDismissal"] != nil { return nil }
        switch status {
        case "completed": return true
        case "failed": return false
        default: return nil
        }
    }
}
