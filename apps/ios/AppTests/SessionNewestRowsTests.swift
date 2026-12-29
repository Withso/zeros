import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// An answer appears as the workspace writes it, and stays when nothing is heard of it any more.
@MainActor
struct SessionNewestRowsTests {
    /// Answers each request with what the workspace has by then.
    private actor Workspace: SessionTaskCalls {
        var rows: [String] = []
        private(set) var asked: [String] = []
        private var fails = false

        func say(_ rows: [String]) { self.rows = rows }
        func fail(_ fails: Bool) { self.fails = fails }

        func send(_ call: WorkspaceCall, timeout: Duration) async throws -> CloudJSONValue {
            guard case .string(let op)? = call.fields["op"], case .object(let params)? = call.fields["params"], params["chatId"] == "chat"
            else { throw WorkspaceRequestFailure.unavailable }
            asked.append(op)
            if fails { throw WorkspaceRequestFailure.noAnswer(mayHaveRun: false) }
            let all = rows.enumerated().map { SessionNewestRowsTests.row("m\($0)", $1) }
            let feed: CloudJSONValue = ["epoch": "run", "sequence": .integer(Int64(rows.joined().count))]
            guard op == "messages.changes" else { return .object(["messages": .array(all), "messageFeed": feed]) }
            return .object(["messages": .array(all.suffix(1)), "messageFeed": feed, "ids": .array(rows.indices.map { .string("m\($0)") })])
        }
    }

    private nonisolated static func row(_ id: String, _ text: String) -> CloudJSONValue {
        .object(["msgId": .string(id), "kind": "text", "createdAt": 1,
                 "payload": .string(SessionRowsScript.json(["kind": "text", "role": "agent", "text": .string(text)]))])
    }

    private func history(_ rows: [String], afterEdit revision: Int? = nil) throws -> TranscriptSnapshot {
        var all: [Int: CloudIndexedMessage] = [:]
        for (index, text) in rows.enumerated() {
            guard case .object(var fields) = Self.row("m\(index)", text) else { continue }
            fields["index"] = .integer(Int64(index))
            all[index] = try JSONDecoder().decode(CloudIndexedMessage.self, from: JSONEncoder().encode(fields))
        }
        let state = try revision.map { try JSONDecoder().decode(CloudHistoryState.self, from: Data(#"{"revision":\#($0)}"#.utf8)) }
        return TranscriptSnapshot(revision: 1, messageCount: rows.count, rows: all, historyState: state)
    }

    private func texts(_ snapshot: TranscriptSnapshot) -> [String] {
        snapshot.rows.keys.sorted().compactMap { snapshot.rows[$0]?.payload }.compactMap {
            (try? JSONDecoder().decode([String: CloudJSONValue].self, from: Data($0.utf8)))?["text"]?.text
        }
    }

    private func settles(_ holds: () async -> Bool) async -> Bool {
        for _ in 0..<400 {
            if await holds() { return true }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return await holds()
    }

    /// A message was changed: it leaves with what followed it, whichever of the two lists lost it first.
    @Test func aChangedMessageLeavesWithWhatFollowed() throws {
        let inputs = SessionPageInputs(), old = try history(["go", "done", "and now", "that too"])
        func window(_ rows: [(String, String)]) throws -> SessionNewestRows {
            let feed: CloudJSONValue = ["epoch": "run", "sequence": 1]
            return SessionNewestRows(window: try #require(TranscriptLiveWindow(
                .object(["messages": .array(rows.map { Self.row($0.0, $0.1) }), "messageFeed": feed]))), isHeard: true)
        }
        func shown(_ history: TranscriptSnapshot, _ newest: SessionNewestRows, cut: String?) -> SessionPageSource {
            SessionPageSource(history: history, newest: newest, cut: cut, inputs: inputs)
        }
        let before = shown(old, SessionNewestRows(), cut: "m2")
        #expect(texts(before.snapshot) == ["go", "done"] && before.snapshot.messageCount == 2 && before.cut == "m2")
        // The workspace has the new message already, and the history still the old one.
        let ahead = shown(old, try window([("m0", "go"), ("m1", "done"), ("n2", "or this")]), cut: "m2")
        #expect(texts(ahead.snapshot) == ["go", "done", "or this"] && ahead.cut == "m2")
        // The other way round.
        let behind = shown(try history(["go", "done"]), try window([("m0", "go"), ("m1", "done"), ("m2", "and now")]), cut: "m2")
        #expect(texts(behind.snapshot) == ["go", "done"] && behind.cut == "m2")
        // The first one of the chat.
        #expect(texts(shown(old, try window([("n0", "stop")]), cut: "m0").snapshot) == ["stop"])
        // Once both have lost it, nothing is held back any more.
        #expect(shown(try history(["go", "done"]), SessionNewestRows(), cut: "m2").cut == nil)
        #expect(shown(old, SessionNewestRows(), cut: nil).snapshot == old)
    }

    @Test func metadataDoesNotFinishAnAnswer() throws {
        let live = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 8],
            "messages": .array([Self.row("m0", "All checks passed.")]),
        ])))
        let row = try JSONDecoder().decode(CloudIndexedMessage.self, from: Data(#"""
            {"index":0,"msgId":"m0","kind":"text","createdAt":1,
             "payload":"{\"role\":\"agent\",\"kind\":\"text\",\"text\":\"All checks\",\"phase\":\"commentary\",\"createdAt\":1700000000000}"}
            """#.utf8))
        let saved = TranscriptSnapshot(revision: 9, messageCount: 1, rows: [0: row], historyState: nil)
        #expect(texts(SessionNewestRows(window: live).over(saved)) == ["All checks passed."])
    }

    @Test func aSavedCorrectionAndWithdrawalKeepTheFollowingTurn() throws {
        let live = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 4],
            "messages": .array([Self.row("m0", "total 5"), Self.row("m1", "withdrawn"), Self.row("m2", "yes")]),
        ])))
        let saved = try history(["total 6", "", "yes", "next question", "next answer"])
        var rows = saved.rows
        rows[1] = try JSONDecoder().decode(CloudIndexedMessage.self, from: Data(#"""
            {"index":1,"msgId":"m1","kind":"text","createdAt":1,
             "payload":"{\"role\":\"agent\",\"text\":\"\",\"retracted\":true}"}
            """#.utf8))
        let corrected = TranscriptSnapshot(revision: 8, messageCount: 5, rows: rows, historyState: nil)
        #expect(SessionNewestRows(window: live).over(corrected) == corrected)
    }

    @Test func aPartialHistoryKeepsItsOpenerAndTheAnswerAfterALongWindow() throws {
        let live = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 600],
            "messages": .array((3...600).map { Self.row("m\($0)", "row \($0)") }),
        ])))
        let all = try history((0...601).map { "row \($0)" })
        let opener = try JSONDecoder().decode(CloudMessageRow.self, from: JSONEncoder().encode(Self.row("m3", "row 3")))
        let saved = TranscriptSnapshot(revision: 9, messageCount: 602, rows: all.rows.filter { $0.key >= 102 },
                                       historyState: nil, turnOpenings: [102: opener])
        let shown = SessionNewestRows(window: live).over(saved)
        #expect(shown.rows[601]?.msgId == "m601")
        #expect(shown.turnOpenings[102]?.msgId == "m3")
    }

    @Test func disconnectKeepsTheWholeVisibleTurnBeforeTheSavedPage() throws {
        let live = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 600],
            "messages": .array((2..<600).map { Self.row("m\($0)", "row \($0)") }),
        ])))
        let all = try history((0..<600).map { "row \($0)" })
        let opener = try JSONDecoder().decode(CloudMessageRow.self, from: JSONEncoder().encode(Self.row("m2", "row 2")))
        let saved = TranscriptSnapshot(revision: 8, messageCount: 600, rows: all.rows.filter { $0.key >= 100 },
                                       historyState: nil, turnOpenings: [100: opener])
        var newest = SessionNewestRows(window: live, isHeard: true)
        let connected = newest.over(saved)
        #expect(connected.rows.count == 598)
        newest.isHeard = false
        let offline = newest.over(saved)
        #expect(offline.rows.count == connected.rows.count)
        #expect(offline == connected)
    }

    @Test func reconnectAcrossAGapKeepsTheLastAnswerUntilTheNewWindowJoins() throws {
        let all = (0...41).map { Self.row("m\($0)", "row \($0)") }
        let first = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 2], "messages": .array(Array(all.prefix(2))),
        ])))
        let saved = try history(["row 0"])
        var newest = SessionNewestRows(window: first, isHeard: true)
        let connected = newest.over(saved)
        #expect(texts(connected) == ["row 0", "row 1"])
        newest.isHeard = false
        #expect(newest.over(saved) == connected)
        let next = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 42], "messages": .array(Array(all.dropFirst(2))),
        ]), after: first))
        newest = SessionNewestRows(window: next.anchored(to: saved), isHeard: true)
        #expect(newest.over(saved) == connected)
        newest.isHeard = false
        #expect(newest.over(saved) == connected)
        let caughtUp = try history(["row 0", "row 1", "row 2"])
        #expect(texts(newest.over(caughtUp)) == (0...41).map { "row \($0)" })
        let edited = try history(["replaced"], afterEdit: 1)
        #expect(newest.over(edited) == edited)
    }

    @Test func aMovingWindowKeepsItsConnectionToTheSavedChat() throws {
        let messages = (0...41).map { Self.row("m\($0)", "row \($0)") }
        let first = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 41], "messages": .array(Array(messages.dropLast())),
        ])))
        let delta = try #require(first.taking(.object([
            "messageFeed": ["epoch": "run", "sequence": 42], "ids": .array((2...41).map { .string("m\($0)") }),
            "messages": .array([messages[41]]),
        ])))
        let full = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 42], "messages": .array(Array(messages.dropFirst(2))),
        ]), after: first))
        let saved = try history(["row 0"])
        for next in [delta, full] {
            let shown = SessionNewestRows(window: next, isHeard: true).over(saved)
            #expect(texts(shown) == (0...41).map { "row \($0)" })
        }
    }

    @Test func anEarlierWindowCannotUndoAnEditOnAnotherPhone() throws {
        let saved = try history(["go", "the new request", "the new answer"], afterEdit: 2)
        let live = try #require(TranscriptLiveWindow(.object([
            "messageFeed": ["epoch": "run", "sequence": 37], "historyState": ["revision": 1],
            "messages": .array([Self.row("m0", "go"), Self.row("removed", "the old request"), Self.row("old", "old answer")]),
        ])))
        let rows = SessionNewestRows(window: live, isHeard: true)
        let page = SessionPageSource(history: saved, newest: rows, cut: nil, inputs: SessionPageInputs())
        #expect(texts(page.snapshot) == ["go", "the new request", "the new answer"])
    }

    @Test func wordsAppearAsTheyAreWritten() async throws {
        let workspace = Workspace(), chat = SessionChat(), before = try history(["go"])
        await workspace.say(["go", "I look"])
        let (news, tell) = AsyncStream.makeStream(of: WorkspaceNews.self)
        let following = Task { await chat.followRows(news, chatID: "chat", calls: workspace) }
        tell.yield(.connected)
        #expect(await settles { self.texts(chat.newest.over(before)) == ["go", "I look"] })
        await workspace.say(["go", "I look at the row"])
        tell.yield(.changed(kinds: ["messages"], chatIDs: ["another"]))
        tell.yield(.changed(kinds: ["settings"], chatIDs: nil))
        tell.yield(.changed(kinds: ["messages", "chats"], chatIDs: ["chat"]))
        #expect(await settles { self.texts(chat.newest.over(before)) == ["go", "I look at the row"] })
        #expect(await workspace.asked == ["messages.window", "messages.changes"])

        // The turn is over. Only the history can replace the answer.
        tell.finish()
        await following.value
        #expect(!chat.newest.isHeard)
        #expect(texts(chat.newest.over(before)) == ["go", "I look at the row"])
        let after = try history(["go", "I look at the row", "Done."])
        #expect(texts(chat.newest.over(after)) == ["go", "I look at the row", "Done."])
    }

    @Test func aBrokenConnectionKeepsTheWordsAndGoesOn() async throws {
        let workspace = Workspace(), chat = SessionChat(), before = try history(["go"])
        await workspace.say(["go", "One"])
        let (news, tell) = AsyncStream.makeStream(of: WorkspaceNews.self)
        let following = Task { await chat.followRows(news, chatID: "chat", calls: workspace) }
        defer { following.cancel() }
        tell.yield(.connected)
        #expect(await settles { chat.newest.isHeard })
        tell.yield(.disconnected(asleep: false))
        #expect(await settles { !chat.newest.isHeard })
        #expect(texts(chat.newest.over(before)) == ["go", "One"])
        await workspace.say(["go", "One", "Two"])
        await workspace.fail(true)
        tell.yield(.connected)
        #expect(await settles { await workspace.asked.count == 2 })
        await workspace.fail(false)
        tell.yield(.changed(kinds: ["messages"], chatIDs: nil))
        #expect(await settles { chat.newest.isHeard && self.texts(chat.newest.over(before)) == ["go", "One", "Two"] })
    }
}
