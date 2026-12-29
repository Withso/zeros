import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// Under which thing in the chat the quiet line about a Stop stands.
struct SessionStopLinesTests {
    private static let start = 1_798_103_520_000

    private func snapshot(_ rows: [(id: String, payload: String, after: Int)]) throws -> TranscriptSnapshot {
        let stored = try rows.enumerated().map { index, row in
            try JSONDecoder().decode(CloudIndexedMessage.self, from: JSONEncoder().encode(CloudJSONValue.object([
                "index": .integer(Int64(index)), "msgId": .string(row.id), "kind": "text", "payload": .string(row.payload),
                "createdAt": .integer(Int64(Self.start + row.after * 1000)),
            ])))
        }
        return TranscriptSnapshot(revision: 1, messageCount: rows.count,
                                  rows: Dictionary(uniqueKeysWithValues: stored.map { ($0.index, $0) }), historyState: nil)
    }

    private func message(_ id: String) -> SessionItem {
        .message(SessionMessage(id: id, text: id, attachments: [], sentAt: nil, canEdit: true))
    }

    private func words(_ id: String) -> SessionItem {
        .words(SessionWords(id: id, text: id, blocks: [], turn: nil, isAnswer: true, isWriting: false))
    }

    private let cancelled = #"{"role":"user","text":"q","turnSummary":{"status":"cancelled","endedAt":1798103530000}}"#
    private let plain = #"{"role":"user","text":"q"}"#

    @Test func aLateStopDoesNotMarkACompletedTurn() throws {
        let done = #"{"role":"user","text":"q","turnSummary":{"status":"completed","endedAt":1798103530000}}"#
        let chat = try snapshot([("q1", done, 0), ("a1", plain, 5)])
        let stop = Date(timeIntervalSince1970: Double(Self.start) / 1000 + 11)
        #expect(SessionStopLines.all([message("q1"), words("a1")], chat, stops: [stop], elsewhere: []).isEmpty)
    }

    @Test func yourStopStandsUnderWhatCameBeforeIt() throws {
        let chat = try snapshot([("q1", plain, 0), ("a1", plain, 5), ("q2", plain, 20), ("a2", plain, 25)])
        let items = [message("q1"), words("a1"), message("q2"), words("a2")]
        let stop = Date(timeIntervalSince1970: Double(Self.start) / 1000 + 8)
        #expect(SessionStopLines.all(items, chat, stops: [stop], elsewhere: []) == ["a1": "Stopped by you"])
        #expect(SessionStopLines.all(items, chat, stops: [], elsewhere: []).isEmpty)
    }

    /// The chat was last read before it had your message: the line stands under the message, not above it.
    @Test func aMessageTheChatDoesNotHaveYetCountsToo() throws {
        let chat = try snapshot([("q1", plain, 0), ("a1", plain, 5)])
        let taken = SessionItem.message(SessionMessage(id: "q2", text: "Hi", attachments: [], sentAt: Self.start + 20_000, canEdit: false))
        let stop = Date(timeIntervalSince1970: Double(Self.start) / 1000 + 21)
        let lines = SessionStopLines.all([message("q1"), words("a1"), taken], chat, stops: [stop], elsewhere: [])
        #expect(lines == ["q2": "Stopped by you"])
        let rows = SessionTimelineRow.all([message("q1"), words("a1")], outgoing: [OutgoingMessage(id: "q2", text: "Hi")], stopped: lines)
        #expect(rows.map(\.stopped) == [nil, nil, "Stopped by you"])
    }

    @Test func evenALocalMarkNeedsTheConfirmedStoppingMember() async throws {
        let chat = try snapshot([("q1", cancelled, 0), ("a1", plain, 5)])
        let tap = Date(timeIntervalSince1970: Double(Self.start) / 1000 + 8)
        let report = await SessionStopLines.lines([message("q1"), words("a1")], chat, stops: [tap], elsewhere: [])
        #expect(report.anchors["q1"] == "a1")
    }

    @Test func aStopFromSomewhereElseSaysSo() throws {
        let chat = try snapshot([("q1", cancelled, 0), ("a1", plain, 5), ("q2", plain, 20)])
        let items = [message("q1"), words("a1"), message("q2")]
        #expect(SessionStopLines.all(items, chat, stops: [], elsewhere: ["q1"]) == ["a1": "Stopped on another device"])
        #expect(SessionStopLines.all(items, chat, stops: [], elsewhere: []) == ["a1": "Stopped"])
    }
}
