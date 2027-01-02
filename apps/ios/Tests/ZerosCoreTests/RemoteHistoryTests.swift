import Foundation
import Testing
@testable import ZerosCore

enum HistoryFixture {
    static let host = "00000000-0000-4000-8000-000000000001"
    static let workspace = "00000000-0000-4000-8000-000000000002"
    static let chat = "00000000-0000-4000-8000-000000000003"
    static let turn = "00000000-0000-4000-8000-000000000004"

    static func scope(hostID: String = host) throws -> RemoteScope {
        try RemoteScope(hostID: hostID, workspaceID: workspace, chatID: chat, generation: 1)
    }

    static func catalog(_ operations: [String]) -> CloudJSONValue {
        ["operations": .array(operations.map { ["operation": .string($0), "revision": 1, "state": "available"] })]
    }

    static func read(_ name: String) throws -> CloudJSONValue {
        let url = try #require(Bundle.module.url(forResource: "remote-history", withExtension: "json", subdirectory: "Fixtures"))
        let values = try JSONDecoder().decode(CloudJSONValue.self, from: Data(contentsOf: url))
        guard let result = values[name] else { throw RemoteError.invalid }
        return result
    }

    static func cursor(_ letter: String) -> CloudJSONValue { .string(String(repeating: letter, count: 32)) }
    static func notice(_ letter: String) -> CloudJSONValue {
        ["kind": "history", "workspaceId": .string(workspace), "chatId": .string(chat), "cursor": cursor(letter)]
    }

    static func text(_ text: String) -> CloudJSONValue {
        ["kind": "text", "workspaceId": .string(workspace), "chatId": .string(chat), "turnId": .string(turn), "text": .string(text)]
    }
}

private actor Pages {
    var calls = [RemoteCall]()
    var answers: [CloudJSONValue]
    init(_ answers: [CloudJSONValue]) { self.answers = answers }

    func take(_ call: RemoteCall) throws -> RemoteReply {
        calls.append(call)
        guard !answers.isEmpty else { throw RemoteError.invalid }
        return RemoteReply(call, result: answers.removeFirst())
    }
}

private actor Gate {
    var waiting: CheckedContinuation<Void, Never>?
    func wait() async { await withCheckedContinuation { waiting = $0 } }
    func entered() async { while waiting == nil { await Task.yield() } }
    func release() { waiting?.resume(); waiting = nil }
}

private final class TestTime: @unchecked Sendable {
    private let lock = NSLock()
    private var time: Duration = .zero
    var now: Duration { lock.withLock { time } }
    func advance(_ duration: Duration) { lock.withLock { time += duration } }
}

struct RemoteHistoryTests {
    private typealias F = HistoryFixture
    private let names = ["chats.history", "chats.historyChanges", "messages.window"]

    private func source(_ kind: RemoteHostKind, _ pages: Pages, gate: Gate? = nil) throws -> RemoteRequestPolicy {
        try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(kind: kind, catalog: F.catalog(names)), current: { true }) { call in
            let reply = try await pages.take(call)
            if call.params["beforeMsgId"] != nil { await gate?.wait() }
            return reply
        }
    }

    @Test(arguments: [RemoteHostKind.linux, .windows])
    func liveAndStoredUseSequenceEvenForIdenticalText(_ kind: RemoteHostKind) async throws {
        let pages = try Pages(["start", "all"].map(F.read))
        let history = RemoteHistory(try source(kind, pages))
        let first = try await history.newest()
        let id = first.rows[1]?.msgId
        for sequence in 1...2 {
            try await history.receive(F.text("go"), from: F.scope(), sequence: sequence, at: 102)
        }
        await #expect(throws: RemoteError.self) { try await history.receive(F.text("go"), from: F.scope(), sequence: 2, at: 102) }
        let live = try await history.snapshot()
        #expect(live.rows[1]?.msgId == id)
        #expect(fields(live, 1)["text"] == "Looking at the workspace.gogo")
        let read = try await history.newest()
        #expect(fields(read, 1)["text"] == fields(live, 1)["text"])
        #expect(read.rows[1]?.msgId == id)
        #expect(fields(read, 2)["missing"] == 1)
        #expect(fields(read, 3)["toolCallId"] == "a")
        #expect(fields(read, 3)["content"]?.array?.first?["content"]?["text"] == "part")
        #expect(fields(read, 3)["status"] == "completed")
        #expect(read.rows.count == 4)
    }

    @Test func pagingThroughAPartialTurnAndLiveToolUpdates() async throws {
        let pages = try Pages(["tail", "middle", "start"].map(F.read))
        let history = RemoteHistory(try source(.linux, pages))
        _ = try await history.newest()
        _ = try await history.older()
        await #expect(throws: RemoteError.self) { _ = try await history.older() } // overlapping seq
        let calls = await pages.calls
        #expect(calls.map { $0.params["before"] } == [nil, 3, 2])
        let update: CloudJSONValue = ["kind": "update", "workspaceId": .string(F.workspace), "chatId": .string(F.chat),
            "turnId": .string(F.turn), "update": ["sessionUpdate": "tool_call_update", "toolCallId": "a", "content": [], "title": ""]]
        try await history.receive(update, from: F.scope(), sequence: 1, at: 200)
        let rows = try await history.snapshot()
        #expect(fields(rows, 3)["content"] == [])
        #expect(fields(rows, 3)["title"] == "")
        #expect(fields(rows, 3)["toolKind"] == "read")
    }

    @Test func olderPreservesCursorAndChangesUseOrd() async throws {
        let pages = try Pages(["omitted", "older", "running", "changed"].map(F.read))
        let history = RemoteHistory(try source(.mac, pages))
        let first = try await history.newest()
        let opening = try #require(first.turnOpenings[1])
        #expect(ChatTranscriptMessage(opening, index: 0)?.isUser == true)
        #expect(ChatTranscriptMessage(opening, index: 0)?["userTurn"]?.isTrue == true)
        _ = try await history.older()
        try await history.receive(F.notice("c"), from: F.scope(), sequence: 1, at: 0)
        let updated = try await history.snapshot()
        #expect(updated.rows.keys.sorted().compactMap { updated.rows[$0]?.msgId } == ["prompt", "answer", "steer"])
        #expect(fields(updated, 0)["turnId"] == .string(F.turn))
        #expect(fields(updated, 1)["text"] == "answer")
        let calls = await pages.calls
        #expect(calls.map(\.operation) == ["chats.history", "chats.history", "chats.historyChanges", "chats.historyChanges"])
        #expect(calls.map { $0.params["since"] } == [nil, nil, F.cursor("a"), F.cursor("b")])
        #expect(calls[1].params["beforeMsgId"] == "answer")
    }

    @Test func resetDiscardsOutstandingOlderRead() async throws {
        let pages = try Pages(["page", "older", "reset", "omitted"].map(F.read))
        let gate = Gate()
        let history = RemoteHistory(try source(.mac, pages, gate: gate))
        _ = try await history.newest()
        let older = Task { try await history.older() }
        await gate.entered()
        try await history.receive(F.notice("b"), from: F.scope(), sequence: 1, at: 0)
        await gate.release()
        await #expect(throws: RemoteError.self) { _ = try await older.value }
        let snapshot = try await history.snapshot()
        #expect(snapshot.rows.count == 1)
        #expect(snapshot.turnOpenings.count == 1)
    }

    @Test func leadingAndTrailingChangesShareOneTimer() async throws {
        let pages = try Pages(["page", "changed", "reset", "page"].map(F.read))
        let clock = TestTime(), gate = Gate()
        let history = RemoteHistory(try source(.mac, pages), now: { clock.now }, sleep: { duration in
            #expect(duration == .seconds(1))
            await gate.wait()
            clock.advance(duration)
        })
        _ = try await history.newest()
        try await history.receive(F.notice("c"), from: F.scope(), sequence: 1, at: 0)
        let trailing = Task { try await history.receive(F.notice("d"), from: F.scope(), sequence: 2, at: 0) }
        await gate.entered()
        try await history.receive(F.notice("e"), from: F.scope(), sequence: 3, at: 0)
        #expect(await pages.calls.count == 2)
        await gate.release()
        try await trailing.value
        #expect(await pages.calls.count == 4)
    }

    @Test func badOrForeignReadsDoNotAdvance() async throws {
        let wrong: CloudJSONValue = ["chatId": .string(F.turn), "entries": [], "hasOlder": false]
        let extra: CloudJSONValue = ["chatId": .string(F.chat), "entries": [], "hasOlder": false, "other": true]
        let pages = try Pages([wrong, extra, F.read("start")])
        let history = RemoteHistory(try source(.linux, pages))
        for _ in 0..<2 { await #expect(throws: RemoteError.self) { _ = try await history.newest() } }
        _ = try await history.newest()
        await #expect(throws: RemoteError.self) {
            try await history.receive(F.text("go"), from: F.scope(hostID: F.turn), sequence: 1, at: 0)
        }
        let mac = RemoteHistory(try source(.mac, Pages([F.read("older")])))
        await #expect(throws: RemoteError.self) { _ = try await mac.newest() }
    }

    @Test func earlierChunksKeepTheIdentityAlreadyShown() async throws {
        let pages = try Pages(["tail", "middle"].map(F.read))
        let history = RemoteHistory(try source(.windows, pages))
        let before = try await history.newest()
        let after = try await history.older()
        #expect(before.rows[1]?.msgId == after.rows[1]?.msgId)
        #expect(fields(after, 1)["text"] == "Looking at the workspace.gogo")
    }

    @Test func aLateWindowKeepsLiveSuffixAndStaleScopesRefuseDelivery() async throws {
        let pages = try Pages(["start", "start"].map(F.read))
        let gate = Gate()
        let clock = TestTime()
        let policy = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(kind: .linux, catalog: F.catalog(names)),
                                             current: { clock.now == .zero }) { call in
            let reply = try await pages.take(call)
            if await pages.calls.count == 2 { await gate.wait() }
            return reply
        }
        let history = RemoteHistory(policy)
        _ = try await history.newest()
        let delayed = Task { try await history.newest() }
        await gate.entered()
        try await history.receive(F.text("go"), from: F.scope(), sequence: 1, at: 200)
        await gate.release()
        let read = try await delayed.value
        #expect(fields(read, 1)["text"] == "Looking at the workspace.go")
        clock.advance(.seconds(1))
        await #expect(throws: RemoteError.self) { _ = try await history.snapshot() }
        await #expect(throws: RemoteError.self) { _ = try await history.newest() }
        #expect(await pages.calls.count == 2)
    }

    @Test func aLongChangeFeedAndOlderResetRestartAtNewest() async throws {
        let feed: [CloudJSONValue] = (0..<8).map { index in
            ["chatId": .string(F.chat), "more": true, "cursor": F.cursor(String(index)), "rows": [
                ["ord": 2, "msgId": "answer", "createdAt": 100, "message": ["kind": "omitted"]]
            ]]
        }
        let page = try F.read("page")
        let pages = try Pages([page, F.read("reset"), page] + feed + [page])
        let history = RemoteHistory(try source(.mac, pages))
        _ = try await history.newest()
        _ = try await history.older()
        try await history.receive(F.notice("c"), from: F.scope(), sequence: 1, at: 0)
        #expect(await pages.calls.count == 12)
        #expect(await pages.calls.last?.operation == "chats.history")
    }

    @Test func malformedStoredRowsAndWrongBindingFailClosed() async throws {
        let bad: [CloudJSONValue] = [
            ["kind": "tool", "toolCallId": "a", "title": "", "status": "completed", "updatedAt": 1,
             "content": [["type": "diff", "path": "../a", "newText": ""]]],
            ["kind": "text", "role": "agent", "text": "", "extra": true], ["kind": "omitted", "userTurn": false]
        ]
        for message in bad {
            let page: CloudJSONValue = ["chatId": .string(F.chat), "cursor": F.cursor("a"), "hasOlder": false, "rows": [
                ["ord": 1, "msgId": "row", "createdAt": 100, "message": message]
            ]]
            let reader = RemoteHistory(try source(.mac, Pages([page])))
            await #expect(throws: RemoteError.self) { _ = try await reader.newest() }
        }
        let wrong: CloudJSONValue = ["chatId": .string(F.chat), "entries": [], "hasOlder": false,
            "binding": ["generation": 2, "repositoryId": "repo", "workspaceId": .string(F.workspace)]]
        let reader = RemoteHistory(try source(.windows, Pages([wrong])))
        await #expect(throws: RemoteError.self) { _ = try await reader.newest() }
    }

    private func fields(_ snapshot: TranscriptSnapshot, _ index: Int) -> CloudJSONValue {
        guard let row = snapshot.rows[index] else { return .null }
        return (try? JSONDecoder().decode(CloudJSONValue.self, from: Data(row.payload.utf8))) ?? .null
    }
}

extension RemoteHistoryTests {
    @Test func absentAndEmptyStepDetailsRemainDistinct() async throws {
        let page: CloudJSONValue = ["chatId": .string(F.chat), "cursor": F.cursor("a"), "hasOlder": false, "rows": [
            ["msgId": "missing", "ord": 1, "createdAt": 1, "message":
                ["kind": "tool", "toolCallId": "a", "status": "completed", "title": "", "updatedAt": 1]],
            ["msgId": "empty", "ord": 2, "createdAt": 2, "message":
                ["kind": "tool", "toolCallId": "b", "status": "completed", "title": "", "updatedAt": 2,
                 "content": [], "locations": [], "todos": []]],
            ["msgId": "step", "ord": 3, "createdAt": 3, "message": ["kind": "omitted"]]
        ]]
        let snapshot = try await RemoteHistory(source(.mac, Pages([page]))).newest()
        let missing = fields(snapshot, 0), empty = fields(snapshot, 1)
        for name: CloudJSONValue in ["content", "locations", "todos"] {
            #expect(missing["remoteOmittedFields"]?.array?.contains(name) == true)
            #expect(empty["remoteOmittedFields"]?.array?.contains(name) == false)
        }
        #expect(missing["content"] == nil)
        #expect(empty["content"] == [])
        #expect(empty["rawInput"]?["todos"] == [])
        #expect(fields(snapshot, 2)["remoteOmitted"] == true)
    }

    @Test func pagingWhileLiveChangesAreInFlightRetainsBoth() async throws {
        let pages = try Pages(["page", "running", "older", "changed"].map(F.read))
        let gate = Gate()
        let policy = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(kind: .mac, catalog: F.catalog(names)),
                                             current: { true }) { call in
            let answer = try await pages.take(call)
            if call.params["since"] == F.cursor("a") { await gate.wait() }
            return answer
        }
        let history = RemoteHistory(policy)
        _ = try await history.newest()
        let changes = Task { try await history.receive(F.notice("c"), from: F.scope(), sequence: 1, at: 0) }
        await gate.entered()
        let older = try await history.older()
        #expect(older.rows[0]?.msgId == "prompt")
        await gate.release()
        try await changes.value
        let latest = try await history.snapshot()
        #expect(latest.turnOpenings.isEmpty)
        #expect(latest.rows.count == 3)
        #expect(fields(latest, 0)["turnId"] == .string(F.turn))
        #expect(fields(latest, 1)["text"] == "answer")
        #expect(fields(latest, 2)["steeredTurnId"] == "prompt")
    }
}
