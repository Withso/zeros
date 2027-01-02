import Foundation

/// What is known of a chat whose computer numbers everything it records. It records an event in the step that
/// publishes it, so a live event continues what is held, under the next number. A read says how the computer counted.
struct RemoteWindow {
    struct Entry {
        fileprivate(set) var seq: Int
        let turn: String
        let kind: String
        /// Everything but its number, its time and who wrote it. The same event has the same content live and recorded.
        let content: RemoteFields
        fileprivate(set) var sender: CloudJSONValue?
        fileprivate(set) var time: Int
        /// The number of its row. It stays when the computer turns out to count otherwise.
        fileprivate(set) var row = 0
        /// How often an earlier part had joined what was on screen when this came.
        fileprivate(set) var part = 0
        fileprivate let bodyBytes: Int
        /// For how many events it stands.
        fileprivate let events: Int

        init(_ value: CloudJSONValue) throws {
            let common = "seq turnId recordedAt kind "
            var item: RemoteFields
            var count = 1
            switch value["kind"] {
            case "user", "text":
                item = try value.fields(common + (value["kind"] == "user" ? "text sender" : "text"))
                let text = try item.text("text", min: 0, max: 100_000)
                bodyBytes = text.utf8.count
                guard bodyBytes <= 100_000 else { throw RemoteError.invalid }
                try item.validateSender()
            case "gap":
                item = try value.fields(common + "missing")
                count = try item.int("missing", in: 1...remoteMaxInt)
                bodyBytes = String(count).utf8.count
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
            sender = item["sender"]
            events = count
            for key in ["seq", "turnId", "recordedAt", "sender"] { item[key] = nil }
            content = item
        }

        /// As the computer recorded it.
        init(live event: CloudJSONValue, at time: Int) throws {
            var item = try event.fields("kind workspaceId chatId turnId operationId sender text state stopReason interruption update capability reason")
            item["workspaceId"] = nil
            item["chatId"] = nil
            if item["kind"] == "message" {
                _ = try item.id("operationId")
                guard item["sender"]?["operationId"] == item["operationId"], item["state"] == "running" else {
                    throw RemoteError.invalid
                }
                item["kind"] = "user"
                item["state"] = nil
                item["operationId"] = nil
            } else if item["kind"] == "user" || item["kind"] == "gap" { throw RemoteError.invalid }
            item["seq"] = 1
            item["recordedAt"] = .integer(Int64(time))
            try self.init(.object(item))
        }

        fileprivate init(unrecorded count: Int, after last: Entry) throws {
            try self.init(["kind": "gap", "seq": .integer(Int64(last.seq + 1)), "missing": .integer(Int64(count)),
                           "turnId": .string(last.turn), "recordedAt": .integer(Int64(last.time))])
        }

        fileprivate func isSame(as other: Entry) -> Bool {
            turn == other.turn && kind == other.kind && content == other.content
        }
    }

    struct Page {
        var entries: [Entry]
        var hasOlder: Bool
        /// Published there, and not written down so far.
        let unrecorded: Int

        init(_ value: CloudJSONValue, before: Int?, scope: RemoteScope) throws {
            let page = try value.fields("chatId entries hasOlder unrecorded binding")
            if let binding = page["binding"] {
                let fields = try binding.fields("workspaceId repositoryId generation")
                guard fields["workspaceId"] == .string(scope.workspaceID), try fields.int("generation") == scope.generation else {
                    throw RemoteError.stale
                }
                _ = try fields.text("repositoryId", max: 256)
            }
            entries = try page.list("entries", max: 200).map(Entry.init)
            guard entries.reduce(0, { $0 + $1.bodyBytes }) <= 256 * 1024,
                  let more = page["hasOlder"]?.bool, !more || !entries.isEmpty,
                  zip(entries, entries.dropFirst()).allSatisfy({ $0.seq < $1.seq }),
                  (entries.last?.seq ?? 0) < (before ?? .max) else { throw RemoteError.invalid }
            hasOlder = more
            unrecorded = try page["unrecorded"].map { _ in try page.int("unrecorded") } ?? 0
        }
    }

    private(set) var entries = [Entry]()
    private var hasOlder = false
    /// The last number that came from the computer. What follows was counted here.
    private(set) var confirmed = 0
    private var part: Int { entries.first?.part ?? 0 }

    init() {}

    /// Starts anew with what was read.
    init(_ page: Page) throws {
        insert(page.entries, hasOlder: page.hasOlder)
        confirmed = last
        try note(page.unrecorded)
    }

    var last: Int { entries.last?.seq ?? 0 }
    var before: Int? { hasOlder ? entries.first?.seq : nil }
    /// Seen live, and in no read so far.
    var live: [Entry] { Array(entries.drop { $0.seq <= confirmed }) }

    /// The first message that opens a turn. A page can begin inside one, and a message can join the turn that runs.
    private var opening: Int? {
        entries.indices.first { entries[$0].kind == "user" && ($0 > 0 ? entries[$0 - 1].turn != entries[$0].turn : !hasOlder) }
    }
    var hasOpening: Bool { opening != nil }
    /// What lies before the first opening comes with the page before it. Without any, all there is.
    var shown: ArraySlice<Entry> { entries[(opening ?? 0)...] }

    /// The next event, or false when something is missing before it.
    mutating func append(_ event: Entry) -> Bool {
        let last = entries.last
        guard last == nil || last?.kind == "done" ? event.kind == "user" : event.turn == last?.turn else { return false }
        var entry = event
        entry.seq = self.last + 1
        entry.row = (last?.row ?? 0) + 1
        entry.part = part
        entry.time = max(last?.time ?? 0, event.time)
        entries.append(entry)
        return true
    }

    /// An earlier part, which ends right before this one. Without an opening this one can be on screen already.
    mutating func insert(_ earlier: [Entry], hasOlder more: Bool, isShown: Bool = true) {
        let part = self.part + (isShown && !entries.isEmpty && opening == nil ? 1 : 0)
        entries.insert(contentsOf: earlier.map { entry in
            var entry = entry
            entry.row = entry.seq
            entry.part = part
            return entry
        }, at: 0)
        hasOlder = more
    }

    /// How a read fits to what is held.
    enum Fit { case whole, replaced, apart }

    /// Adds what is new in a read. What was shown live stays, also where the computer could only note that something is
    /// missing. Where the two don't agree, the computer is right.
    mutating func take(_ page: Page) throws -> Fit {
        // Everything shown so far is still to be written down.
        if page.entries.isEmpty, confirmed == 0 { return .whole }
        guard let first = page.entries.first?.seq, let end = page.entries.last?.seq, let start = entries.first?.seq,
              first <= last + 1, end >= confirmed else { return .apart }
        var held = entries, fit = Fit.whole
        let earlier = page.entries.prefix { $0.seq < start }
        var next = held.firstIndex { $0.seq >= first } ?? held.count
        for entry in page.entries.dropFirst(earlier.count) {
            if next < held.count, held[next].seq == entry.seq, held[next].isSame(as: entry) {
                held[next].time = entry.time
                held[next].sender = entry.sender
                next += 1
                continue
            }
            if next < held.count, entry.kind == "gap", let count = Self.covered(by: entry, in: held[next...]) {
                for index in next..<(next + count) { held[index].seq = entry.seq }
                next += count
                for index in next..<held.count { held[index].seq = entry.seq + 1 + index - next }
                continue
            }
            if next < held.count {
                guard first <= confirmed + 1 else { return .apart }
                held.removeSubrange(next...)
                fit = .replaced
            }
            var new = entry
            new.row = (held.last?.row ?? 0) + entry.seq - (held.last?.seq ?? 0)
            new.part = part
            held.append(new)
            next = held.count
        }
        entries = held
        confirmed = end
        if first <= start { insert(Array(earlier), hasOlder: page.hasOlder) }
        try note(page.unrecorded)
        return fit
    }

    /// How many of the events shown live are exactly those a gap stands for.
    private static func covered(by gap: Entry, in held: ArraySlice<Entry>) -> Int? {
        var missing = gap.events
        for (count, entry) in held.enumerated() {
            guard missing > 0 else { return count }
            missing -= entry.events
        }
        return missing == 0 ? held.count : nil
    }

    /// Nobody here has seen these. The computer writes them down as one gap.
    private mutating func note(_ unrecorded: Int) throws {
        guard unrecorded > 0, let last = entries.last, last.seq == confirmed else { return }
        var gap = try Entry(unrecorded: unrecorded, after: last)
        gap.row = last.row + 1
        entries.append(gap)
    }

    /// How many of the events that waited are in the history, which then ends with them: at least those that were here
    /// before it was asked, at most those that were here when it answered. None or several answers mean nobody can tell.
    func recorded(_ waiting: [Entry], atLeast least: Int, atMost most: Int) -> [Int] {
        let known = entries.prefix { $0.seq <= confirmed }
        return (least...most).filter { count in
            guard count <= known.count || hasOlder else { return false }
            let seen = min(count, known.count)
            return zip(known.suffix(seen), waiting[(count - seen)..<count]).allSatisfy { $0.isSame(as: $1) }
        }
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
