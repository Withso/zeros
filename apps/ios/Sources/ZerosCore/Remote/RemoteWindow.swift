import Foundation

/// A host records an event before publishing it. Its sequence is local to the chat,
/// independent of the connection cursor carried by live events.
struct RemoteWindow {
    private struct Entry {
        let bodyBytes: Int
        var seq: Int
        let turn: String
        let time: Int
        let kind: String
        let fields: RemoteFields

        init(_ value: CloudJSONValue) throws {
            let common = "seq turnId recordedAt kind "
            var item: RemoteFields
            switch value["kind"] {
            case "user", "text":
                item = try value.fields(common + (value["kind"] == "user" ? "text sender" : "text"))
                let text = try item.text("text", min: 0, max: 100_000)
                bodyBytes = text.utf8.count
                guard bodyBytes <= 100_000 else { throw RemoteError.invalid }
                try item.validateSender()
            case "gap":
                item = try value.fields(common + "missing")
                bodyBytes = String(try item.int("missing", in: 1...remoteMaxInt)).utf8.count
            case "done":
                item = try value.fields(common + "stopReason interruption")
                bodyBytes = try item.text("stopReason", max: 64).utf8.count
                if item["interruption"] != nil { _ = try item.text("interruption", max: 32) }
            case "refused":
                bodyBytes = 35 // Host budget for the legacy refusal fallback.
                item = try value.fields(common + "capability reason")
                guard item["capability"] == "edit", item["reason"] == "capability-not-granted" else { throw RemoteError.invalid }
            case "update":
                item = try value.fields(common + "update")
                guard let update = item["update"] else { throw RemoteError.invalid }
                bodyBytes = try update.encodedSize()
                guard bodyBytes <= 100_000 else { throw RemoteError.invalid }
                item["update"] = .object(try update.projectUpdate())
            default: throw RemoteError.invalid
            }
            seq = try item.int("seq", in: 1...remoteMaxInt)
            turn = try item.id("turnId")
            time = try item.int("recordedAt")
            kind = try item.text("kind")
            fields = item
        }
    }

    private var entries = [Entry]()
    private var hasOlder = false
    private var unrecorded = 0
    private var confirmed = 0
    // When a page starts inside a chunk, earlier chunks join the row already on screen.
    private var pageStarts = Set<Int>()
    var lastSequence: Int { entries.last?.seq ?? 0 }
    var before: Int? { hasOlder ? entries.first?.seq : nil }

    mutating func read(_ value: CloudJSONValue, before: Int?, scope: RemoteScope) throws {
        let page = try value.fields("chatId entries hasOlder unrecorded binding")
        if let binding = page["binding"] {
            let fields = try binding.fields("workspaceId repositoryId generation")
            guard fields["workspaceId"] == .string(scope.workspaceID), try fields.int("generation") == scope.generation else {
                throw RemoteError.stale
            }
            _ = try fields.text("repositoryId", max: 256)
        }
        let batch = try page.list("entries", max: 200).map(Entry.init)
        guard batch.reduce(0, { $0 + $1.bodyBytes }) <= 256 * 1024,
              let more = page["hasOlder"]?.bool, !more || !batch.isEmpty,
              zip(batch, batch.dropFirst()).allSatisfy({ $0.seq < $1.seq }) else { throw RemoteError.invalid }
        let missing = try page["unrecorded"].map { _ in try page.int("unrecorded") } ?? 0
        if let before {
            guard self.before == before, let last = batch.last, last.seq < before else { throw RemoteError.invalid }
            pageStarts.insert(before)
            entries.insert(contentsOf: batch, at: 0)
            hasOlder = more
        } else {
            let end = batch.last?.seq ?? confirmed
            guard end >= confirmed else { throw RemoteError.stale }
            // A persisted gap takes one sequence but covers several live events.
            var consumed = end - confirmed + missing - unrecorded
            for entry in batch where entry.seq > confirmed && entry.kind == "gap" {
                consumed += try entry.fields.int("missing") - 1
            }
            guard consumed >= 0 else { throw RemoteError.stale }
            let live = entries.drop { $0.seq <= confirmed }.dropFirst(consumed)
            if let first = batch.first {
                let prefix = more ? entries.prefix { $0.seq < first.seq && $0.seq <= confirmed } : []
                if prefix.isEmpty { hasOlder = more }
                if let old = entries.first, first.seq < old.seq { pageStarts.insert(old.seq) }
                entries = prefix + batch
            } else {
                entries.removeAll { $0.seq > confirmed }
                if entries.isEmpty { hasOlder = false }
            }
            for (index, var entry) in live.enumerated() {
                entry.seq = end + index + 1
                entries.append(entry)
            }
            confirmed = end
            unrecorded = missing
        }
    }

    mutating func append(_ event: RemoteFields, at time: Int) throws -> Bool {
        var item = event
        item["workspaceId"] = nil
        item["chatId"] = nil
        if item["kind"] == "deferred" {
            let fields = try CloudJSONValue.object(item).fields("kind turnId")
            _ = try fields.id("turnId")
            return false
        }
        if item["kind"] == "message" {
            _ = try item.id("operationId")
            guard item["sender"]?["operationId"] == item["operationId"], item["state"] == "running" else {
                throw RemoteError.invalid
            }
            item["kind"] = "user"
            item["state"] = nil
            item["operationId"] = nil
        } else if item["kind"] == "user" || item["kind"] == "gap" { throw RemoteError.invalid }
        let last = entries.last
        item["seq"] = .integer(Int64((last?.seq ?? 0) + 1))
        item["recordedAt"] = .integer(Int64(max(last?.time ?? 0, time)))
        let entry = try Entry(.object(item))
        guard unrecorded == 0, last?.kind == "done" || last == nil ? entry.kind == "user" : entry.turn == last?.turn else {
            return false
        }
        entries.append(entry)
        return true
    }

    func messages(_ scope: RemoteScope, availability: inout [String: TranscriptSnapshot.Availability]) throws -> [CloudMessageRow] {
        let prefix = "\(scope.hostID):\(scope.workspaceID):\(scope.generation):\(scope.chatID):"
        var rows = [(id: String, time: Int, fields: RemoteFields)]()
        var starts = [String: Int]()
        var tools = [String: Int]()
        var previous = 0
        var pendingGap = unrecorded > 0
        for entry in entries {
            if pendingGap, entry.seq > confirmed {
                rows.append((prefix + "gap", entry.time, gap(unrecorded, entry.turn)))
                pendingGap = false
            }
            let id = prefix + String(entry.seq)
            let start = starts[entry.turn]
            let turn = start.map { rows[$0].id } ?? entry.turn
            let at = CloudJSONValue.integer(Int64(entry.time))
            if previous > 0, previous + 1 < entry.seq {
                rows.append((prefix + String(previous + 1), entry.time, gap(entry.seq - previous - 1, turn)))
            }
            previous = entry.seq
            var message: RemoteFields = ["turnId": .string(turn)]
            switch entry.kind {
            case "user":
                message = ["turnId": .string(entry.turn), "kind": "text", "role": "user"]
                message["sender"] = entry.fields["sender"]
                message["text"] = entry.fields["text"]
                if start != nil { message["steeredTurnId"] = .string(turn) }
                else { starts[entry.turn] = rows.count }
            case "gap": message = gap(try entry.fields.int("missing"), turn)
            case "done":
                if let start {
                    let reason = entry.fields["stopReason"]
                    var summary: RemoteFields = ["endedAt": at, "startedAt": .integer(Int64(rows[start].time)),
                        "status": reason == "end_turn" ? "completed" : reason == "cancelled" ? "cancelled" : "failed"]
                    summary["stopReason"] = reason
                    summary["remoteInterruption"] = entry.fields["interruption"]
                    rows[start].fields["turnSummary"] = .object(summary)
                }
                continue
            case "refused":
                message["kind"] = "omitted"
                message["reason"] = entry.fields["reason"]
            default:
                var update: RemoteFields = [:]
                if case .object(let fields) = entry.fields["update"] { update = fields }
                else { update["text"] = entry.fields["text"] }
                let type = update.removeValue(forKey: "sessionUpdate")
                if type == "current_mode_update" { continue }
                message.merge(update) { $1 }
                if let call = update["toolCallId"]?.string {
                    message["kind"] = "tool"
                    message["updatedAt"] = at
                    let key = entry.turn + ":" + call
                    if let position = tools[key] {
                        rows[position].fields.merge(message) { $1 }
                        continue
                    }
                    if type == "tool_call_update" { message["remotePartial"] = true }
                    tools[key] = rows.count
                } else {
                    if type == "agent_thought_chunk" {
                        message["kind"] = "thinking"
                    } else {
                        message["kind"] = "text"
                        message["role"] = "agent"
                    }
                    if let last = rows.last?.fields, last["remoteGap"] == nil,
                       ["turnId", "role", "kind", "messageId", "parentToolId"].allSatisfy({ last[$0] == message[$0] }),
                       let prior = last["text"]?.string, let text = message["text"]?.string {
                        if pageStarts.contains(entry.seq) { rows[rows.count - 1].id = id }
                        rows[rows.count - 1].fields["text"] = .string(prior + text)
                        rows[rows.count - 1].fields["updatedAt"] = at
                        continue
                    }
                }
            }
            rows.append((id, entry.time, message))
        }
        if pendingGap { rows.append((prefix + "gap", entries.last?.time ?? 0, gap(unrecorded, entries.last?.turn))) }
        return try rows.map { row in
            var fields = row.fields
            if fields["kind"] == "tool", fields["content"] == nil { fields["remoteOmittedFields"] = ["content"] }
            if fields.availability != .available { availability[row.id] = fields.availability }
            return try fields.row(id: row.id, at: row.time)
        }
    }

    private func gap(_ count: Int, _ turn: String?) -> RemoteFields {
        var fields: RemoteFields = ["kind": "text", "role": "agent", "remoteGap": true, "missing": .integer(Int64(count))]
        fields["turnId"] = turn.map(CloudJSONValue.string)
        return fields
    }
}

private extension CloudJSONValue {
    func projectUpdate() throws -> RemoteFields {
        var update: RemoteFields
        switch self["sessionUpdate"] {
        case "agent_message_chunk", "agent_thought_chunk":
            update = try fields("sessionUpdate text messageId parentToolId")
            _ = try update.text("text", min: 0, max: 32_768)
            if update["messageId"] != nil { _ = try update.text("messageId", max: 128) }
        case "tool_call", "tool_call_update":
            update = try fields("sessionUpdate toolCallId title kind status locations content parentToolId todos")
            try update.projectTool(stored: false)
        case "current_mode_update":
            update = try fields("sessionUpdate currentModeId")
            guard try update.text("currentModeId").wholeMatch(of: #/[A-Za-z][A-Za-z0-9_-]{0,63}/#) != nil else { throw RemoteError.invalid }
        default: throw RemoteError.invalid
        }
        if update["parentToolId"] != nil { _ = try update.text("parentToolId", max: 128) }
        return update
    }
}
