import Foundation

struct RemoteStoredHistory {
    private struct Row {
        let ord: Int
        let message: CloudMessageRow
        let startsTurn: Bool
        let availability: TranscriptSnapshot.Availability

        init(_ value: CloudJSONValue) throws {
            try value.fits(100_000)
            let row = try value.fields("msgId ord createdAt message")
            let id = try row.text("msgId")
            ord = try row.int("ord")
            guard let payload = row["message"] else { throw RemoteError.invalid }
            var fields = try payload.storedMessage()
            if fields["kind"] == "omitted" {
                fields["remoteOmitted"] = true
                fields["kind"] = "text"
                fields["role"] = fields["userTurn"] == true ? "user" : "agent"
            }
            let time = try row.int("createdAt")
            if let reason = fields.removeValue(forKey: "interruption") {
                fields["turnSummary"] = ["status": "failed", "startedAt": .integer(Int64(time)), "remoteInterruption": reason]
            }
            availability = fields.availability
            startsTurn = fields["role"] == "user" && fields["steeredTurnId"] == nil
            message = try fields.row(id: id, at: time)
        }
    }

    private var rows = [Row]()
    private var opening: Row?
    private(set) var cursor: String?
    private var hasOlder = false
    private var paging: [String: Row]?

    mutating func beginPaging() throws {
        guard paging == nil else { throw RemoteError.stale }
        paging = [:]
    }

    mutating func endPaging() { paging = nil }

    var before: String? { hasOlder ? rows.first?.message.msgId : nil }
    var messages: [CloudMessageRow] { rows.map(\.message) }
    var availability: [String: TranscriptSnapshot.Availability] {
        var values = [String: TranscriptSnapshot.Availability]()
        for row in rows where row.availability != .available { values[row.message.msgId] = row.availability }
        if let opening, opening.availability != .available { values[opening.message.msgId] = opening.availability }
        return values
    }
    var turnOpening: CloudMessageRow? { opening?.message }

    private func decode(_ page: RemoteFields) throws -> [Row] {
        let rows = try page.list("rows", max: 200).map(Row.init)
        guard Set(rows.map(\.ord)).count == rows.count, Set(rows.map(\.message.msgId)).count == rows.count else {
            throw RemoteError.invalid
        }
        return rows
    }

    mutating func read(_ value: CloudJSONValue, older: Bool) throws {
        let page = try value.fields("chatId rows hasOlder turnOpening cursor")
        var batch = try decode(page)
        guard let more = page["hasOlder"]?.bool, !batch.isEmpty || !more,
              zip(batch, batch.dropFirst()).allSatisfy({ $0.ord < $1.ord }) else { throw RemoteError.invalid }
        var context = try page["turnOpening"].map(Row.init)
        if let context {
            guard more, context.startsTurn, let first = batch.first, context.ord < first.ord else { throw RemoteError.invalid }
        }
        if older {
            guard page["cursor"] == nil, let first = rows.first, let last = batch.last, last.ord < first.ord else {
                throw RemoteError.invalid
            }
            // Changes can arrive for rows just outside the loaded window while this page travels.
            for index in batch.indices {
                if let newer = paging?[batch[index].message.msgId] {
                    guard newer.ord == batch[index].ord else { throw RemoteError.invalid }
                    batch[index] = newer
                }
            }
            if let opening {
                if let index = batch.firstIndex(where: { $0.message.msgId == opening.message.msgId }) {
                    guard batch[index].ord == opening.ord else { throw RemoteError.invalid }
                    guard batch[index].startsTurn else { throw RemoteError.invalid }
                } else {
                    guard more, opening.ord < batch[0].ord, context == nil || context?.message.msgId == opening.message.msgId else {
                        throw RemoteError.invalid
                    }
                    context = opening
                }
            }
            batch += rows
        }
        let ids = batch.map(\.message.msgId)
        guard Set(ids).count == ids.count, context.map({ !ids.contains($0.message.msgId) }) ?? true else { throw RemoteError.invalid }
        if !older {
            cursor = try page.cursor("cursor")
            paging = nil
        }
        rows = batch
        hasOlder = more
        opening = context
    }

    mutating func change(_ value: CloudJSONValue) throws -> Bool {
        let page = try value.fields("chatId rows cursor more")
        let batch = try decode(page)
        let next = try page.cursor("cursor")
        guard let more = page["more"]?.bool, !more || !batch.isEmpty,
              batch.isEmpty || next != cursor else { throw RemoteError.invalid }
        var byID = Dictionary(uniqueKeysWithValues: rows.map { ($0.message.msgId, $0) })
        var context = opening
        var pending = paging
        for row in batch {
            let id = row.message.msgId
            if id == context?.message.msgId {
                guard row.startsTurn, row.ord == context?.ord else { throw RemoteError.invalid }
                context = row
                pending?[id] = row
            } else if !hasOlder || row.ord >= (rows.first?.ord ?? 0) || byID[id] != nil {
                byID[id] = row
            } else if pending != nil {
                pending?[id] = row
                guard (pending?.count ?? 0) <= 1600 else { throw RemoteError.stale }
            }
        }
        let ordered = byID.values.sorted { $0.ord < $1.ord }
        guard Set(ordered.map(\.ord)).count == ordered.count,
              (context?.ord ?? -1) < (ordered.first?.ord ?? 0) else { throw RemoteError.invalid }
        paging = pending
        rows = ordered
        opening = context
        cursor = next
        return more
    }
}

private extension CloudJSONValue {
    func storedMessage() throws -> RemoteFields {
        let base = "kind turnId parentToolId "
        var result: RemoteFields
        switch self["kind"] {
        case "text":
            result = try fields(base + "text role attachments steeredTurnId phase updatedAt durationMs display redacted retracted sender interruption")
            try result.one("role", "user agent thought system")
            if result["phase"] != nil { try result.one("phase", "commentary partial_answer final_answer") }
            if result["retracted"] != nil, result["retracted"] != true { throw RemoteError.invalid }
            if result["sender"] == .null { throw RemoteError.invalid }
            try result.validateSender()
            if result["interruption"] != nil { _ = try result.text("interruption", max: 32) }
            if result["attachments"] != nil {
                for item in try result.list("attachments", max: 64) {
                    let file = try item.fields("kind name")
                    try file.one("kind", "image text file")
                    let name = try file.text("name")
                    guard name.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: "/\\:"))) == nil else {
                        throw RemoteError.invalid
                    }
                }
            }
        case "thinking":
            result = try fields(base + "text redacted durationMs")
        case "tool":
            result = try fields(base + "toolCallId title toolKind status updatedAt settledAt display content locations todos questionStamp")
            _ = try result.int("updatedAt")
            guard result["status"] != nil else { throw RemoteError.invalid }
            let details = ["content", "locations", "todos", "questionStamp", "toolKind"]
            let missing = details.filter { result[$0] == nil }
            if !missing.isEmpty { result["remoteOmittedFields"] = .array(missing.map(CloudJSONValue.string)) }
            try result.projectTool(stored: true)
        case "mode_switch":
            result = try fields(base + "axis from to source reason")
            try result.one("axis", "phase permission tier")
            try result.one("source", "user agent")
            for key in ["from", "to"] { _ = try result.text(key, min: 0, max: 4096) }
        case "error_notice":
            result = try fields(base + "severity message recoverable")
            try result.one("severity", "warning error")
            _ = try result.text("message", min: 0, max: 4096)
            guard result["recoverable"]?.bool != nil else { throw RemoteError.invalid }
        case "subagent":
            result = try fields(base + "marker subagentId description summary")
            try result.one("marker", "start end")
            _ = try result.text("subagentId")
            _ = try result.text("parentToolId")
        case "omitted":
            result = try fields(base + "userTurn steeredTurnId")
            if result["userTurn"] != nil, result["userTurn"] != true { throw RemoteError.invalid }
        default: throw RemoteError.invalid
        }
        if result["kind"] == "text" || result["kind"] == "thinking" { _ = try result.text("text", min: 0, max: 100_000) }
        for key in ["turnId", "parentToolId", "steeredTurnId"] where result[key] != nil { _ = try result.text(key) }
        for key in ["reason", "description", "summary"] where result[key] != nil { _ = try result.text(key, min: 0, max: 4096) }
        for key in ["updatedAt", "settledAt", "durationMs"] where result[key] != nil { _ = try result.int(key) }
        if result["display"] != nil, result["display"] != "quiet" { throw RemoteError.invalid }
        if result["redacted"] != nil, result["redacted"]?.bool == nil { throw RemoteError.invalid }
        return result
    }
}
