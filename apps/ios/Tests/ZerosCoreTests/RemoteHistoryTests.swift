import Foundation
import Testing
@testable import ZerosCore

/// Only recordings differ by computer. The app reads what each one offers and never asks which it is.
enum RemoteHostKind: Sendable { case linux, windows, mac }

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
        let answer = answers.removeFirst()
        guard answer != "refused" else {
            return RemoteReply(scope: call.scope, lane: call.lane, frame: ["type": "result", "id": .string(call.id),
                "result": ["ok": false, "reason": "directory-expired"]])
        }
        return RemoteReply(call, result: answer)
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

extension RemoteHistory {
    func receive(_ value: CloudJSONValue, from scope: RemoteScope, sequence: Int, at time: Int) async throws {
        if try take(value, from: scope, sequence: sequence, at: time) { try await follow() }
    }
}

struct RemoteHistoryTests {
    private typealias F = HistoryFixture
    private func names(_ kind: RemoteHostKind) -> [String] {
        kind == .mac ? ["chats.history", "chats.historyChanges"] : ["messages.window"]
    }

    private func source(_ kind: RemoteHostKind, _ pages: Pages, gate: Gate? = nil) throws -> RemoteRequestPolicy {
        try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(names(kind)), accepted: ["operation-catalog", "authority"]), current: { true }) { call in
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
        await #expect(throws: RemoteError.invalid) { _ = try await history.newest() } // overlapping seq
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
        let pages = try Pages([F.read("tail"), "refused", F.read("middle")])
        let history = RemoteHistory(try source(.windows, pages))
        await #expect(throws: RemoteError.directoryExpired) { _ = try await history.newest() }
        let before = try await history.snapshot()
        let after = try await history.older()
        #expect(before.rows[1]?.msgId == after.rows[1]?.msgId)
        #expect(fields(after, 1)["text"] == "Looking at the workspace.gogo")
    }

    @Test func aLateWindowKeepsLiveSuffixAndStaleScopesRefuseDelivery() async throws {
        let pages = try Pages(["start", "start"].map(F.read))
        let gate = Gate()
        let clock = TestTime()
        let policy = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(names(.linux)), accepted: ["operation-catalog", "authority"]),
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
        let policy = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(names(.mac)), accepted: ["operation-catalog", "authority"]),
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

extension RemoteHistoryTests {
    private func suspended(_ kind: RemoteHostKind, _ pages: Pages, call number: Int, gate: Gate,
                           clock: TestTime = TestTime()) throws -> RemoteHistory {
        let policy = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(names(kind)), accepted: ["operation-catalog", "authority"]),
                                             current: { true }) { call in
            let reply = try await pages.take(call)
            if await pages.calls.count == number { await gate.wait() }
            return reply
        }
        return RemoteHistory(policy, now: { clock.now }, sleep: { clock.advance($0) })
    }

    private func window(_ parts: [String]) -> CloudJSONValue {
        let entries: [CloudJSONValue] = parts.enumerated().map { index, text in
            ["seq": .integer(Int64(index + 1)), "kind": "text", "turnId": .string(F.turn),
             "recordedAt": 100, "text": .string(text)]
        }
        return ["chatId": .string(F.chat), "entries": .array(entries), "hasOlder": false]
    }

    @Test(arguments: [false, true])
    func deferredReadOrdersIdenticalChunks(included: Bool) async throws {
        let gate = Gate()
        let full = window(["go", "go", "go"])
        let pages = Pages([window(["go"]), included ? full : window(["go", "go"]), full, full])
        let history = try suspended(.windows, pages, call: 2, gate: gate)
        let first = try await history.newest()
        let marker: CloudJSONValue = ["kind": "deferred", "workspaceId": .string(F.workspace),
                                      "chatId": .string(F.chat), "turnId": .string(F.turn)]
        let read = Task { try await history.receive(marker, from: F.scope(), sequence: 1, at: 101) }
        await gate.entered()
        try await history.receive(F.text("go"), from: F.scope(), sequence: 2, at: 102)
        await gate.release()
        try await read.value
        let live = try await history.snapshot()
        #expect(fields(live, 0)["text"] == "gogogo")
        #expect(live.rows[0]?.msgId == first.rows[0]?.msgId)
        let saved = try await history.newest()
        #expect(fields(saved, 0)["text"] == "gogogo")
    }

    private func row(_ ord: Int, _ text: String, user: Bool = false) -> CloudJSONValue {
        ["ord": .integer(Int64(ord)), "msgId": .string("m\(ord)"), "createdAt": 1,
         "message": ["kind": "text", "role": user ? "user" : "agent", "text": .string(text)]]
    }

    private func page(_ rows: [CloudJSONValue], cursor: String? = nil, older: Bool = false,
                      opening: CloudJSONValue? = nil) -> CloudJSONValue {
        var result: RemoteFields = ["chatId": .string(F.chat), "rows": .array(rows), "hasOlder": .bool(older)]
        result["cursor"] = cursor.map(F.cursor)
        result["turnOpening"] = opening
        return .object(result)
    }

    private func changes(_ rows: [CloudJSONValue], cursor: String = "b") -> CloudJSONValue {
        ["chatId": .string(F.chat), "cursor": F.cursor(cursor), "rows": .array(rows), "more": false]
    }

    @Test(arguments: ["first", "refresh", "reset"])
    func noticeDuringNewestIsDrainedAfterInstallation(_ stage: String) async throws {
        let gate = Gate(), clock = TestTime()
        let initial = page([row(10, "old")], cursor: "a")
        var replies = [CloudJSONValue]()
        if stage != "first" { replies.append(initial) }
        if stage == "reset" { replies.append(try F.read("reset")) }
        let delayed = replies.count + 1
        let pages = Pages(replies + [initial, changes([row(10, "updated")])])
        let history = try suspended(.mac, pages, call: delayed, gate: gate, clock: clock)
        if stage != "first" { _ = try await history.newest() }
        let read = Task {
            if stage == "reset" { try await history.receive(F.notice("r"), from: F.scope(), sequence: 1, at: 0) }
            else { _ = try await history.newest() }
        }
        await gate.entered()
        do { try await history.receive(F.notice("b"), from: F.scope(), sequence: 2, at: 1) }
        catch { Issue.record("Notice refused during a read") }
        await gate.release()
        try await read.value
        let latest = try await history.snapshot()
        #expect(fields(latest, 0)["text"] == "updated")
        #expect(await pages.calls.last?.params["since"] == F.cursor("a"))
        #expect(clock.now == (stage == "reset" ? .seconds(1) : .zero))
    }

    @Test func changeBeforeTheWindowWinsAgainstSuspendedOlderPage() async throws {
        let gate = Gate()
        let pages = Pages([page([row(10, "last")], cursor: "a", older: true),
                           page([row(5, "old")]), changes([row(5, "updated")])])
        let history = try suspended(.mac, pages, call: 2, gate: gate)
        _ = try await history.newest()
        let older = Task { try await history.older() }
        await gate.entered()
        try await history.receive(F.notice("b"), from: F.scope(), sequence: 1, at: 1)
        await gate.release()
        let snapshot = try await older.value
        #expect(fields(snapshot, 0)["text"] == "updated")
        #expect(snapshot.rows.count == 2)
    }

    @Test func openingSurvivesIntermediatePages() async throws {
        let prompt = row(1, "go", user: true)
        let pages = Pages([page([row(10, "end")], cursor: "a", older: true, opening: prompt),
                           page([row(6, "middle")], older: true), page([row(3, "first")], older: true), page([prompt])])
        let history = RemoteHistory(try source(.mac, pages))
        _ = try await history.newest()
        for _ in 0..<2 {
            let earlier = try await history.older()
            #expect(earlier.turnOpenings[1]?.msgId == "m1")
        }
        let full = try await history.older()
        #expect(full.turnOpenings.isEmpty)
        #expect(full.rows[0]?.msgId == "m1")
    }

    @Test func windowCostsBodiesAndStoredHistoryCostsTheEnvelope() async throws {
        let costs = try F.read("windowBytes")
        let sizes = try #require(costs.array).compactMap(\.count)
        let parts = sizes.map { String(repeating: "é", count: $0 / 2) }
        let pages = Pages([window(parts), window(parts + ["x"])])
        let history = RemoteHistory(try source(.linux, pages))
        let snapshot = try await history.newest()
        #expect(fields(snapshot, 0)["text"]?.string?.utf8.count == 262_144)
        await #expect(throws: RemoteError.self) { _ = try await history.newest() }
        let rows = (1...3).map { row($0, String(repeating: "a", count: 90_000)) }
        let stored = RemoteHistory(try source(.mac, Pages([page(rows, cursor: "a")])))
        await #expect(throws: RemoteError.self) { _ = try await stored.newest() }
    }
}

extension RemoteHistoryTests {
    @Test func newestSharesTheDeferredReadWithoutLosingLaterText() async throws {
        let gate = Gate()
        let pages = Pages([window(["a"]), window(["a", "b"]), window(["a", "b", "b"]), window(["a", "b", "b"])])
        let history = try suspended(.linux, pages, call: 2, gate: gate)
        _ = try await history.newest()
        let marker: CloudJSONValue = ["kind": "deferred", "workspaceId": .string(F.workspace),
                                      "chatId": .string(F.chat), "turnId": .string(F.turn)]
        let delayed = Task { try await history.receive(marker, from: F.scope(), sequence: 1, at: 101) }
        await gate.entered()
        let newest = Task { try await history.newest() }
        try await history.receive(F.text("b"), from: F.scope(), sequence: 2, at: 102)
        await gate.release()
        try await delayed.value
        let last = try await newest.value
        #expect(fields(last, 0)["text"] == "abb")
        #expect(await pages.calls.count <= 4)
        await #expect(throws: RemoteError.stale) { try await history.receive(F.text("b"), from: F.scope(), sequence: 2, at: 102) }
    }

    @Test(arguments: [false, true])
    func gapsConsumeMissingLivePositions(unfinished: Bool) async throws {
        let gap: CloudJSONValue = ["seq": 2, "turnId": .string(F.turn), "kind": "gap", "missing": 2, "recordedAt": 102]
        let word: CloudJSONValue = ["seq": 3, "turnId": .string(F.turn), "kind": "text", "text": "C", "recordedAt": 103]
        let start = window(["start"])
        let entries = try #require(start["entries"]?.array)
        let saved: CloudJSONValue = ["chatId": .string(F.chat), "entries": .array(entries + [gap, word]), "hasOlder": false]
        let partial: CloudJSONValue = ["chatId": .string(F.chat), "entries": .array(entries), "unrecorded": 2, "hasOlder": false]
        let pages = Pages(unfinished ? [start, partial, saved] : [start, saved])
        let history = RemoteHistory(try source(.windows, pages))
        _ = try await history.newest()
        for (index, chunk) in ["A", "B", "C", "C"].enumerated() {
            try await history.receive(F.text(chunk), from: F.scope(), sequence: index + 1, at: 101 + index)
        }
        if unfinished {
            let pending = try await history.newest()
            #expect(fields(pending, 0)["text"] == "startABCC")
        }
        let result = try await history.newest()
        #expect(fields(result, 0)["text"] == "startABCC")
        #expect(result.rows.count == 1)
    }

    @Test(arguments: [false, true])
    func olderOpeningUsesOnlyConcurrentChanges(changed: Bool) async throws {
        let gate = Gate()
        let omitted: CloudJSONValue = ["ord": 1, "msgId": "m1", "createdAt": 1, "message": ["kind": "omitted", "userTurn": true]]
        let pages = Pages([page([row(5, "end")], cursor: "a", older: true, opening: row(1, "old", user: true)),
                           page([omitted]), changes([row(1, "updated", user: true)])])
        let history = try suspended(.mac, pages, call: 2, gate: gate)
        _ = try await history.newest()
        let earlier = Task { try await history.older() }
        await gate.entered()
        if changed { try await history.receive(F.notice("b"), from: F.scope(), sequence: 1, at: 1) }
        await gate.release()
        let rows = try await earlier.value
        #expect(rows.turnOpenings.isEmpty)
        if changed { #expect(fields(rows, 0)["text"] == "updated") }
        else {
            #expect(fields(rows, 0)["text"] == nil)
            #expect(fields(rows, 0)["remoteOmitted"] == true)
        }
    }

    @Test func runningSignalDoesNotReplaceStoredWords() async throws {
        let pages = Pages([page([row(1, "answer")], cursor: "a"), changes([row(1, "updated")])])
        let history = RemoteHistory(try source(.mac, pages))
        try await history.receive(F.text(""), from: F.scope(), sequence: 1, at: 1)
        try await history.receive(F.notice("b"), from: F.scope(), sequence: 2, at: 2)
        #expect(await pages.calls.isEmpty)
        let loaded = try await history.newest()
        #expect(fields(loaded, 0)["text"] == "updated")
        try await history.receive(F.text(""), from: F.scope(), sequence: 3, at: 3)
        let unchanged = try await history.snapshot()
        #expect(unchanged == loaded)
        #expect(await pages.calls.count == 2)
    }
}

extension RemoteHistoryTests {
    @Test func senderNameCanChangeWhenLiveRowsAreRecorded() async throws {
        func sender(_ name: String) -> CloudJSONValue {
            ["accountId": .null, "controllerId": .string(F.host), "operationId": .string(F.workspace), "name": .string(name)]
        }
        let saved: CloudJSONValue = ["chatId": .string(F.chat), "hasOlder": false, "entries": [
            ["kind": "user", "turnId": .string(F.turn), "text": "go", "seq": 1, "recordedAt": 2, "sender": sender("New")]]]
        let history = RemoteHistory(try source(.linux, Pages([saved])))
        try await history.receive(["kind": "message", "workspaceId": .string(F.workspace), "chatId": .string(F.chat),
            "turnId": .string(F.turn), "operationId": .string(F.workspace), "text": "go", "state": "running",
            "sender": sender("Old")], from: F.scope(), sequence: 1, at: 1)
        let page = try await history.newest()
        #expect(page.rows.count == 1)
        #expect(fields(page, 0)["sender"]?["name"] == "New")
    }
}

extension RemoteHistoryTests {
    @Test(arguments: [false, true])
    func historyFollowsWhatTheComputerOffers(stored: Bool) async throws {
        let catalog = F.catalog(stored ? ["chats.history", "chats.historyChanges"] : ["messages.window"])
        let pages = Pages([stored ? page([row(1, "stored")], cursor: "a") : window(["window"])])
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: catalog,
            accepted: ["operation-catalog", "authority"]), current: { true }) { try await pages.take($0) }
        let snapshot = try await RemoteHistory(source).newest()
        #expect(fields(snapshot, 0)["text"] == (stored ? "stored" : "window"))
        #expect(await pages.calls.count == 1)
    }
}

private actor Sleeper {
    private(set) var count = 0
    private var waiting: CheckedContinuation<Void, Never>?
    func sleep() async throws {
        count += 1
        guard count == 1 else { throw CancellationError() }
        await withCheckedContinuation { waiting = $0 }
    }
    func entered() async { while waiting == nil { await Task.yield() } }
    func release() { waiting?.resume(); waiting = nil }
}

extension RemoteHistoryTests {
    @Test func aChangeToldDuringAFailingReadIsStillRead() async throws {
        let gate = Gate(), clock = TestTime()
        let pages = Pages([page([row(1, "old")], cursor: "a"), "refused", changes([row(1, "updated")], cursor: "c")])
        let history = try suspended(.mac, pages, call: 2, gate: gate, clock: clock)
        _ = try await history.newest()
        let first = Task { try await history.receive(F.notice("b"), from: F.scope(), sequence: 1, at: 1) }
        await gate.entered()
        try await history.receive(F.notice("c"), from: F.scope(), sequence: 2, at: 2)
        await gate.release()
        try? await first.value
        let latest = try await history.snapshot()
        #expect(fields(latest, 0)["text"] == "updated")
        #expect(await pages.calls.count == 3)
        #expect(clock.now == .seconds(1))
    }

    @Test func aFailedReadWaitsForTheNextEventInsteadOfRepeating() async throws {
        let clock = TestTime()
        let pages = Pages([page([row(1, "old")], cursor: "a"), "refused", changes([row(1, "updated")])])
        let history = RemoteHistory(try source(.mac, pages), now: { clock.now }, sleep: { clock.advance($0) })
        let before = try await history.newest()
        await #expect(throws: RemoteError.directoryExpired) {
            try await history.receive(F.notice("b"), from: F.scope(), sequence: 1, at: 1)
        }
        #expect(await pages.calls.count == 2)
        let kept = try await history.snapshot()
        #expect(kept == before)
        try await history.receive(F.text(""), from: F.scope(), sequence: 2, at: 2)
        let latest = try await history.snapshot()
        #expect(fields(latest, 0)["text"] == "updated")
        #expect(clock.now == .seconds(1))
        try await history.receive(F.text(""), from: F.scope(), sequence: 3, at: 3)
        #expect(await pages.calls.count == 3)
    }

    @Test func theNewestPageAlsoSettlesAFailedChange() async throws {
        let clock = TestTime()
        let pages = Pages([page([row(1, "old")], cursor: "a"), "refused", "refused", page([row(1, "updated")], cursor: "b")])
        let history = RemoteHistory(try source(.mac, pages), now: { clock.now }, sleep: { clock.advance($0) })
        _ = try await history.newest()
        await #expect(throws: RemoteError.directoryExpired) {
            try await history.receive(F.notice("b"), from: F.scope(), sequence: 1, at: 1)
        }
        await #expect(throws: RemoteError.directoryExpired) { _ = try await history.newest() }
        let latest = try await history.newest()
        #expect(fields(latest, 0)["text"] == "updated")
        #expect(await pages.calls.count == 4)
        #expect(clock.now == .zero)
    }

    @Test func aChangeAfterAResetSharesTheTimerAlreadyWaiting() async throws {
        let gate = Gate(), clock = TestTime(), sleeper = Sleeper()
        let first = page([row(1, "old")], cursor: "a")
        let pages = try Pages([first, F.read("reset"), first, changes([row(1, "updated")], cursor: "d")])
        let policy = try source(.mac, pages)
        let held = try RemoteRequestPolicy(scope: F.scope(), capabilities: policy.capabilities, current: { true }) { call in
            let reply = try await pages.take(call)
            if await pages.calls.count == 3 { await gate.wait() }
            return reply
        }
        let history = RemoteHistory(held, now: { clock.now }, sleep: { duration in
            try await sleeper.sleep()
            clock.advance(duration)
        })
        _ = try await history.newest()
        let reading = Task { try await history.receive(F.notice("b"), from: F.scope(), sequence: 1, at: 1) }
        await gate.entered()
        try await history.receive(F.notice("c"), from: F.scope(), sequence: 2, at: 2)
        await gate.release()
        await sleeper.entered()
        try? await history.receive(F.notice("d"), from: F.scope(), sequence: 3, at: 3)
        #expect(await sleeper.count == 1)
        await sleeper.release()
        try await reading.value
        let latest = try await history.snapshot()
        #expect(fields(latest, 0)["text"] == "updated")
        #expect(await pages.calls.count == 4)
    }

    @Test(arguments: [false, true])
    func aFailedCatchUpDoesNotHideWhatIsMissing(explicitly: Bool) async throws {
        let full = window(["a", "b", "c"])
        let pages = Pages([window(["a"]), "refused", full]), clock = TestTime()
        let history = RemoteHistory(try source(.linux, pages), now: { clock.now }, sleep: { clock.advance($0) })
        let before = try await history.newest()
        let marker: CloudJSONValue = ["kind": "deferred", "workspaceId": .string(F.workspace),
                                      "chatId": .string(F.chat), "turnId": .string(F.turn)]
        await #expect(throws: RemoteError.directoryExpired) { try await history.receive(marker, from: F.scope(), sequence: 1, at: 101) }
        let kept = try await history.snapshot()
        #expect(kept == before)
        if explicitly { _ = try await history.newest() }
        else { try await history.receive(F.text("c"), from: F.scope(), sequence: 2, at: 102) }
        let latest = try await history.snapshot()
        #expect(fields(latest, 0)["text"] == "abc")
        #expect(await pages.calls.count == 3)
        try await history.receive(F.text("d"), from: F.scope(), sequence: 3, at: 103)
        let live = try await history.snapshot()
        #expect(fields(live, 0)["text"] == "abcd")
        #expect(await pages.calls.count == 3)
    }

    @Test func anInterruptedStoredTurnKeepsItsReason() async throws {
        guard case .object(var opening) = row(1, "go", user: true), case .object(var message) = opening["message"] else { throw RemoteError.invalid }
        message["interruption"] = "restart"
        opening["message"] = .object(message)
        let pages = Pages([page([.object(opening), row(2, "answer")], cursor: "a")])
        let snapshot = try await RemoteHistory(source(.mac, pages)).newest()
        #expect(fields(snapshot, 0)["turnSummary"] == ["status": "failed", "startedAt": 1, "remoteInterruption": "restart"])
        #expect(fields(snapshot, 0)["interruption"] == nil)
        #expect(fields(snapshot, 1)["turnSummary"] == nil)
    }
}

/// What a Mac says while a turn runs. Its stored history holds the content.
extension RemoteHistoryTests {
    private func turnEvent(_ fields: RemoteFields) -> CloudJSONValue {
        .object(fields.merging(["workspaceId": .string(F.workspace), "chatId": .string(F.chat), "turnId": .string(F.turn)]) { $1 })
    }

    @Test func aMacsTurnEventsLeaveTheContentToItsHistory() async throws {
        let unanswered: CloudJSONValue = ["sessionUpdate": "tool_call", "toolCallId": .string(F.host), "title": "Nobody answered", "kind": "other", "status": "failed"]
        let pages = Pages([page([row(1, "old")], cursor: "a"), changes([row(1, "updated")])])
        let history = RemoteHistory(try source(.mac, pages))
        let before = try await history.newest()
        let events = [turnEvent(["kind": "update", "update": unanswered]), turnEvent(["kind": "text", "text": "words"]), turnEvent(["kind": "deferred"]),
                      turnEvent(["kind": "refused", "capability": "edit", "reason": "capability-not-granted"])]
        for (index, event) in events.enumerated() { try await history.receive(event, from: F.scope(), sequence: index + 1, at: 1) }
        #expect(try await history.snapshot() == before)
        #expect(await history.runningTurn == F.turn)
        #expect(await pages.calls.count == 1)
        let broken = [turnEvent(["kind": "update", "update": ["sessionUpdate": "tool_call", "toolCallId": "a", "title": "", "extra": true]]),
                      turnEvent(["kind": "text"]), turnEvent(["kind": "refused"]), turnEvent(["kind": "deferred", "text": ""]), turnEvent(["kind": "other"])]
        for event in broken { await #expect(throws: RemoteError.invalid) { try await history.receive(event, from: F.scope(), sequence: 9, at: 1) } }
        try await history.receive(F.notice("b"), from: F.scope(), sequence: 9, at: 1)
        #expect(fields(try await history.snapshot(), 0)["text"] == "updated")
    }

    @Test func anInterruptedTurnOnAMacIsReadAgain() async throws {
        let clock = TestTime()
        guard case .object(var opening) = row(1, "go", user: true), case .object(var message) = opening["message"] else { throw RemoteError.invalid }
        let before = CloudJSONValue.object(opening)
        message["interruption"] = "restart"
        opening["message"] = .object(message)
        let pages = Pages([page([before], cursor: "a"), "refused", page([.object(opening)], cursor: "a")])
        let history = RemoteHistory(try source(.mac, pages), now: { clock.now }, sleep: { clock.advance($0) })
        _ = try await history.newest()
        try await history.receive(turnEvent(["kind": "done", "stopReason": "end_turn"]), from: F.scope(), sequence: 1, at: 1)
        #expect(await pages.calls.count == 1)
        let end = turnEvent(["kind": "done", "stopReason": "interrupted", "interruption": "restart"])
        await #expect(throws: RemoteError.directoryExpired) { try await history.receive(end, from: F.scope(), sequence: 2, at: 1) }
        try await history.receive(F.text(""), from: F.scope(), sequence: 3, at: 1)
        #expect(fields(try await history.snapshot(), 0)["turnSummary"]?["status"] == "failed")
        #expect(clock.now == .seconds(1))
        try await history.receive(F.text(""), from: F.scope(), sequence: 4, at: 1)
        #expect(await pages.calls.count == 3)
    }

    @Test func theStoredFileOfAReadStandsWhereTheChatLooksForIt() async throws {
        func read(_ ord: Int, _ paths: [String], kind: String = "read") -> CloudJSONValue {
            ["ord": .integer(Int64(ord)), "msgId": .string("m\(ord)"), "createdAt": 1, "message": ["kind": "tool", "toolCallId": .string("t\(ord)"), "title": "Read",
                "toolKind": .string(kind), "status": "completed", "updatedAt": 1, "locations": .array(paths.map { ["path": .string($0)] })]]
        }
        let rows = [read(1, ["src/a.ts"]), read(2, ["a.ts", "b.ts"]), read(3, []), read(4, ["a.ts"], kind: "edit")]
        let snapshot = try await RemoteHistory(source(.mac, Pages([page(rows, cursor: "a")]))).newest()
        #expect((0..<4).map { fields(snapshot, $0)["rawInput"] } == [["file_path": "src/a.ts"], nil, nil, nil])
        for path in ["docs:notes.md", "~/notes.md"] {
            let history = RemoteHistory(try source(.mac, Pages([page([read(1, [path])], cursor: "a")])))
            await #expect(throws: RemoteError.invalid) { _ = try await history.newest() }
        }
    }

    @Test(arguments: [RemoteHostKind.linux, .mac])
    func anyNumberOfMessagesCanWait(_ kind: RemoteHostKind) async throws {
        let history = RemoteHistory(try source(kind, Pages([])))
        let ids = (0..<40).map { "00000000-0000-4000-8000-0000000001" + String($0 + 10) }
        func message(_ id: String, _ state: String) -> CloudJSONValue {
            ["kind": "message", "workspaceId": .string(F.workspace), "chatId": .string(F.chat), "turnId": .null, "operationId": .string(id), "text": "x", "state": .string(state),
             "sender": ["accountId": .null, "controllerId": .string(F.host), "operationId": .string(id), "name": .null]]
        }
        for (index, id) in ids.enumerated() { try await history.receive(message(id, "queued"), from: F.scope(), sequence: index, at: 1) }
        #expect(await history.queued == ids)
        try await history.receive(message(ids[0], "dropped"), from: F.scope(), sequence: 40, at: 1)
        #expect(await history.queued == Array(ids.dropFirst()))
    }
}
