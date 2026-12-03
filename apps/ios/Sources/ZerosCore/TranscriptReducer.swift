/// Local staging data, not a transport contract.
public struct TranscriptRange: Sendable {
    public let revision: Int
    public let messageCount: Int
    public let indices: Range<Int>
    public let rows: [CloudIndexedMessage]
    public let historyState: CloudHistoryState?

    public init(revision: Int, messageCount: Int, indices: Range<Int>, rows: [CloudIndexedMessage],
                historyState: CloudHistoryState?) {
        self.revision = revision
        self.messageCount = messageCount
        self.indices = indices
        self.rows = rows
        self.historyState = historyState
    }
}

public extension ChatCache {
    func receive(revision: Int, baseRevision: Int?, delta: CloudMessageDeltaResult?,
                 at base: ChatCacheRead) async throws -> TranscriptEffect {
        guard let held = base.snapshot?.revision else { return .readRanges(atLeast: 0) }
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
        guard let old = base.snapshot else { return .readRanges(atLeast: 0) }
        switch delta {
        case let .resync(revision, _):
            return .readRanges(atLeast: max(old.revision, revision))
        case let .changes(from, revision, count, changes, state):
            guard revision > old.revision else { return .ignored }
            guard from == old.revision else { return .readSince(old.revision) }
            // Deletions and index shifts require authoritative ranges, not inferred tombstones.
            let reread = TranscriptEffect.readRanges(atLeast: revision)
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
            let next = TranscriptSnapshot(revision: revision, messageCount: count, rows: rows, historyState: state)
            return try await publish(next, replacing: base)
        }
    }

    func replaceRanges(_ ranges: [TranscriptRange], replacing base: ChatCacheRead,
                       atLeast minimumRevision: Int) async throws -> TranscriptEffect {
        let floor = max(minimumRevision, base.snapshot?.revision ?? 0)
        let reread = TranscriptEffect.readRanges(atLeast: floor)
        guard let first = ranges.first, first.revision >= floor, first.messageCount >= 0 else { return reread }
        var rows = [Int: CloudIndexedMessage]()
        var ids = Set<String>()
        for range in ranges {
            guard range.revision == first.revision, range.messageCount == first.messageCount,
                  range.historyState == first.historyState, range.indices.lowerBound >= 0,
                  range.indices.upperBound <= first.messageCount, range.rows.count == range.indices.count
            else { return reread }
            for (index, row) in zip(range.indices, range.rows) {
                guard row.index == index else { return reread }
                if let previous = rows[index] {
                    guard previous == row else { return reread }
                } else {
                    guard ids.insert(row.msgId).inserted else { return reread }
                    rows[index] = row
                }
            }
        }
        let next = TranscriptSnapshot(revision: first.revision, messageCount: first.messageCount,
                                      rows: rows, historyState: first.historyState)
        return try await publish(next, replacing: base)
    }

    private func publish(_ next: TranscriptSnapshot, replacing base: ChatCacheRead) async throws -> TranscriptEffect {
        switch try await commit(next, replacing: base) {
        case .committed: .committed
        case let .conflict(heldRevision): .readSince(heldRevision)
        case .invalidated: .invalidated
        }
    }
}

private extension CloudMessageDeltaResult {
    var revision: Int {
        switch self {
        case let .changes(_, revision, _, _, _), let .resync(revision, _): revision
        }
    }
}
