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
    private var changing = false
    private var told: String?

    init(_ source: RemoteRequestPolicy,
         now: @escaping @Sendable () -> Duration = { .seconds(ProcessInfo.processInfo.systemUptime) },
         sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.source = source
        self.now = now
        self.sleep = sleep
    }

    private var mac: Bool { source.capabilities.kind == .mac }

    func newest() async throws -> TranscriptSnapshot {
        epoch += 1
        if mac {
            let value = try await read(.history, ["limit": 200])
            try stored.read(value, older: false)
        } else {
            let value = try await read(.window, ["limit": 200])
            try window.read(value, before: nil, scope: source.scope)
        }
        revision += 1
        return try snapshot()
    }

    func older() async throws -> TranscriptSnapshot {
        if mac {
            guard let before = stored.before else { throw RemoteError.unavailable }
            let value = try await read(.history, ["limit": 200, "beforeMsgId": .string(before)])
            guard before == stored.before else { throw RemoteError.stale }
            if try reset(value) { return try await newest() }
            try stored.read(value, older: true)
        } else {
            guard let before = window.before else { throw RemoteError.unavailable }
            let value = try await read(.window, ["limit": 200, "before": .integer(Int64(before))])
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
        try value.fits(256 * 1024)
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
        if mac {
            let event = try value.fields("kind workspaceId chatId cursor")
            guard event["kind"] == "history", stored.cursor != nil else { throw RemoteError.invalid }
            told = try event.cursor("cursor")
            lastSequence = sequence
            try await changed()
        } else {
            guard source.capabilities.offers("messages.window") else { throw RemoteError.unavailable }
            let event = try value.fields("kind workspaceId chatId turnId operationId sender state text stopReason interruption update capability reason")
            let appended = try window.append(event, at: time)
            lastSequence = sequence
            if appended { revision += 1 }
            else { _ = try await newest() }
        }
    }

    private func changed() async throws {
        guard !changing else { return }
        changing = true
        defer { changing = false }
        while let cursor = stored.cursor, let notice = told, notice != cursor {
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
        _ = try await newest()
    }

    func snapshot() throws -> TranscriptSnapshot {
        try source.check()
        let messages = try mac ? stored.messages : window.messages(source.scope)
        // Reserve one unloaded index while the beginning is unknown.
        let first = (mac ? stored.before != nil : window.before != nil) ? 1 : 0
        var rows = [Int: CloudIndexedMessage]()
        for (offset, row) in messages.enumerated() {
            let index = first + offset
            rows[index] = CloudIndexedMessage(index: index, msgId: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt)
        }
        return TranscriptSnapshot(revision: revision, messageCount: first + messages.count, rows: rows, historyState: nil,
                                  turnOpenings: stored.turnOpening.map { [first: $0] } ?? [:])
    }
}
