import Foundation
import ZerosCore

/// What the phone sends for a plan, and Codex's plans, which stand in the chat as the last words of a turn.
nonisolated extension SessionPlan {
    /// The agent reads these, as the Mac sends them, so they are never translated.
    static let goAhead = "Implement the approved plan."
    private static let attached = "Implement the attached approved plan."

    /// The first message of a new chat that does this plan.
    func handoff() -> SendContent {
        SendContent(text: Self.attached, attachments: [PromptAttachment(id: "plan", name: "plan.md", content: .text(markdown))])
    }

    /// Codex's newest plan, with no message from you after it.
    static func written(in snapshot: TranscriptSnapshot?) -> (id: String, markdown: String)? {
        guard let rows = snapshot?.rows else { return nil }
        for index in rows.keys.sorted(by: >) {
            guard let row = rows[index], row.kind == "text",
                  let fields = (try? JSONDecoder().decode(CloudJSONValue.self, from: Data(row.payload.utf8)))?.objectValue,
                  fields["parentToolId"] == nil || fields["parentToolId"] == .null else { continue }
            if fields["role"] == .string("user") { return nil }
            guard fields["codexPlanReady"] == .bool(true), fields["retracted"] != .bool(true),
                  case .string(let text)? = fields["text"],
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            return (row.msgId, text)
        }
        return nil
    }
}
