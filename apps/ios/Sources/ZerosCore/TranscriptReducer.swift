public extension ChatCache {
    func receive(revision: Int, baseRevision: Int?, delta: CloudMessageDeltaResult?,
                 at base: ChatCacheRead) async throws -> TranscriptEffect {
        guard let held = base.snapshot?.revision else { return .readTail(atLeast: 0, messageCount: nil) }
        guard revision > held else { return .ignored }
        guard let delta, delta.revision == revision else { return .readSince(held) }
        // Changes carry their own base. A reset does not, so its delivery base must be known.
        if let baseRevision {
            guard baseRevision == held else { return .readSince(held) }
        } else if case .resync = delta {
            return .readSince(held)
        }
        return try await apply(delta, to: base)
    }

    func apply(_ delta: CloudMessageDeltaResult, to base: ChatCacheRead) async throws -> TranscriptEffect {
        guard let old = base.snapshot else { return .readTail(atLeast: 0, messageCount: nil) }
        switch delta {
        case let .resync(revision, count):
            return .readTail(atLeast: max(old.revision, revision),
                             messageCount: revision >= old.revision ? count : old.messageCount)
        case let .changes(from, revision, count, changes, state):
            guard revision > old.revision else { return .ignored }
            guard from == old.revision else { return .readSince(old.revision) }
            // Deletions and index shifts require authoritative ranges, not inferred tombstones.
            let reread = TranscriptEffect.readTail(atLeast: revision, messageCount: count)
            guard count >= old.messageCount else { return reread }
            var rows = old.rows
            var ids = Set(old.rows.values.map(\.msgId))
            var edited = Set<Int>()
            for row in changes {
                guard row.index >= 0, row.index < count, edited.insert(row.index).inserted else { return reread }
                if let previous = rows[row.index] {
                    guard previous.msgId == row.msgId else { return reread }
                } else {
                    guard ids.insert(row.msgId).inserted else { return reread }
                }
                rows[row.index] = row
            }
            // An earlier edit can change which user message opens a cached page.
            let openings = edited.min().map { first in
                old.turnOpenings.filter { $0.key < first }
            } ?? old.turnOpenings
            let next = TranscriptSnapshot(revision: revision, messageCount: count, rows: rows, historyState: state,
                                          turnOpenings: openings)
            return try await publish(next, replacing: base)
        }
    }

    func loadTail(messageCount: Int, replacing base: ChatCacheRead, atLeast minimumRevision: Int,
                  fetch: @Sendable (CloudHistoryRequest) async throws -> TranscriptRange) async throws -> TranscriptEffect {
        let indices = CloudHistoryRequest.tailIndices(messageCount: messageCount)
        let tail = try await fetch(.range(chatId: base.key.chatID, fromIndex: indices.lowerBound, toIndex: indices.upperBound))
        // The server clamps both ends to the count at read time, not the earlier list count.
        guard tail.fromIndex == min(indices.lowerBound, tail.messageCount),
              tail.toIndex == min(indices.upperBound, tail.messageCount) else {
            return .readTail(atLeast: max(minimumRevision, base.snapshot?.revision ?? 0), messageCount: messageCount)
        }
        return try await replaceTail(tail, replacing: base, atLeast: minimumRevision)
    }

    internal func replaceTail(_ tail: TranscriptRange, replacing base: ChatCacheRead,
                              atLeast minimumRevision: Int) async throws -> TranscriptEffect {
        let floor = max(minimumRevision, base.snapshot?.revision ?? 0)
        guard tail.revision >= floor, let next = tail.snapshot(mergingInto: nil) else {
            return .readTail(atLeast: floor, messageCount: base.snapshot?.messageCount)
        }
        return try await publish(next, replacing: base)
    }

    func merge(_ page: TranscriptRange, into base: ChatCacheRead,
               since: @Sendable (Int) async throws -> CloudMessageDeltaResult) async throws -> TranscriptEffect {
        guard let held = base.snapshot else { return .readTail(atLeast: 0, messageCount: nil) }
        var current = base
        if page.revision > held.revision {
            let delta = try await since(held.revision)
            let effect = try await apply(delta, to: base)
            guard effect == .committed else {
                return effect == .ignored ? .readSince(held.revision) : effect
            }
            current = try await read(base.key)
            guard current.generation == base.generation else { return .invalidated }
        }
        // A sibling page can fill different holes without moving the server cursor.
        // Re-stage once against its winning snapshot, without another HTTP request.
        var retried = false
        while true {
            guard let snapshot = current.snapshot else { return .invalidated }
            guard page.revision >= snapshot.revision else { return .ignored }
            guard page.revision == snapshot.revision else { return .readSince(snapshot.revision) }
            guard page.messageCount == snapshot.messageCount, page.historyState == snapshot.historyState,
                  let next = page.snapshot(mergingInto: snapshot) else {
                return .readTail(atLeast: snapshot.revision, messageCount: snapshot.messageCount)
            }
            let effect = try await publish(next, replacing: current)
            guard !retried, effect == .readSince(page.revision) else { return effect }
            retried = true
            current = try await read(base.key)
            guard current.generation == base.generation else { return .invalidated }
        }
    }

    private func publish(_ next: TranscriptSnapshot, replacing base: ChatCacheRead) async throws -> TranscriptEffect {
        switch try await commit(next, replacing: base) {
        case .committed: .committed
        case let .conflict(heldRevision): .readSince(heldRevision)
        case .invalidated: .invalidated
        }
    }
}

private extension TranscriptRange {
    func snapshot(mergingInto old: TranscriptSnapshot?) -> TranscriptSnapshot? {
        guard fromIndex >= 0, fromIndex <= toIndex, toIndex <= messageCount,
              rows.count == toIndex - fromIndex, rows.count <= CloudHistoryRequest.rangeLimit,
              !rows.isEmpty || turnOpening == nil else { return nil }
        var loaded = old?.rows ?? [:]
        var ids = Set(loaded.values.map(\.msgId))
        for (index, row) in zip(fromIndex..<toIndex, rows) {
            guard row.index == index else { return nil }
            if let previous = loaded[index] {
                guard previous == row else { return nil }
            } else {
                guard ids.insert(row.msgId).inserted else { return nil }
                loaded[index] = row
            }
        }
        var openings = old?.turnOpenings ?? [:]
        if !rows.isEmpty { openings[fromIndex] = turnOpening }
        return TranscriptSnapshot(revision: revision, messageCount: messageCount, rows: loaded,
                                  historyState: historyState, turnOpenings: openings)
    }
}

private extension CloudMessageDeltaResult {
    var revision: Int {
        switch self {
        case let .changes(_, revision, _, _, _), let .resync(revision, _): revision
        }
    }
}
