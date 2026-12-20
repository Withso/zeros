import Foundation
import Testing
@testable import ZerosCore

struct TranscriptReducerTests {
    enum Backend: CaseIterable {
        case memory, grdb

        func makeCache(failingAt revision: Int? = nil) -> any ChatCache {
            let check: @Sendable (Int) throws -> Void = {
                if $0 == revision { throw Fault.afterRows }
            }
            switch self {
            case .memory: return MemoryChatCache(beforePublish: check)
            case .grdb: return GRDBChatCache(inMemoryAfterWritingRows: check)
            }
        }
    }

    enum Fault: Error { case afterRows }

    private let key = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                   workspaceID: "workspace", chatID: "chat")
    private let state = CloudHistoryState(revision: 94, beforeEpoch: "3")

    private func row(_ index: Int, _ id: String, _ payload: String = "text") -> CloudIndexedMessage {
        CloudIndexedMessage(index: index, msgId: id, kind: "text", payload: payload, createdAt: index)
    }

    private func page(_ revision: Int, _ count: Int, _ rows: [CloudIndexedMessage]) -> TranscriptRange {
        let start = rows.first?.index ?? 0
        return TranscriptRange(revision: revision, messageCount: count, indices: start..<(start + rows.count),
                               rows: rows, historyState: state)
    }

    private func seed(_ cache: some ChatCache) async throws {
        let cold = try await cache.read(key)
        let result = try await cache.replaceTail(page(5, 4, [row(0, "a"), row(1, "b")]), replacing: cold, atLeast: 0)
        try #require(result == .committed)
    }

    @Test(arguments: Backend.allCases)
    func frameAndSinceConvergeAfterEachBatchAndReset(_ backend: Backend) async throws {
        let http = backend.makeCache(), stream = backend.makeCache()
        try await seed(http)
        try await seed(stream)
        let edit = row(1, "b", "edited")
        let tail = row(4, "e")
        let deltas: [(Int, CloudMessageDeltaResult)] = [
            (8, .changes(fromRevision: 5, revision: 8, messageCount: 5, rows: [edit, tail], historyState: state)),
            (9, .changes(fromRevision: 8, revision: 9, messageCount: 5, rows: [], historyState: state)),
            (11, .resync(revision: 11, messageCount: 2))
        ]
        for (revision, delta) in deltas {
            let lhs = try await http.read(key)
            let rhs = try await stream.read(key)
            let viaHTTP = try await http.apply(delta, to: lhs)
            let viaFrame = try await stream.receive(revision: revision, baseRevision: rhs.snapshot?.revision,
                                                    delta: delta, at: rhs)
            #expect(viaFrame == viaHTTP)
            if revision == 11 {
                try #require(viaHTTP == .readTail(atLeast: 11, messageCount: 2))
                #expect(try await http.read(key).snapshot == lhs.snapshot)
                #expect(try await stream.read(key).snapshot == rhs.snapshot)
                let reset = page(12, 2, [row(0, "e"), row(1, "new")])
                #expect(try await http.replaceTail(reset, replacing: lhs, atLeast: revision) == .committed)
                #expect(try await stream.replaceTail(reset, replacing: rhs, atLeast: revision) == .committed)
                let installed = try #require(try await stream.read(key).snapshot)
                #expect(installed.rows == [0: row(0, "e"), 1: row(1, "new")])
                #expect(installed.revision == 12 && installed.messageCount == 2)
            } else {
                try #require(viaHTTP == .committed)
                let installed = try #require(try await stream.read(key).snapshot)
                #expect(installed.rows == [0: row(0, "a"), 1: edit, 4: tail])
                #expect(installed.messageCount == 5 && installed.revision == revision)
                #expect(installed.historyState == state)
            }
            #expect(try await http.read(key).snapshot == stream.read(key).snapshot)
        }
    }

    @Test(arguments: Backend.allCases)
    func duplicateOutOfOrderNoticeAndGap(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let base = try await cache.read(key)
        let gap = CloudMessageDeltaResult.changes(fromRevision: 3, revision: 7, messageCount: 7,
                                                  rows: [row(6, "g")], historyState: nil)
        for revision in [4, 5] {
            #expect(try await cache.receive(revision: revision, baseRevision: 3, delta: gap, at: base) == .ignored)
        }
        #expect(try await cache.receive(revision: 7, baseRevision: nil, delta: nil, at: base) == .readSince(5))
        #expect(try await cache.receive(revision: 7, baseRevision: 3, delta: gap, at: base) == .readSince(5))
        #expect(try await cache.receive(revision: 7, baseRevision: 5, delta: gap, at: base) == .readSince(5))
        #expect(try await cache.receive(revision: 7, baseRevision: nil, delta: gap, at: base) == .readSince(5))
        let unbasedReset = CloudMessageDeltaResult.resync(revision: 7, messageCount: 0)
        #expect(try await cache.receive(revision: 7, baseRevision: nil, delta: unbasedReset, at: base) == .readSince(5))
        #expect(try await cache.read(key).snapshot == base.snapshot)
        let catchUp = CloudMessageDeltaResult.changes(fromRevision: 5, revision: 7, messageCount: 7,
                                                      rows: [row(6, "g")], historyState: nil)
        #expect(try await cache.apply(catchUp, to: base) == .committed)
        let current = try await cache.read(key)
        #expect(try await cache.receive(revision: 7, baseRevision: 5, delta: catchUp, at: current) == .ignored)
    }

    @Test(arguments: Backend.allCases)
    func conflictingIndicesAndIDsNeedRangesRatherThanInventingADeletion(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let base = try await cache.read(key)
        for rows in [[row(0, "replacement")], [row(2, "a")], [row(2, "c"), row(2, "d")], [row(4, "e")]] {
            let broken = CloudMessageDeltaResult.changes(fromRevision: 5, revision: 6, messageCount: 4,
                                                        rows: rows, historyState: nil)
            #expect(try await cache.apply(broken, to: base) == .readTail(atLeast: 6, messageCount: 4))
            #expect(try await cache.read(key).snapshot == base.snapshot)
        }
    }

    private static let noSince: @Sendable (Int) async throws -> CloudMessageDeltaResult = { _ in
        Issue.record("Unexpected since request")
        throw CancellationError()
    }

    @Test(arguments: Backend.allCases)
    func baselineAndScrollUseOneLargeRangePerPage(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        let cold = try await cache.read(key)
        let count = 1_205
        let opening = CloudMessageRow(msgId: "question", kind: "text", payload: "outside page", createdAt: 0)
        let tail = TranscriptRange(revision: 5, messageCount: count, indices: 705..<count,
                                   rows: (705..<count).map { row($0, String($0)) }, historyState: state,
                                   turnOpening: opening)
        let started = try await cache.loadTail(messageCount: count, replacing: cold, atLeast: 5) { request in
            #expect(request == .range(chatId: "chat", fromIndex: 705, toIndex: count))
            return tail
        }
        try #require(started == .committed)
        let baseline = try await cache.read(key)
        #expect(baseline.snapshot?.rows.count == 500)
        #expect(baseline.snapshot?.turnOpenings[705] == opening)
        for indices in [205..<705, 0..<205] {
            let held = try await cache.read(key)
            #expect(held.nextRangeRequest == .range(chatId: "chat", fromIndex: indices.lowerBound,
                                                    toIndex: indices.upperBound))
            let older = page(5, count, indices.map { row($0, String($0)) })
            try #require(try await cache.merge(older, into: held, since: Self.noSince) == .committed)
        }
        let full = try await cache.read(key)
        #expect(full.nextRangeRequest == nil)
        #expect(full.snapshot?.messageCount == count && full.snapshot?.rows.count == count)
    }

    @Test(arguments: Backend.allCases)
    func emptyTailProbeCanDiscoverAppendsSinceTheList(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        let cold = try await cache.read(key)
        let tail = page(6, 3, [])
        let effect = try await cache.loadTail(messageCount: 0, replacing: cold, atLeast: 5) { request in
            #expect(request == .range(chatId: "chat", fromIndex: 0, toIndex: 0))
            return tail
        }
        #expect(effect == .committed)
        let current = try await cache.read(key)
        #expect(current.nextRangeRequest == .range(chatId: "chat", fromIndex: 0, toIndex: 3))
    }

    @Test(arguments: Backend.allCases)
    func shrinkingCountClampsTailBoundsButAWrongPageCannotReplaceIt(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        let cold = try await cache.read(key)
        let clamped = TranscriptRange(revision: 8, messageCount: 7, indices: 7..<7, rows: [], historyState: state)
        let baseline = try await cache.loadTail(messageCount: 800, replacing: cold, atLeast: 8) { request in
            #expect(request == .range(chatId: "chat", fromIndex: 300, toIndex: 800))
            return clamped
        }
        try #require(baseline == .committed)
        let held = try await cache.read(key)
        #expect(held.nextRangeRequest == .range(chatId: "chat", fromIndex: 0, toIndex: 7))
        let wrong = page(9, 7, [row(2, "wrong-page")])
        #expect(try await cache.loadTail(messageCount: 7, replacing: held, atLeast: 9) { _ in wrong }
                == .readTail(atLeast: 9, messageCount: 7))
        #expect(try await cache.read(key).snapshot == held.snapshot)
    }

    @Test(arguments: Backend.allCases)
    func streamingPageReconcilesEditsBeforeMerging(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let held = try await cache.read(key)
        let older = page(8, 5, [row(2, "c"), row(3, "d")])
        let edit = row(1, "b", "streamed")
        let append = row(4, "e")
        let delta = CloudMessageDeltaResult.changes(fromRevision: 5, revision: 8, messageCount: 5,
                                                    rows: [edit, append], historyState: state)
        let effect = try await cache.merge(older, into: held) { revision async throws -> CloudMessageDeltaResult in
            #expect(revision == 5)
            let beforeSince = try await cache.read(held.key)
            #expect(beforeSince.snapshot == held.snapshot)
            return delta
        }
        try #require(effect == .committed)
        let updated = try #require(try await cache.read(key).snapshot)
        #expect(updated.rows == [0: row(0, "a"), 1: edit, 2: row(2, "c"), 3: row(3, "d"), 4: append])
        #expect(updated.revision == 8 && updated.messageCount == 5)
    }

    @Test(arguments: Backend.allCases)
    func sinceOvertakesPageOrRequiresReset(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let held = try await cache.read(key)
        let older = page(6, 4, [row(2, "stale")])
        #expect(try await cache.merge(older, into: held) { _ in .resync(revision: 7, messageCount: 1) }
                == .readTail(atLeast: 7, messageCount: 1))
        #expect(try await cache.read(key).snapshot == held.snapshot)
        let latest = row(2, "latest")
        #expect(try await cache.merge(older, into: held) { _ in
            .changes(fromRevision: 5, revision: 7, messageCount: 4, rows: [latest], historyState: nil)
        } == .ignored)
        let current = try await cache.read(key)
        #expect(current.snapshot?.rows[2] == latest && current.snapshot?.revision == 7)
        #expect(current.nextRangeRequest == .range(chatId: "chat", fromIndex: 3, toIndex: 4))
    }

    @Test(arguments: Backend.allCases)
    func conflictingPagesNeverOverwriteHeldRows(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let held = try await cache.read(key)
        #expect(try await cache.merge(page(4, 4, [row(2, "old")]), into: held, since: Self.noSince) == .ignored)
        for bad in [page(5, 5, [row(2, "c")]), page(5, 4, [row(1, "b", "conflict")]),
                    page(5, 4, [row(2, "b")]), page(5, 4, [row(2, "c"), row(2, "d")])] {
            #expect(try await cache.merge(bad, into: held, since: Self.noSince) == .readTail(atLeast: 5, messageCount: 4))
            #expect(try await cache.read(key).snapshot == held.snapshot)
        }
        let overlapping = page(5, 4, [row(1, "b"), row(2, "c")])
        #expect(try await cache.merge(overlapping, into: held, since: Self.noSince) == .committed)
        #expect(try await cache.read(key).snapshot?.rows == [0: row(0, "a"), 1: row(1, "b"), 2: row(2, "c")])
    }

    @Test(arguments: Backend.allCases)
    func purgeDuringRangeCatchUpCannotReviveTheChat(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let held = try await cache.read(key)
        let older = page(8, 4, [row(2, "c")])
        let effect = try await cache.merge(older, into: held) { _ in
            try await cache.purge(held.key.workspace)
            return .changes(fromRevision: 5, revision: 8, messageCount: 4, rows: [], historyState: nil)
        }
        #expect(effect == .invalidated)
        await #expect(throws: ChatCacheError.workspacePurged) { try await cache.read(key) }
        try await cache.activate(key.workspace)
        #expect(try await cache.read(key).snapshot == nil)
    }

    @Test(arguments: Backend.allCases)
    func pagesRequestedTogetherFillBothGapsAtTheSameRevision(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let base = try await cache.read(key)
        for index in [2, 3] {
            let older = page(5, 4, [row(index, String(index))])
            #expect(try await cache.merge(older, into: base, since: Self.noSince) == .committed)
        }
        #expect(try await cache.read(key).snapshot?.rows.count == 4)
    }

    @Test(arguments: Backend.allCases)
    func injectedFailureCannotPartiallyAdvance(_ backend: Backend) async throws {
        let cache = backend.makeCache(failingAt: 7)
        try await seed(cache)
        let base = try await cache.read(key)
        let delta = CloudMessageDeltaResult.changes(fromRevision: 5, revision: 7, messageCount: 5,
                                                   rows: [row(4, "e")], historyState: nil)
        await #expect(throws: Fault.afterRows) { try await cache.apply(delta, to: base) }
        #expect(try await cache.read(key).snapshot == base.snapshot)
    }

    @Test(arguments: Backend.allCases)
    func competingCommitReconcilesFromTheWinner(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let base = try await cache.read(key)
        let delta = CloudMessageDeltaResult.changes(fromRevision: 5, revision: 7, messageCount: 5,
                                                   rows: [row(4, "e")], historyState: nil)
        #expect(try await cache.apply(delta, to: base) == .committed)
        let winner = try await cache.read(key)
        let competing = CloudMessageDeltaResult.changes(fromRevision: 5, revision: 8, messageCount: 9,
                                                       rows: [row(8, "i")], historyState: nil)
        #expect(try await cache.apply(competing, to: base) == .readSince(7))
        #expect(try await cache.read(key).snapshot == winner.snapshot)
        #expect(try await cache.apply(delta, to: winner) == .ignored)
    }

    @Test(arguments: Backend.allCases)
    func sameRevisionRangeRacePreservesTheWinningRows(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let base = try await cache.read(key)
        let winner = page(5, 4, [row(3, "d")])
        try #require(try await cache.replaceTail(winner, replacing: base, atLeast: 5) == .committed)
        let stale = page(6, 4, [row(2, "c")])
        #expect(try await cache.replaceTail(stale, replacing: base, atLeast: 5) == .readSince(5))
        #expect(try await cache.read(key).snapshot?.rows == [3: row(3, "d")])
    }

    @Test(arguments: Backend.allCases)
    func olderRangesCannotRollBackHeldRevisionEvenWithALowRequestedFloor(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        let cold = try await cache.read(key)
        try #require(try await cache.replaceTail(page(10, 1, [row(0, "current")]), replacing: cold, atLeast: 0) == .committed)
        let held = try await cache.read(key)
        let stale = page(8, 1, [row(0, "stale")])
        #expect(try await cache.replaceTail(stale, replacing: held, atLeast: 0) == .readTail(atLeast: 10, messageCount: 1))
        #expect(try await cache.read(key).snapshot == held.snapshot)
    }

    @Test(arguments: Backend.allCases)
    func inconsistentRangesNeverReplaceConfirmedHistory(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let held = try await cache.read(key)
        let broken = page(6, 2, [row(2, "c")])
        #expect(try await cache.replaceTail(broken, replacing: held, atLeast: 6) == .readTail(atLeast: 6, messageCount: 4))
        #expect(try await cache.replaceTail(page(5, 0, []), replacing: held, atLeast: 6) == .readTail(atLeast: 6, messageCount: 4))
        #expect(try await cache.read(key).snapshot == held.snapshot)
        #expect(try await cache.replaceTail(page(8, 0, []), replacing: held, atLeast: 6) == .committed)
        let empty = try #require(try await cache.read(key).snapshot)
        #expect(empty.rows.isEmpty && empty.revision == 8 && empty.messageCount == 0)
    }

    @Test(arguments: Backend.allCases)
    func purgeFencesEvenALateColdReadAndKeepsOtherAccounts(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let other = ChatCacheKey(environment: "alpha", accountID: "other", organizationID: "org",
                                 workspaceID: "workspace", chatID: "chat")
        let otherCold = try await cache.read(other)
        let tail = page(5, 1, [row(0, "private")])
        #expect(try await cache.replaceTail(tail, replacing: otherCold, atLeast: 0) == .committed)
        let before = try await cache.read(key)
        try await cache.purge(key.workspace)
        #expect(try await cache.replaceTail(tail, replacing: before, atLeast: 5) == .invalidated)
        // Until access is confirmed again, not even a cold read reopens the workspace.
        await #expect(throws: ChatCacheError.workspacePurged) { try await cache.read(key) }
        try await cache.activate(key.workspace)
        let cold = try await cache.read(key)
        #expect(cold.snapshot == nil)
        try await cache.purge(key.workspace.account)
        #expect(try await cache.replaceTail(tail, replacing: cold, atLeast: 0) == .invalidated)
        await #expect(throws: ChatCacheError.accountPurged) { try await cache.read(key) }
        await #expect(throws: ChatCacheError.accountPurged) { try await cache.purge(key.workspace) }
        #expect(try await cache.read(other).snapshot?.rows == [0: row(0, "private")])
        try await cache.activate(key.workspace.account)
        let fresh = try await cache.read(key)
        #expect(fresh.snapshot == nil)
        #expect(try await cache.replaceTail(tail, replacing: cold, atLeast: 0) == .invalidated)
        #expect(try await cache.replaceTail(tail, replacing: fresh, atLeast: 0) == .committed)
    }
}
