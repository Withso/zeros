import Foundation

/// One open chat. No disk state or transport ownership.
actor RemoteHistory {
    private let source: RemoteRequestPolicy
    private let now: @Sendable () -> Duration
    private let sleep: @Sendable (Duration) async throws -> Void
    private var stored = RemoteStoredHistory()
    private var window = RemoteWindow()
    private var epoch = 0
    private var revision = 0
    private var lastSequence = -1
    private var nextChange: Duration?
    private var newestLimit = 200
    private var refreshing = false
    private var waiting: [(RemoteFields, Int)]?
    /// The window lacks something the computer sent, so nothing can follow it before a read.
    private var behind = false
    /// The latest place the computer told of that no read has reached.
    private var told: String?
    /// One reader at a time follows what is told. A new page replaces it.
    private var reader = 0
    private var following = false
    private(set) var queued = [String]()
    private(set) var paused = false
    private(set) var runningTurn: String?

    init(_ source: RemoteRequestPolicy,
         now: @escaping @Sendable () -> Duration = { .seconds(ProcessInfo.processInfo.systemUptime) },
         sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.source = source
        self.now = now
        self.sleep = sleep
    }

    private var usesStoredHistory: Bool { source.capabilities.usesStoredHistory }

    func newest(limit: Int = 200) async throws -> TranscriptSnapshot {
        if usesStoredHistory {
            reader += 1
            following = false
            try await refreshStored(limit: limit)
            try await changed()
        } else {
            if waiting != nil || behind { try await catchUp(deferred: false, limit: limit) }
            else { try await refreshWindow(limit) }
        }
        return try snapshot()
    }

    private func refreshWindow(_ limit: Int) async throws {
        epoch += 1
        let value = try await read(.window, ["limit": .integer(Int64(limit))])
        try window.read(value, before: nil, scope: source.scope)
        revision += 1
    }

    private func refreshStored(limit: Int) async throws {
        epoch += 1
        let started = epoch
        refreshing = true
        stored.endPaging()
        defer { if epoch == started { refreshing = false } }
        let value = try await read(.history, ["limit": .integer(Int64(limit))])
        try stored.read(value, older: false)
        newestLimit = limit
        revision += 1
    }

    func older(limit: Int = 200) async throws -> TranscriptSnapshot {
        if usesStoredHistory {
            guard !refreshing, let before = stored.before else { throw RemoteError.unavailable }
            try stored.beginPaging()
            let started = epoch
            defer { if started == epoch { stored.endPaging() } }
            let value = try await read(.history, ["limit": .integer(Int64(limit)), "beforeMsgId": .string(before)])
            guard before == stored.before else { throw RemoteError.stale }
            if try reset(value) { return try await newest(limit: newestLimit) }
            try stored.read(value, older: true)
        } else {
            guard let before = window.before else { throw RemoteError.unavailable }
            let value = try await read(.window, ["limit": .integer(Int64(limit)), "before": .integer(Int64(before))])
            try window.read(value, before: before, scope: source.scope)
        }
        revision += 1
        return try snapshot()
    }

    private func read(_ operation: RemoteOperation, _ params: RemoteFields) async throws -> CloudJSONValue {
        var fields = params
        fields["chatId"] = .string(source.scope.chatID)
        let request = try RemoteRequest(operation: operation.rawValue, params: .object(fields))
        let started = epoch
        let value = try await source.request(request)
        guard epoch == started, value["chatId"] == .string(source.scope.chatID) else { throw RemoteError.stale }
        if usesStoredHistory { try value.fits(256 * 1024) }
        return value
    }

    private func reset(_ value: CloudJSONValue) throws -> Bool {
        guard value["reset"] == true else { return false }
        _ = try value.fields("chatId reset")
        stored = RemoteStoredHistory()
        return true
    }

    func receive(_ value: CloudJSONValue, from scope: RemoteScope, sequence: Int, at time: Int) async throws {
        try source.check()
        guard scope == source.scope, sequence > lastSequence, sequence <= remoteMaxInt, (0...remoteMaxInt).contains(time),
              value["workspaceId"] == .string(scope.workspaceID), value["chatId"] == .string(scope.chatID) else {
            throw RemoteError.stale
        }
        if try activity(value) {
            lastSequence = sequence
            // A change whose read failed is tried again with the next event.
            if usesStoredHistory { try await changed() }
            return
        }
        if usesStoredHistory {
            let event = try value.fields("kind workspaceId chatId cursor")
            guard event["kind"] == "history" else { throw RemoteError.invalid }
            told = try event.cursor("cursor")
            lastSequence = sequence
            try await changed()
        } else {
            guard source.capabilities.offers("messages.window") else { throw RemoteError.unavailable }
            let event = try value.fields("kind workspaceId chatId turnId operationId sender state text stopReason interruption update capability reason")
            if waiting != nil {
                guard let count = waiting?.count, count < 200 else { throw RemoteError.invalid }
                var check = window
                _ = try check.append(event, at: time)
                waiting?.append((event, time))
                lastSequence = sequence
                return
            }
            let appended = try !behind && window.append(event, at: time)
            lastSequence = sequence
            if appended { revision += 1 }
            else { try await catchUp(deferred: event["kind"] == "deferred") }
        }
    }

    // Only running messages enter a transcript. Stored history supplies its own rows.
    private func activity(_ value: CloudJSONValue) throws -> Bool {
        switch value["kind"] {
        case "message":
            guard source.capabilities.authority else { throw RemoteError.unavailable }
            let fields = try value.fields("kind workspaceId chatId operationId turnId sender text state")
            let id = try fields.id("operationId")
            try fields.validateSender()
            guard fields["sender"]?["operationId"] == .string(id),
                  try fields.text("text", min: 0, max: 100_000).utf8.count <= 100_000 else { throw RemoteError.invalid }
            if fields["state"] == "running" {
                runningTurn = try fields.id("turnId")
                queued.removeAll { $0 == id }
                return usesStoredHistory
            }
            try fields.one("state", "queued dropped")
            guard fields["turnId"] == .null else { throw RemoteError.invalid }
            if fields["state"] == "dropped" { queued.removeAll { $0 == id } }
            else if !queued.contains(id) {
                guard queued.count < 32 else { throw RemoteError.invalid }
                queued.append(id)
            }
        case "queue":
            guard source.capabilities.authority else { throw RemoteError.unavailable }
            let fields = try value.fields("kind workspaceId chatId paused")
            guard let pause = fields["paused"] else { throw RemoteError.invalid }
            if pause != .null {
                let stopped = pause["reason"] == "stopped"
                let detail = try pause.fields(stopped ? "reason by" : "reason")
                try detail.one("reason", "stopped away")
                if stopped {
                    guard let by = detail["by"] else { throw RemoteError.invalid }
                    let actor = try by.fields("accountId controllerId name")
                    _ = try actor.id("controllerId")
                    if actor["accountId"] != .null { _ = try actor.id("accountId") }
                    if actor["name"] != .null { _ = try actor.text("name", max: 200) }
                }
            }
            paused = pause != .null
        case "done":
            let fields = try value.fields("kind workspaceId chatId turnId stopReason interruption")
            let turn = try fields.id("turnId")
            _ = try fields.text("stopReason", max: 64)
            if fields["interruption"] != nil { _ = try fields.text("interruption", max: 32) }
            if turn == runningTurn { runningTurn = nil }
            return usesStoredHistory
        case "text" where usesStoredHistory && value["text"] == "":
            runningTurn = try value.fields("kind workspaceId chatId turnId text").id("turnId")
        default: return false
        }
        return true
    }

    private func catchUp(deferred: Bool, limit: Int = 200) async throws {
        let prior = window.lastSequence
        behind = true
        for attempt in 0..<3 {
            let owner = epoch + 1
            waiting = []
            defer { if epoch == owner { waiting = nil } }
            try await refreshWindow(limit)
            guard let events = waiting, !events.isEmpty else {
                behind = false
                return
            }
            // A deferred batch occupies at least one slot. If more arrived, only
            // another authoritative read can tell which identical chunks overlap.
            if attempt == 0, deferred, window.lastSequence == prior + 1 {
                var next = window
                if try events.allSatisfy({ try next.append($0.0, at: $0.1) }) {
                    window = next
                    behind = false
                    revision += 1
                    return
                }
            }
        }
        throw RemoteError.stale
    }

    private func changed() async throws {
        guard !refreshing, !following else { return }
        following = true
        let own = reader
        defer { if reader == own { following = false } }
        while let cursor = stored.cursor, let notice = told, notice != cursor {
            if let deadline = nextChange, deadline > now() {
                try await sleep(deadline - now())
                guard reader == own else { throw RemoteError.stale }
                continue
            }
            nextChange = now() + .seconds(1)
            do { try await changes() } catch {
                // Only what was told meanwhile gets a read of its own.
                guard reader == own, told != notice else { throw error }
                continue
            }
            if told == notice { told = nil }
        }
    }

    private func changes() async throws {
        var visited = Set<String>()
        for _ in 0..<8 {
            guard let cursor = stored.cursor, visited.insert(cursor).inserted else { throw RemoteError.invalid }
            let value = try await read(.changes, ["since": .string(cursor)])
            if try reset(value) { break }
            let more = try stored.change(value)
            revision += 1
            if !more { return }
        }
        try await refreshStored(limit: newestLimit)
    }

    func snapshot() throws -> TranscriptSnapshot {
        try source.check()
        var availability = stored.availability
        let messages = try usesStoredHistory ? stored.messages : window.messages(source.scope, availability: &availability)
        // Reserve one unloaded index while the beginning is unknown.
        let first = (usesStoredHistory ? stored.before != nil : window.before != nil) ? 1 : 0
        var rows = [Int: CloudIndexedMessage]()
        for (offset, row) in messages.enumerated() {
            let index = first + offset
            rows[index] = CloudIndexedMessage(index: index, msgId: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt)
        }
        var snapshot = TranscriptSnapshot(revision: revision, messageCount: first + messages.count, rows: rows, historyState: nil,
                                  turnOpenings: stored.turnOpening.map { [first: $0] } ?? [:])
        snapshot.availability = availability
        return snapshot
    }
}
