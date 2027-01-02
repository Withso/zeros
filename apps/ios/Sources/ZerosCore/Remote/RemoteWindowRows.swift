import Foundation

/// The rows of the chat page, made from what a computer recorded by the same rules as the desktop app's.
/// A turn has the id of the message that opened it.
struct RemoteWindowRows {
    private struct Row {
        var id: String
        var part: Int
        let time: Int
        var fields: RemoteFields
        /// Grows piece by piece.
        var text: String?
        var isGone = false
    }

    /// A message is one text, whatever was written in between: a step, or the words of another helper.
    private struct Message: Hashable {
        let id: String
        let turn: String
        let kind: String
        let helper: String?
    }

    private let prefix: String
    private let isClaude: Bool
    private var rows = [Row]()
    private var openings = [String: Int]()
    private var texts = [Message: Int]()
    private var tools = [String: [Int]]()
    private var last: RemoteWindow.Entry?
    private var time = 0

    init(_ window: RemoteWindow, scope: RemoteScope, agent: String?) {
        prefix = "\(scope.hostID):\(scope.workspaceID):\(scope.generation):\(scope.chatID):"
        isClaude = agent == "claude"
        for entry in window.shown { add(entry) }
    }

    func messages(availability: inout [String: TranscriptSnapshot.Availability]) throws -> [CloudMessageRow] {
        try rows.filter { !$0.isGone }.map { row in
            var fields = row.fields
            fields["text"] = row.text.map(CloudJSONValue.string)
            if fields["kind"] == "tool", fields["content"] == nil { fields["remoteOmittedFields"] = ["content"] }
            if fields.availability != .available { availability[row.id] = fields.availability }
            return try fields.row(id: row.id, at: row.time)
        }
    }

    private mutating func add(_ entry: RemoteWindow.Entry) {
        // What arrived live has this phone's time, which the computer's can be behind.
        time = max(time, entry.time)
        let opening = openings[entry.turn], turn = opening.map { rows[$0].id } ?? entry.turn
        if let last, last.seq + 1 < entry.seq { addGap(last.row + 1, entry.seq - last.seq - 1, turn) }
        last = entry
        switch entry.kind {
        case "user":
            var fields: RemoteFields = ["turnId": .string(entry.turn), "kind": "text", "role": "user"]
            fields["sender"] = entry.sender
            if opening == nil { openings[entry.turn] = rows.count } else { fields["steeredTurnId"] = .string(turn) }
            add(entry, fields, text: entry.content["text"]?.string)
        case "gap":
            if case .integer(let missing) = entry.content["missing"] { addGap(entry.row, Int(missing), turn) }
        case "done": end(entry, opening)
        case "text": write(entry, entry.content["text"]?.string, by: ["role": "agent", "kind": "text"], turn: turn)
        case "update":
            guard case .object(var update) = entry.content["update"] else { return }
            let type = update.removeValue(forKey: "sessionUpdate")
            switch type {
            case "agent_thought_chunk": write(entry, update["text"]?.string, by: ["kind": "thinking"], of: update, turn: turn)
            case "agent_message_chunk":
                // The computer's own words stand as a line of their own.
                let isNotice = update["parentToolId"] == nil && update["messageId"] == .string("host-notice:" + entry.turn)
                if isNotice { add(entry, ["turnId": .string(turn), "kind": "text", "role": "system"], text: update["text"]?.string) }
                else { write(entry, update["text"]?.string, by: ["role": "agent", "kind": "text"], of: update, turn: turn) }
            case "tool_call", "tool_call_update":
                guard let call = update["toolCallId"]?.string else { return }
                if type == "tool_call" { begin(entry, call, update, turn: turn) } else { change(call, update) }
            default: return
            }
        default: return // A refusal has no row.
        }
    }

    private mutating func add(_ entry: RemoteWindow.Entry, _ fields: RemoteFields, text: String? = nil) {
        rows.append(Row(id: prefix + String(entry.row), part: entry.part, time: time, fields: fields, text: text))
    }

    private mutating func addGap(_ number: Int, _ missing: Int, _ turn: String) {
        rows.append(Row(id: prefix + String(number), part: 0, time: time, fields: ["kind": "text", "role": "agent", "remoteGap": true,
            "turnId": .string(turn), "missing": .integer(Int64(missing))]))
    }

    // MARK: Words

    private mutating func write(_ entry: RemoteWindow.Entry, _ text: String?, by writer: RemoteFields, of update: RemoteFields = [:],
                                turn: String) {
        guard let text, !text.isEmpty else { return }
        var fields = writer
        fields["turnId"] = .string(turn)
        fields["parentToolId"] = update["parentToolId"]
        fields["messageId"] = update["messageId"]
        let message = update["messageId"]?.string.map {
            Message(id: $0, turn: turn, kind: writer["kind"]?.string ?? "", helper: update["parentToolId"]?.string)
        }
        if let index = message.map({ texts[$0] }) ?? trailing(fields) {
            rows[index].text?.append(text)
            rows[index].fields["updatedAt"] = .integer(Int64(time))
            // This piece was on screen before the earlier ones were read.
            if entry.part < rows[index].part {
                rows[index].id = prefix + String(entry.row)
                rows[index].part = entry.part
            }
            return
        }
        if let message { texts[message] = rows.count }
        add(entry, fields, text: text)
    }

    /// Words without an id only continue what stands right before them.
    private func trailing(_ fields: RemoteFields) -> Int? {
        guard let row = rows.last, row.text != nil,
              ["kind", "role", "turnId", "parentToolId", "messageId"].allSatisfy({ row.fields[$0] == fields[$0] }) else { return nil }
        return rows.count - 1
    }

    // MARK: Steps

    private mutating func begin(_ entry: RemoteWindow.Entry, _ call: String, _ update: RemoteFields, turn: String) {
        var fields = update
        fields["kind"] = "tool"
        fields["turnId"] = .string(turn)
        fields["status"] = update["status"] ?? "pending"
        fields["updatedAt"] = .integer(Int64(time))
        if fields.isSettled { fields["settledAt"] = fields["updatedAt"] }
        tools[call, default: []].append(rows.count)
        add(entry, fields)
    }

    /// A step can go on in the background and end in a later turn. One that began where nobody has read isn't there yet.
    private mutating func change(_ call: String, _ update: RemoteFields) {
        var update = update
        update["parentToolId"] = nil
        update["updatedAt"] = .integer(Int64(time))
        for index in tools[call] ?? [] {
            let wasSettled = rows[index].fields.isSettled
            rows[index].fields.merge(update) { $1 }
            if !rows[index].fields.isSettled {
                // It begins anew. What the last run left behind isn't its own.
                guard wasSettled, rows[index].fields["toolKind"] == "background_task" else { continue }
                rows[index].fields["settledAt"] = nil
                rows[index].fields["content"] = update["content"]
            } else if rows[index].fields["settledAt"] == nil {
                rows[index].fields["settledAt"] = update["updatedAt"]
            }
        }
    }

    // MARK: The end

    /// It stands on the message that opened the turn, as Cloud keeps it. A step that was cut off has no other end.
    private mutating func end(_ entry: RemoteWindow.Entry, _ opening: Int?) {
        guard let opening else { return }
        let reason = entry.content["stopReason"], isInterrupted = reason == "interrupted", turn = CloudJSONValue.string(rows[opening].id)
        let isStopped = reason == "cancelled" || (isClaude && isInterrupted)
        let status: CloudJSONValue = reason == "end_turn" ? "completed" : isStopped ? "cancelled" : "failed"
        var summary: RemoteFields = ["startedAt": .integer(Int64(rows[opening].time)), "endedAt": .integer(Int64(time)), "status": status]
        summary["stopReason"] = reason
        summary["remoteInterruption"] = entry.content["interruption"]
        rows[opening].fields["turnSummary"] = .object(summary)
        for index in rows.indices[opening...] where rows[index].fields["turnId"] == turn {
            // The interruption already says that something is missing.
            if isInterrupted, summary["remoteInterruption"] != nil, rows[index].fields["remoteGap"] == true { rows[index].isGone = true }
            guard status != "completed", rows[index].fields["kind"] == "tool", !rows[index].fields.isSettled else { continue }
            // Claude's command was stopped, it didn't fail.
            rows[index].fields["status"] = isClaude && isStopped && rows[index].fields["toolKind"] == "execute" ? "completed" : "failed"
        }
    }
}

private extension RemoteFields {
    var isSettled: Bool { self["status"] == "completed" || self["status"] == "failed" }
}
