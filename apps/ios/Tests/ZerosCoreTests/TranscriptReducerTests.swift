import Foundation
import Testing
@testable import ZerosCore

struct TranscriptReducerTests {
    enum Backend: CaseIterable {
        case memory

        func makeCache() -> any ChatCache {
            switch self {
            case .memory: MemoryChatCache()
            }
        }
    }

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
        let result = try await cache.replaceRanges([page(5, 4, [row(0, "a"), row(1, "b")])], replacing: cold, atLeast: 0)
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
                try #require(viaHTTP == .readRanges(atLeast: 11))
                #expect(try await http.read(key).snapshot == lhs.snapshot)
                #expect(try await stream.read(key).snapshot == rhs.snapshot)
                let reset = [page(12, 2, [row(0, "e")]), page(12, 2, [row(1, "new")])]
                #expect(try await http.replaceRanges(reset, replacing: lhs, atLeast: revision) == .committed)
                #expect(try await stream.replaceRanges(reset, replacing: rhs, atLeast: revision) == .committed)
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
            #expect(try await cache.apply(broken, to: base) == .readRanges(atLeast: 6))
            #expect(try await cache.read(key).snapshot == base.snapshot)
        }
    }

    @Test func injectedFailureCannotPartiallyAdvance() async throws {
        let cache = MemoryChatCache()
        try await seed(cache)
        let base = await cache.read(key)
        let delta = CloudMessageDeltaResult.changes(fromRevision: 5, revision: 7, messageCount: 5,
                                                   rows: [row(4, "e")], historyState: nil)
        await cache.failNextCommit()
        await #expect(throws: MemoryChatCache.Failure.self) { try await cache.apply(delta, to: base) }
        #expect(await cache.read(key).snapshot == base.snapshot)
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
    func olderRangesCannotRollBackHeldRevisionEvenWithALowRequestedFloor(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        let cold = try await cache.read(key)
        try #require(try await cache.replaceRanges([page(10, 1, [row(0, "current")])], replacing: cold, atLeast: 0) == .committed)
        let held = try await cache.read(key)
        let stale = [page(8, 1, [row(0, "stale")])]
        #expect(try await cache.replaceRanges(stale, replacing: held, atLeast: 0) == .readRanges(atLeast: 10))
        #expect(try await cache.read(key).snapshot == held.snapshot)
    }

    @Test(arguments: Backend.allCases)
    func inconsistentRangesNeverReplaceConfirmedHistory(_ backend: Backend) async throws {
        let cache = backend.makeCache()
        try await seed(cache)
        let held = try await cache.read(key)
        let mixed = [page(6, 2, [row(0, "c")]), page(7, 2, [row(1, "d")])]
        #expect(try await cache.replaceRanges(mixed, replacing: held, atLeast: 6) == .readRanges(atLeast: 6))
        #expect(try await cache.replaceRanges([page(5, 0, [])], replacing: held, atLeast: 6) == .readRanges(atLeast: 6))
        #expect(try await cache.read(key).snapshot == held.snapshot)
        #expect(try await cache.replaceRanges([page(8, 0, [])], replacing: held, atLeast: 6) == .committed)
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
        let pages = [page(5, 1, [row(0, "private")])]
        #expect(try await cache.replaceRanges(pages, replacing: otherCold, atLeast: 0) == .committed)
        let before = try await cache.read(key)
        try await cache.purge(key.workspace)
        #expect(try await cache.replaceRanges(pages, replacing: before, atLeast: 5) == .invalidated)
        let cold = try await cache.read(key)
        #expect(cold.snapshot == nil)
        try await cache.purge(key.workspace.account)
        #expect(try await cache.replaceRanges(pages, replacing: cold, atLeast: 0) == .invalidated)
        #expect(try await cache.read(key).snapshot == nil)
        #expect(try await cache.read(other).snapshot?.rows == [0: row(0, "private")])
    }
}
