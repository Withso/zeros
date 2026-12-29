import Foundation
import ZerosCore

/// Only what history records as asked. A tool can be pending or running without asking for permission.
nonisolated enum SessionStoredAsk: Equatable, Sendable {
    case question([LiveQuestion.Item])
    case approval(SessionRow)
    case liveApproval(LiveApproval)
    case plan(SessionPlan)

    init(_ ask: LiveAsk) {
        switch ask {
        case .question(let question): self = .question(question.items)
        case .approval(let approval):
            if let text = approval.plan { self = .plan(SessionPlan(markdown: text)) }
            else { self = .liveApproval(approval) }
        }
    }

    var isQuestion: Bool {
        if case .question = self { return true }
        return false
    }

    init?(_ row: SessionRow, opening: SessionRow) {
        guard row.kind == "question" || row.kind == "tool",
              row.isOpen || (row.kind == "question" && row.status == nil),
              row.fields["settledAt"]?.milliseconds == nil, row.fields["resultRetracted"] != .bool(true),
              row.output["zerosQuestion"] == nil else { return nil }
        // A later step can resume work without reopening an earlier question.
        let summary = opening.fields["turnSummary"]?.objectValue
        let ended = summary?["endedAt"]?.milliseconds.map { (row.createdAt ?? 0) <= $0 }
            ?? ["completed", "failed", "cancelled"].contains(summary?["status"]?.text ?? "")
        if let permission = row.permission, permission != "waiting" { return nil }
        if row.status == "pending", let plan = row.plan {
            // A review set aside by the workspace explicitly outlives its turn.
            guard !ended || row.output.words("zerosPlanReview").flatMap(UUID.init(uuidString:)) != nil else { return nil }
            self = .plan(SessionPlan(markdown: plan))
            return
        }
        guard !ended else { return nil }
        if row.kind == "question" || row.toolKind == "question" {
            let fields = row.kind == "question" ? row.fields : row.input
            guard fields["blocking"] != .bool(false), fields["source"]?.text != "inferred_from_text",
                  let questions = fields["questions"]?.arrayValue else { return nil }
            let items = questions.compactMap { value -> LiveQuestion.Item? in
                guard let question = value.objectValue, question["answer"]?.objectValue == nil,
                      let prompt = question.words("prompt", "question") else { return nil }
                let options = (question["options"]?.arrayValue ?? []).compactMap { value -> LiveQuestion.Option? in
                    guard let option = value.objectValue, let label = option.words("label") else { return nil }
                    return .init(id: option.words("id") ?? label, label: label, description: option.words("description"))
                }
                return .init(id: question.words("id") ?? prompt, prompt: prompt, options: options,
                             approvalPrompt: question.words("approvalPrompt"))
            }
            guard !items.isEmpty else { return nil }
            self = .question(items)
        } else {
            guard row.status == "pending", Self.isPermission(row) else { return nil }
            self = .approval(row)
        }
    }

    private static func isPermission(_ row: SessionRow) -> Bool {
        if row.permission == "waiting" { return true }
        switch row.toolKind {
        case "execute":
            return ["command", "humanCommand", "writeStdin"].contains(row.input.words("approvalKind") ?? "")
                || row.input.words("codexWriteAccessPath") != nil
                // Legacy execCommandApproval uses "Run: …" for both a string and an argument vector.
                || (row.fields.words("nativeToolCallId") != nil && row.title.hasPrefix("Run: ") && row.input.words("command") != nil)
        case "edit": return row.title == "Apply file changes" && row.fields.words("nativeToolCallId") != nil
        case "switch_mode": return row.input["permissions"] != nil
        case "other":
            // Claude's permission request uses the native tool name and kind "other".
            return row.callID.hasPrefix("mcp-ask:") || row.fields.words("nativeToolCallId") != nil &&
                ["Bash", "Edit", "MultiEdit", "Write", "NotebookEdit", "WebFetch"].contains(row.title)
        default: return false
        }
    }
}
