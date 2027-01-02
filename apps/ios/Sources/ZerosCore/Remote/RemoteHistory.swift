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
    private var changing: Int?
    private var waiting: [(RemoteFields, Int)]?
    private var told: String?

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
            try await refreshStored(limit: limit)
            try await changed()
        } else {
            if waiting != nil { try await catchUp(deferred: false, limit: limit) }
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
        if usesStoredHistory {
            if value["kind"] == "text", value["text"] == "" {
                _ = try value.fields("kind workspaceId chatId turnId text").id("turnId")
                lastSequence = sequence
                return
            }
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
            let appended = try window.append(event, at: time)
            lastSequence = sequence
            if appended { revision += 1 }
            else { try await catchUp(deferred: event["kind"] == "deferred") }
        }
    }

    private func catchUp(deferred: Bool, limit: Int = 200) async throws {
        let prior = window.lastSequence
        for attempt in 0..<3 {
            let owner = epoch + 1
            waiting = []
            defer { if epoch == owner { waiting = nil } }
            try await refreshWindow(limit)
            guard let events = waiting, !events.isEmpty else { return }
            // A deferred batch occupies at least one slot. If more arrived, only
            // another authoritative read can tell which identical chunks overlap.
            if attempt == 0, deferred, window.lastSequence == prior + 1 {
                var next = window
                if try events.allSatisfy({ try next.append($0.0, at: $0.1) }) {
                    window = next
                    revision += 1
                    return
                }
            }
        }
        throw RemoteError.stale
    }

    private func changed() async throws {
        guard !refreshing, changing != epoch else { return }
        let owner = epoch
        changing = owner
        defer { if changing == owner { changing = nil } }
        while !refreshing, let cursor = stored.cursor, let notice = told {
            guard notice != cursor else {
                told = nil
                return
            }
            if let deadline = nextChange, deadline > now() {
                let started = epoch
                try await sleep(deadline - now())
                guard epoch == started else { throw RemoteError.stale }
                continue
            }
            told = nil
            nextChange = now() + .seconds(1)
            try await changes()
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
