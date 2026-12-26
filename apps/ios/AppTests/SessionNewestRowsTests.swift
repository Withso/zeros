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

    private func history(_ rows: [String]) throws -> TranscriptSnapshot {
        var all: [Int: CloudIndexedMessage] = [:]
        for (index, text) in rows.enumerated() {
            guard case .object(var fields) = Self.row("m\(index)", text) else { continue }
            fields["index"] = .integer(Int64(index))
            all[index] = try JSONDecoder().decode(CloudIndexedMessage.self, from: JSONEncoder().encode(fields))
        }
        return TranscriptSnapshot(revision: 1, messageCount: rows.count, rows: all, historyState: nil)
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

    @Test func wordsAppearAsTheyAreWritten() async throws {
        let workspace = Workspace(), chat = SessionChat(), before = try history(["go"])
        await workspace.say(["go", "I look"])
        let (news, tell) = AsyncStream.makeStream(of: WorkspaceNews.self)
        let following = Task { await chat.followRows(news, chatID: "chat", calls: workspace, patience: .milliseconds(40)) }
        tell.yield(.connected)
        #expect(await settles { self.texts(chat.newest.over(before)) == ["go", "I look"] })
        await workspace.say(["go", "I look at the row"])
        tell.yield(.changed(kinds: ["messages"], chatIDs: ["another"]))
        tell.yield(.changed(kinds: ["settings"], chatIDs: nil))
        tell.yield(.changed(kinds: ["messages", "chats"], chatIDs: ["chat"]))
        #expect(await settles { self.texts(chat.newest.over(before)) == ["go", "I look at the row"] })
        #expect(await workspace.asked == ["messages.window", "messages.changes"])

        // The turn is over: what stands stays until the history has it, and goes after a while in any case.
        tell.finish()
        await following.value
        #expect(!chat.newest.isHeard)
        #expect(texts(chat.newest.over(before)) == ["go", "I look at the row"])
        let after = try history(["go", "I look at the row", "Done."])
        #expect(texts(chat.newest.over(after)) == ["go", "I look at the row", "Done."])
        #expect(await settles { chat.newest == SessionNewestRows() })
    }

    @Test func aBrokenConnectionKeepsTheWordsAndGoesOn() async throws {
        let workspace = Workspace(), chat = SessionChat(), before = try history(["go"])
        await workspace.say(["go", "One"])
        let (news, tell) = AsyncStream.makeStream(of: WorkspaceNews.self)
        let following = Task { await chat.followRows(news, chatID: "chat", calls: workspace, patience: .seconds(20)) }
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
