import Foundation

/// What one prompt started, by the Mac's grouping (features/agent/turn-grouping.ts, turn-partition.ts).
struct ChatTranscriptTurn {
    var prompt: ChatTranscriptMessage?
    /// The turn at the provider: messages written while it worked share it.
    var turnID: String?
    var events: [ChatTranscriptMessage] = []
    /// The provider turn's events up to and with this one's.
    var history: [ChatTranscriptMessage] = []

    static func grouped(_ messages: [ChatTranscriptMessage], quiet: Bool) -> [Self] {
        var turns: [Self] = []
        var current: Self?
        var moved = Set<Int>()
        var late: [(turn: String, events: [ChatTranscriptMessage])] = []
        func close() {
            guard let turn = current, turn.prompt != nil || !turn.events.allSatisfy(\.isSleep) else { return }
            turns.append(turn)
        }
        for message in withoutAgentTasks(unique(messages)) {
            if message.isConnection || (!quiet && message.isQuiet) { continue }
            if message.isUser {
                let steered = message["steeredTurnId"]?.text
                let note = message["localNote"] != nil
                if note, let steered, current?.turnID == steered {
                    current?.events.append(message)
                    continue
                }
                var switches: [ChatTranscriptMessage] = []
                if !note {
                    while let last = current?.events.last, last.isSwitch, !moved.contains(last.index) {
                        switches.insert(last, at: 0)
                        current?.events.removeLast()
                    }
                    moved.formUnion(switches.map(\.index))
                }
                close()
                current = Self(prompt: note ? nil : message, turnID: steered ?? message.id,
                               events: note ? [message] : switches)
            } else if let turn = message["turnId"]?.text, !turn.isEmpty, turn != current?.turnID {
                if let index = late.firstIndex(where: { $0.turn == turn }) { late[index].events.append(message) }
                else { late.append((turn, [message])) }
            } else {
                if current == nil { current = Self() }
                current?.events.append(message)
            }
        }
        close()
        // A provider can go on after the next prompt: that stays with its own turn.
        var leading: [Self] = []
        for (turn, events) in late {
            if let index = turns.lastIndex(where: { $0.turnID == turn }) { turns[index].events += events }
            else { leading.append(Self(turnID: turn, events: events)) }
        }
        turns = leading + turns
        for index in turns.indices {
            turns[index].history = turns[index].events
            if index > 0, !isLast(index - 1, in: turns) {
                turns[index].history = turns[index - 1].history + turns[index].events
            }
        }
        return turns
    }

    /// The last of the parts one provider turn has.
    static func isLast(_ index: Int, in turns: [Self]) -> Bool {
        guard let turn = turns[index].turnID, turns.indices.contains(index + 1) else { return true }
        return turns[index + 1].turnID != turn
    }

    /// The newest copy of a message, at the place of the first.
    private static func unique(_ messages: [ChatTranscriptMessage]) -> [ChatTranscriptMessage] {
        let latest = Dictionary(messages.map { ($0.id, $0) }) { $1 }
        guard latest.count < messages.count else { return messages }
        var seen = Set<String>()
        return messages.compactMap { seen.insert($0.id).inserted ? latest[$0.id] : nil }
    }

    /// Without the records of a task that its own agent's row already tells of.
    static func withoutAgentTasks(_ messages: [ChatTranscriptMessage]) -> [ChatTranscriptMessage] {
        let agents = Set(messages.filter { $0.kind == .tool && ["subagent", "task"].contains($0.toolKind) && $0.isReady }
            .compactMap { $0.output?["agentId"]?.text ?? $0.input?["resume"]?.text })
        guard !agents.isEmpty else { return messages }
        return messages.filter { message in
            guard message.kind == .tool, message.toolKind == "background_task", let task = message.input?["taskId"]?.text,
                  agents.contains(task), message.status != "failed", !message.unreported else { return true }
            let type = message.input?["taskType"]?.text
            return type != nil && type != "" && type != "local_agent"
        }
    }

    /// The answers of a settled turn: those the provider calls one, and the words at its end.
    static func answers(_ events: [ChatTranscriptMessage]) -> [ChatTranscriptMessage] {
        let events = withoutAgentTasks(events).filter { event in
            if event.isQuiet || !event.isReady { return false }
            if event.kind == .notice { return event.code != "claude-background-recovered" }
            guard event.kind == .text, ["agent", "thought"].contains(event.role) else { return true }
            return !event.text.isEmpty || event.isRedacted
        }
        var answers = Set<Int>()
        for event in events where event.kind == .text && event.role == "agent" && event["wakeupNotice"] == nil &&
            event.usage == nil && ["final_answer", "partial_answer"].contains(event["phase"]?.text) {
            answers.insert(event.index)
        }
        for event in events.reversed() {
            if event.usage != nil || isBackground(event) ||
                event["wakeupNotice"]?["source"]?.text == "provider_activity" { continue }
            guard isAnswer(event) else { break }
            answers.insert(event.index)
        }
        return events.filter { answers.contains($0.index) && $0.kind == .text }
    }

    private static func isBackground(_ event: ChatTranscriptMessage) -> Bool {
        switch event.kind {
        case .text: event["localNote"] != nil
        case .notice: event.parent == nil && event.code?.hasPrefix("claude-background-") == true
        case .tool: event.toolKind == "background_task"
        default: false
        }
    }

    private static func isAnswer(_ event: ChatTranscriptMessage) -> Bool {
        switch event.kind {
        case .text: event["wakeupNotice"] == nil &&
            (event.role == "system" || (event.role == "agent" && event["phase"]?.text != "commentary"))
        case .tool: event.isSwitch || event.toolKind == "budget_stop" ||
            (event.toolKind == "compaction" && event.input?["trigger"]?.text == "manual")
        default: false
        }
    }
}

// A turn that ended in an error, or because the agent was signed out.
extension ChatTranscriptTurn {
    var failure: ChatTranscriptMessage? {
        guard let turnID else { return nil }
        return history.last { $0.isFailure(of: turnID) }
    }

    /// The error said again as an answer, as older versions kept it.
    var repeated: ChatTranscriptMessage? {
        guard let failure, failure["rawMessage"] == nil else { return nil }
        let told = Set(([failure.message] + failure.message.transcriptLines).map(Self.comparable))
        var repeated: ChatTranscriptMessage?
        for event in history.prefix(while: { $0.index != failure.index })
        where event.kind == .text && event.role == "agent" && event.parent == nil {
            let words = Self.comparable(event.text)
            repeated = !words.isEmpty && told.contains(words) && event["modelFallback"] == nil &&
                event["wakeupNotice"] == nil ? event : nil
        }
        return repeated
    }

    /// Later work, or the provider's word that it went on, takes an error back.
    var recovered: Bool {
        guard let turnID else { return false }
        var worked = false
        for event in history.reversed() {
            if event.kind == .notice, event.parent == nil, event.code == "claude-background-recovered",
               event["turnFailure"].map({ $0["turnId"]?.text == turnID }) ?? true { return true }
            if event.isFailure(of: turnID) { return worked }
            if event.isWork { worked = true }
        }
        return false
    }

    var asksToSignIn: Bool {
        let kind = events.last { event in
            event.kind == .notice && !event.isQuiet && event.parent == nil && event["recoverable"]?.isTrue != true &&
                event["severity"]?.text == "error" && event["turnFailure"] != nil
        }?["turnFailure"]?["kind"]?.text
        return kind.map { $0 == "auth-required" } ?? events.contains(where: \.isSignInNotice)
    }

    /// The turn without what only asks to sign in.
    var withoutSignIn: [ChatTranscriptMessage] {
        events.filter { event in
            if event.isSignInNotice { return false }
            if event.kind == .tool, event.toolKind == "model_switch",
               event.input?["toModel"]?.text == "<synthetic>" { return false }
            guard event.kind == .notice, event.parent == nil, event["recoverable"]?.isTrue != true else { return true }
            if let failure = event["turnFailure"] { return failure["kind"]?.text != "auth-required" }
            return !ChatTranscriptMessage.asksToSignIn(event.message)
        }
    }

    static func line(_ failure: String) -> String {
        ProviderText.readable(failure)
            .replacingOccurrences(of: #"^\x{2237}\s*"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"^(?:Claude Code error|Claude|Codex|Cursor):\s*"#, with: "",
                                  options: [.regularExpression, .caseInsensitive])
    }

    private static func comparable(_ text: String) -> String {
        line(text).transcriptTrimmed.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"[.!]$"#, with: "", options: .regularExpression).lowercased()
    }
}
