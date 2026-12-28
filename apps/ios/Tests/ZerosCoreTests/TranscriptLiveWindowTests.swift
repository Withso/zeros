import Foundation
import Testing
@testable import ZerosCore

/// The workspace's newest rows over the history: nothing twice, nothing lost, and never a gap.
struct TranscriptLiveWindowTests {
    private func row(_ id: String, _ payload: String = "text") -> CloudJSONValue {
        .object(["msgId": .string(id), "kind": "text", "payload": .string(payload), "createdAt": 1, "role": "assistant"])
    }

    private func feed(_ sequence: Int, _ epoch: String = "run") -> CloudJSONValue {
        .object(["epoch": .string(epoch), "sequence": .integer(Int64(sequence))])
    }

    private func window(_ rows: [CloudJSONValue], at sequence: Int = 1, opening: CloudJSONValue? = nil) -> TranscriptLiveWindow? {
        var fields: [String: CloudJSONValue] = ["messages": .array(rows), "messageFeed": feed(sequence)]
        if let opening { fields["turnOpening"] = opening }
        return TranscriptLiveWindow(.object(fields))
    }

    private func history(_ ids: [String], from first: Int = 0, opening: String? = nil) -> TranscriptSnapshot {
        var rows: [Int: CloudIndexedMessage] = [:]
        for (place, id) in ids.enumerated() {
            rows[first + place] = CloudIndexedMessage(index: first + place, msgId: id, kind: "text", payload: "text", createdAt: 1)
        }
        let openings = opening.map { [first: CloudMessageRow(msgId: $0, kind: "text", payload: "text", createdAt: 1)] } ?? [:]
        return TranscriptSnapshot(revision: 7, messageCount: first + ids.count, rows: rows, historyState: nil, turnOpenings: openings)
    }

    private func ids(_ snapshot: TranscriptSnapshot) -> [String] { snapshot.rows.keys.sorted().compactMap { snapshot.rows[$0]?.msgId } }

    @Test func itAsksForWhatCameAfterIt() throws {
        #expect(TranscriptLiveWindow.request("chat") == ["chatId": "chat", "limit": 40])
        #expect(try #require(window([row("a")], at: 12)).changes("chat") == ["chatId": "chat", "limit": 40, "epoch": "run", "after": 12])
        #expect(TranscriptLiveWindow(.object(["messages": .array([row("a")])])) == nil, "an older workspace doesn't number its changes")
        #expect(TranscriptLiveWindow(.object(["messages": .array(["a"]), "messageFeed": feed(1)])) == nil)
    }

    @Test func changesGoIntoTheWindow() throws {
        let first = try #require(window([row("a"), row("b", "one")]))
        let next = try #require(first.taking(.object(["messageFeed": feed(3), "ids": ["a", "b", "c"],
                                                      "messages": .array([row("b", "one two"), row("c")])])))
        #expect(next.rows.map(\.msgId) == ["a", "b", "c"])
        #expect(next.rows.map(\.payload) == ["text", "one two", "text"])
        let same = try #require(next.taking(.object(["messageFeed": feed(4), "unchanged": true])))
        #expect(same.rows == next.rows)
        #expect(same.changes("chat")["after"] == 4)
        let opened = try #require(next.taking(.object(["messageFeed": feed(5), "ids": ["b", "c"], "messages": [], "turnOpeningId": "a"])))
        #expect(opened.opening?.msgId == "a")
    }

    @Test(arguments: [
        ["messageFeed": ["epoch": "run", "sequence": 9], "reset": true],
        ["messageFeed": ["epoch": "another run", "sequence": 9], "unchanged": true],
        ["messageFeed": ["epoch": "run", "sequence": 0], "unchanged": true],
        ["messageFeed": ["epoch": "run", "sequence": 9], "ids": ["a", "unknown"], "messages": []],
        ["messageFeed": ["epoch": "run", "sequence": 9], "ids": ["a"], "messages": [], "turnOpeningId": "unknown"],
        [:],
    ] as [CloudJSONValue])
    func whatDoesntFitReadsTheWindowAgain(_ result: CloudJSONValue) throws {
        #expect(try #require(window([row("a")])).taking(result) == nil)
    }

    @Test func theNewestRowsStandAtTheEnd() throws {
        let live = try #require(window([row("b", "longer"), row("c"), row("d")]))
        let shown = history(["a", "b"]).showing(live)
        #expect(ids(shown) == ["a", "b", "c", "d"])
        #expect(shown.rows[1]?.payload == "longer")
        #expect(shown.messageCount == 4)
        #expect(shown.revision == 7)
        // Loaded from the middle on, the window can begin before it.
        #expect(ids(history(["c"], from: 2).showing(live)) == ["b", "c", "d"])
        #expect(history(["c"], from: 2, opening: "a").showing(live).turnOpenings.isEmpty)
    }

    @Test func rowsThatAreGoneDontComeBack() throws {
        let live = try #require(window([row("a"), row("x")]))
        #expect(ids(history(["a", "b", "c"]).showing(live)) == ["a", "x"])
    }

    @Test func aGapIsNeverShown() throws {
        let live = try #require(window([row("x"), row("y")]))
        #expect(history(["a", "b"]).showing(live) == history(["a", "b"]))
        #expect(ids(history([]).showing(live)) == ["x", "y"], "all of a new chat")
        let long = try #require(window([row("x")], opening: row("w")))
        #expect(history([]).showing(long) == history([]))
        #expect(history(["w", "x"], from: 3).showing(long).turnOpenings.isEmpty)
        #expect(history(["x"], from: 3).showing(long).turnOpenings[3]?.msgId == "w")
    }

    @Test func theHistoryCanFinishOrCorrectTheSameAnswer() throws {
        let answer = CloudIndexedMessage(index: 0, msgId: "a", kind: "text", payload: #"{"role":"agent","text":"one more"}"#, createdAt: 1)
        let saved = TranscriptSnapshot(revision: 34, messageCount: 1, rows: [0: answer], historyState: nil)
        for text in ["one", "one more", "two"] {
            let old = try #require(window([row("a", #"{"role":"agent","text":"\#(text)","phase":"commentary"}"#)]))
            #expect(saved.showing(old, isHeard: false) == saved)
        }
        let newer = try #require(window([row("a", #"{"role":"agent","text":"one more thing"}"#)]))
        #expect(saved.showing(newer, isHeard: false).rows[0]?.payload == newer.rows.first?.payload)
    }

    @Test func aWindowMovesWithTheLastSavedRow() throws {
        let first = try #require(window([row("a"), row("b"), row("c")]))
        let next = try #require(first.taking(.object(["messageFeed": feed(2), "ids": ["c", "d"], "messages": .array([row("d")])])))
        let saved = history(["a", "b"])
        let joined = next.anchored(to: saved)
        #expect(joined.rows.map(\.msgId) == ["b", "c", "d"])
        #expect(ids(saved.showing(joined, isHeard: false)) == ["a", "b", "c", "d"])
        #expect(history(["x"]).showing(joined, isHeard: false) == history(["x"]))
    }

    @Test func aDisconnectedTurnAndItsSuccessorStayContiguous() throws {
        let saved = history(["c", "d"], from: 2, opening: "a")
        let first = try #require(window([row("a"), row("b"), row("c"), row("d"), row("e")]))
        let shown = saved.showing(first)
        #expect(ids(shown) == ["a", "b", "c", "d", "e"])
        #expect(saved.showing(first, isHeard: false) == shown)
        let gap = try #require(first.taking(.object(["messageFeed": feed(2), "ids": ["f", "g"],
                                                    "messages": .array([row("f"), row("g")])])))
        let later = try #require(gap.taking(.object(["messageFeed": feed(3), "unchanged": true])))
        #expect(saved.showing(later.anchored(to: saved)) == shown)
        let joined = history(["a", "b", "c", "d", "e", "f"])
        #expect(ids(joined.showing(later.anchored(to: joined))) == ["a", "b", "c", "d", "e", "f", "g"])
        let edit = try #require(TranscriptLiveWindow(.object(["messageFeed": feed(4), "historyState": ["revision": 1],
                                                             "messages": .array([row("x")]), "turnOpening": row("w")]), after: later))
        #expect(saved.showing(edit) == saved, "A partial edit has no reliable starting index")
    }

    @Test func aSecondGapKeepsWhatHistoryJoinedBetweenReads() throws {
        let all = (0..<82).map(String.init)
        let first = try #require(window([row("0"), row("1")]))
        let saved = history(["0"])
        let gap = try #require(TranscriptLiveWindow(.object([
            "messageFeed": feed(42), "messages": .array(all[2..<42].map { row($0) }),
        ]), after: first)).anchored(to: saved)
        #expect(ids(saved.showing(gap)) == ["0", "1"])
        // Only history changes before the next disconnect. There is no intervening live read.
        let caughtUp = history(["0", "1", "2"])
        let connected = caughtUp.showing(gap)
        #expect(ids(connected) == Array(all.prefix(42)))
        let missed = all[42...]
        let result: CloudJSONValue = .object([
            "messageFeed": feed(82), "ids": .array(missed.map { .string($0) }),
            "messages": .array(missed.map { row($0) }),
        ])
        let full = try #require(TranscriptLiveWindow(result, after: gap, history: caughtUp))
        let delta = try #require(gap.taking(result, history: caughtUp))
        for next in [full, delta] {
            let anchored = next.anchored(to: caughtUp)
            #expect(caughtUp.showing(anchored) == connected)
            #expect(caughtUp.showing(anchored, isHeard: false) == connected)
            #expect(ids(history(Array(all.prefix(43))).showing(anchored)) == all)
        }
    }

    @Test func aCorrectionSurvivesDisconnectBeforeHistoryCatchesUp() throws {
        let first = #"{"role":"agent","text":"It costs $5."}"#
        let correction = #"{"role":"agent","text":"It costs $6 with tax.","updatedAt":2}"#
        let answer = CloudIndexedMessage(index: 0, msgId: "a", kind: "text", payload: first, createdAt: 1)
        let saved = TranscriptSnapshot(revision: 7, messageCount: 1, rows: [0: answer], historyState: nil)
        let live = try #require(window([row("a", correction)]))
        #expect(saved.showing(live).rows[0]?.payload == correction)
        #expect(saved.showing(live, isHeard: false).rows[0]?.payload == correction)
        let old = try #require(window([row("a", first)]))
        #expect(saved.showing(live).showing(old).rows[0]?.payload == correction)
    }

    @Test func changingTheFirstQuestionReplacesBothRowsWithoutASharedID() throws {
        let saved = history(["question", "answer"])
        let edit = try #require(TranscriptLiveWindow(.object([
            "messageFeed": feed(4), "historyState": ["revision": 1],
            "messages": .array([row("changed"), row("replacement")]),
        ])))
        #expect(ids(saved.showing(edit)) == ["changed", "replacement"])
        #expect(ids(saved.showing(edit, isHeard: false)) == ["changed", "replacement"])
    }

    @Test func theLastTaskCanFinishWhileDisconnected() throws {
        let running = #"{"toolKind":"background_task","status":"in_progress"}"#
        let done = #"{"toolKind":"background_task","status":"completed"}"#
        let live = try #require(window([.object(["msgId": "t", "kind": "tool", "payload": .string(running), "createdAt": 1])]))
        let task = CloudIndexedMessage(index: 0, msgId: "t", kind: "tool", payload: done, createdAt: 1)
        let answer = CloudIndexedMessage(index: 1, msgId: "a", kind: "text", payload: "Done", createdAt: 2)
        let saved = TranscriptSnapshot(revision: 4, messageCount: 2, rows: [0: task, 1: answer], historyState: nil)
        #expect(saved.showing(live, isHeard: false) == saved, "The old task would hide the answer that followed")
    }

    @Test func aFullReadCannotGoBackBehindTheLastEdit() throws {
        func read(_ epoch: String, _ sequence: Int, _ revision: Int, after previous: TranscriptLiveWindow? = nil) -> TranscriptLiveWindow? {
            TranscriptLiveWindow(.object(["messageFeed": feed(sequence, epoch), "messages": .array([row("a")]),
                                          "historyState": ["revision": .integer(Int64(revision))]]), after: previous)
        }
        let edited = try #require(read("run", 7, 2))
        #expect(read("run", 6, 2, after: edited) == nil)
        #expect(read("run", 10, 1, after: edited) == nil)
        #expect(read("restart", 1, 1, after: edited) == nil)
        #expect(read("restart", 1, 2, after: edited) != nil)
        #expect(edited.taking(.object(["messageFeed": feed(8), "historyState": ["revision": 1], "unchanged": true])) == nil)
    }
}
