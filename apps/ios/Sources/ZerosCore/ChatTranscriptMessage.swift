import Foundation

/// One stored message, read for copying: the fields the Mac's transcript asks for (features/agent/transcript-format.ts
/// and what it uses).
struct ChatTranscriptMessage: Sendable {
    enum Kind: Equatable, Sendable { case text, tool, thinking, notice, question, other }

    let index: Int
    let id: String
    let kind: Kind
    var fields: TranscriptJSON
    /// Words that take the place of the stored ones: a fallback to another model, a usage limit.
    var words: String?

    /// Nil for a row that can't be read: the Mac leaves it out too.
    init?(_ row: CloudMessageRow, index: Int) {
        guard let fields = TranscriptJSON(row.payload), fields.members != nil else { return nil }
        self.index = index
        self.fields = fields
        id = fields["id"]?.text ?? row.msgId
        kind = switch fields["kind"]?.text ?? row.kind {
        case "text": .text
        case "tool": .tool
        case "thinking": .thinking
        case "error_notice": .notice
        case "question": .question
        default: .other
        }
        if kind == .tool, toolKind == "model_switch",
           let model = input?["toModel"]?.text, !model.isEmpty, model != "<synthetic>" {
            let session = parent == nil && input?["scope"]?.text != "local" && input?["reason"]?.text != "overloaded"
            words = session ? "Model switched to \(model)" : "Model fallback used \(model)"
        }
    }

    init(notice words: String, for message: Self) {
        self = message
        self.words = words
    }

    subscript(_ key: String) -> TranscriptJSON? { fields[key] }

    var text: String { words ?? fields["text"]?.text ?? "" }
    var role: String? { fields["role"]?.text }
    var parent: String? { fields["parentToolId"]?.text.flatMap { $0.isEmpty ? nil : $0 } }
    var callID: String { fields["toolCallId"]?.text ?? id }
    var toolKind: String? { fields["toolKind"]?.text }
    var title: String { fields["title"]?.text ?? "" }
    var status: String { fields["status"]?.text ?? "completed" }
    var input: TranscriptJSON? { fields["rawInput"] }
    var output: TranscriptJSON? { fields["rawOutput"] }
    var code: String? { fields["code"]?.text }
    var message: String { fields["message"]?.text ?? "" }
    var sourceID: String { fields["messageId"]?.text ?? id }
    var isUser: Bool { kind == .text && role == "user" }
    var isRedacted: Bool { fields["redacted"]?.isTrue == true }
    /// A model switch kept as a tool by older versions reads as a sentence.
    var isProse: Bool { kind == .text || (kind == .tool && words != nil) }
    var isSwitch: Bool { kind == .tool && toolKind == "harness_switch" }
    var unreported: Bool { output?["_zerosToolCompletion"]?.text == "unreported" }
}

// What a chat doesn't show.
extension ChatTranscriptMessage {
    /// Kept for a look into the details only: the chat never shows it.
    var isQuiet: Bool {
        let quiet = fields["display"]?.text == "quiet"
        if kind == .text, role == "agent", let fallback = fields["modelFallback"], fallback["provider"]?.text == "claude" {
            return fallback["reason"]?.text != "refusal" && (quiet || fallback["scope"]?.text != "session")
        }
        if quiet { return true }
        switch kind {
        case .notice:
            return code == "mcp_startup_status" ||
                id.range(of: #"^notice-.+-(?:warning|guardianWarning|configWarning|deprecationNotice)-\d+$"#,
                         options: .regularExpression) != nil ||
                (id.hasPrefix("notice-claude-feedback-") && Self.isQuietFeedback(message))
        case .tool: return toolKind == "other" && isQuietTool
        case .text where role == "agent":
            if let fallback = fields["modelFallback"], fallback["provider"]?.text == "codex" {
                return fallback["reason"]?.text == "unknown" && fallback["scope"]?.text == "local"
            }
            guard fields["phase"]?.text == "commentary" else { return false }
            return (sourceID.hasPrefix("claude-feedback-") && Self.isQuietFeedback(text)) ||
                (parent != nil && ["Subagent details were truncated.", "Some subagent details could not be loaded."]
                    .contains(text))
        default: return false
        }
    }

    private var isQuietTool: Bool {
        let native = fields["nativeToolCallId"]?.text
        if title == "hookPrompt", input?["type"]?.text == "hookPrompt", let id = input?["id"]?.text, id == native { return true }
        if native?.isEmpty == false { return false }
        if title == "Model verification", callID.hasPrefix("model-verification-"),
           case .array = output?["verifications"] { return true }
        if title == "Import agent configuration", input?["importId"]?.text != nil, case .array = output?["results"] { return true }
        guard let event = input?["eventName"]?.text, title == "Hook · \(event)", status != "failed" else { return false }
        return !["blocked", "failed", "stopped"].contains(output?["status"]?.text)
    }

    private static func isQuietFeedback(_ text: String) -> Bool {
        text.range(of: #"^(?:Hook [^\n]+ failed\.|Installing Claude plugins…$|Claude plugin installation finished\.$|Claude authentication (?:is in progress|finished)\.$|Claude is (?:using extra usage|nearing its usage limit)\.$|Claude usage is available again\.$|Claude could not (?:persist some session files|synchronize its session details)\.$|.+ completed its external request\.$)"#,
                   options: .regularExpression) != nil
    }

    /// A tool shows once it is known what it does.
    var isReady: Bool {
        guard kind == .tool else { return true }
        if isConnection || isSleep { return false }
        let running = status == "pending" || status == "in_progress"
        if toolKind == "tool_search" {
            if running { return false }
            let query = input?["query"]?.text ?? ""
            let names = query.hasPrefix("select:") ? query.dropFirst(7).split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespaces) } : []
            if !names.isEmpty, names.allSatisfy({
                $0.hasPrefix("mcp__zeros_workspace__") || $0.hasPrefix("zeros_workspace:") || $0.hasPrefix("zeros_workspace.")
            }) { return false }
        }
        return !running || unreported || isDescribed
    }

    /// The provider's own bookkeeping of a connection, kept as a tool by older versions.
    var isConnection: Bool {
        guard kind == .tool, toolKind == "other", status == "completed", fields["nativeToolCallId"] == nil, input == nil,
              output?.members?.count == 2, output?["environment"]?.text != nil,
              let state = output?["state"]?.text, ["connected", "disconnected"].contains(state) else { return false }
        return title == "Environment \(state)"
    }

    var isSleep: Bool {
        guard kind == .tool, toolKind == "other", let native = fields["nativeToolCallId"]?.text, status != "failed",
              !unreported, fields["content"]?.items.isEmpty != false else { return false }
        func sleeps(_ value: TranscriptJSON?) -> Bool {
            guard let members = value?.members, case .number = value?["durationMs"] else { return false }
            return value?["type"]?.text == "sleep" && value?["id"]?.text == native &&
                members.allSatisfy { ["type", "id", "durationMs"].contains($0.key) }
        }
        return sleeps(input) && (output == nil ? status != "completed" : sleeps(output))
    }

    private var isDescribed: Bool {
        func has(_ keys: String...) -> Bool {
            keys.contains { input?[$0]?.text?.transcriptTrimmed.isEmpty == false }
        }
        let titled = !Self.isPlaceholder(title)
        return switch toolKind {
        case "execute": has("command", "cmd", "script") || titled
        case "read": has("path", "file_path", "filePath", "targetFile", "target_file") || titled
        case "edit": has("file_path", "path", "filePath", "target_file", "targetFile") ||
            input?["changes"]?.items.isEmpty == false || titled
        case "list": has("path", "dir", "directory", "command")
        case "search": has("pattern", "query", "glob", "globPattern", "searchTerm", "command", "regex") ||
            title.hasPrefix("Grep ") || title.hasPrefix("Glob ")
        case "fetch": has("url", "URL") || titled
        case "web_search": has("query", "q") || input?["action"]?.members?.isEmpty == false || titled
        case "skill": has("skill", "command", "name") || titled
        case "subagent", "task": fields["childSessionId"] != nil ||
            has("description", "prompt", "task", "agentPath", "name") || titled
        default: true
        }
    }

    private static func isPlaceholder(_ title: String) -> Bool {
        let title = title.transcriptTrimmed
        return title.isEmpty || title.range(
            of: #"^(?:Reading file|Editing files?|Running shell command|Searching for files|Searching web|Fetching URL|Finding tools|Grep|Glob|Subagent|Skill|Bash|Shell|Execute|Read|Edit|Write|MultiEdit|List|List files|Fetch|WebFetch|WebSearch|Web search|Agent|Task|Spawn[ _]?agent)$"#,
            options: [.regularExpression, .caseInsensitive]) != nil
    }
}

// Notices with a rule of their own.
extension ChatTranscriptMessage {
    /// Claude's plan is nearly or fully used.
    var usage: String? {
        guard parent == nil else { return nil }
        if kind == .notice { return code?.hasPrefix("claude-rate-limit:") == true ? message : nil }
        guard kind == .text, role == "agent", sourceID.hasPrefix("claude-feedback-") else { return nil }
        let words = text.transcriptTrimmed
        return [
            "Claude usage is available again.", "Claude is using extra usage.", "Claude is nearing its usage limit.",
            "Claude has reached its included usage limit. Extra usage is available.",
            "Claude has reached its usage limit. Wait for the limit to reset before retrying.",
        ].contains(words) ? words : nil
    }

    static func asksToSignIn(_ text: String) -> Bool {
        text.transcriptTrimmed.range(
            of: #"^(?:Failed to authenticate\b|Authentication (?:required|failed)\b|OAuth session expired\b|Invalid API key\b|Unauthorized\b|Not (?:logged|signed) in\b)"#,
            options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// A provider that lost its sign-in, kept as an answer by older versions.
    var isSignInNotice: Bool { kind == .text && role != "user" && parent == nil && Self.asksToSignIn(text) }

    /// The error a turn ended with.
    func isFailure(of turn: String) -> Bool {
        guard kind == .notice, !isQuiet, parent == nil, fields["recoverable"]?.isTrue != true,
              fields["severity"]?.text == "error" else { return false }
        return fields["turnFailure"].map { $0["turnId"]?.text == turn } ?? true
    }

    /// The model did something, so what failed before it is over.
    var isWork: Bool {
        guard !isQuiet, parent == nil else { return false }
        if kind == .text {
            guard role == "agent" || role == "thought", fields["retracted"] == nil, fields["wakeupNotice"] == nil,
                  !sourceID.hasPrefix("claude-feedback-"), !isSignInNotice else { return false }
            return isRedacted || !text.transcriptTrimmed.isEmpty
        }
        guard kind == .tool, input != nil || status == "pending" || status == "in_progress",
              !isConnection, !isSleep else { return false }
        return !["model_switch", "mode_switch", "background_task", "compaction", "budget_stop", "harness_switch"]
            .contains(toolKind)
    }
}
