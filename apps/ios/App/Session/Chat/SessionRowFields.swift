import Foundation
import ZerosCore

/// The parts of a stored row that several readers need, under the names the providers use for them.
nonisolated extension SessionRow {
    typealias Fields = [String: CloudJSONValue]

    enum Availability { case available, missingContent, unavailable }

    var availability: Availability {
        if fields["remoteOmitted"] == true || fields["remoteGap"] == true { return .unavailable }
        if fields["remoteOmittedFields"]?.arrayValue?.contains("content") == true ||
            (fields["remotePartial"] == true && fields["content"] == nil) { return .missingContent }
        return .available
    }

    var input: Fields { fields["rawInput"]?.objectValue ?? [:] }
    var output: Fields { fields["rawOutput"]?.objectValue ?? [:] }
    var toolKind: String? { fields["toolKind"]?.text }
    var status: String? { fields["status"]?.text }
    var role: String? { fields["role"]?.text }
    var title: String { fields["title"]?.text ?? "" }
    var callID: String { fields["toolCallId"]?.text ?? id }
    /// The helper this belongs to, by the id of its call.
    var parent: String? { fields["parentToolId"]?.text }

    /// It hasn't settled. Only while the agent works that means that it runs: a stopped turn leaves such rows for good.
    var isOpen: Bool { status == "pending" || status == "in_progress" }
    var hasFailed: Bool { status == "failed" }

    /// When it came to its end, for a row that did.
    var settledAt: Int? { fields["settledAt"]?.milliseconds ?? fields["updatedAt"]?.milliseconds }

    /// What Cursor answers stands in an envelope: `{value}`, `{success}` or `{result: {value}}`.
    var outputValue: Fields? {
        output["value"]?.objectValue ?? output["success"]?.objectValue ?? output["result"]?.objectValue?["value"]?.objectValue
    }

    /// A message to you or from the agent, without the space around it.
    var words: String { (fields["text"]?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Text you sent. A message that joined a running turn is one too, only it starts none.
    var isYours: Bool { kind == "text" && role == "user" && fields["localNote"]?.objectValue == nil }
    var startsTurn: Bool { isYours && fields["steeredTurnId"]?.text == nil }

    /// Rows that say nothing to a reader.
    var isHidden: Bool {
        if fields["display"]?.text == "quiet" || kind == "subagent" { return true }
        return kind == "text" && (fields["retracted"] == .bool(true) || fields["resumeBoundary"] == .bool(true))
    }

    var isThought: Bool { kind == "thinking" || (kind == "text" && role == "thought") }

    var isAgentText: Bool { kind == "text" && (role == "agent" || role == "assistant") }

    /// A helper's own row. Older rows of Cursor and Codex carry only the title of the call.
    var isHelper: Bool {
        guard kind == "tool" else { return false }
        if toolKind == "subagent" || toolKind == "task" { return true }
        guard toolKind == nil || toolKind == "other" else { return false }
        return title.wholeMatch(of: #/(?i)agent|task|spawn_?agent|delegate|subagent/#) != nil || input["subagent_type"]?.text != nil
    }

    /// A plan the agent wrote for you to approve.
    var plan: String? {
        guard kind == "tool", title.caseInsensitiveCompare("ExitPlanMode") == .orderedSame,
              let plan = input["plan"]?.text, !plan.allSatisfy(\.isWhitespace) else { return nil }
        return plan
    }
}

nonisolated extension [String: CloudJSONValue] {
    /// The first of these fields that holds words.
    func words(_ keys: String...) -> String? { words(keys) }

    func words(_ keys: [String]) -> String? {
        for key in keys {
            guard let text = self[key]?.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { continue }
            return text
        }
        return nil
    }

    /// The file a step is about.
    var path: String? { words("file_path", "path", "filePath", "target_file", "targetFile", "notebook_path") }
}
