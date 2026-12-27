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

    @Test func theHistoryCoversWhatItHasInFull() throws {
        #expect(history(["a", "b"]).covers(try #require(window([row("b")]))))
        #expect(!history(["a", "b"]).covers(try #require(window([row("b", "longer")]))))
        #expect(!history(["a"]).covers(try #require(window([row("b")]))))
    }
}
