import CryptoKit
import Foundation
import Testing
@testable import ZerosCore

struct RemoteIsolationTests {
    @Test func cloudKeepsItsRequestsAndAccountFiles() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = GRDBChatCache(directory: root)
        let key = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                               workspaceID: HistoryFixture.workspace, chatID: HistoryFixture.chat)
        let row = CloudIndexedMessage(index: 0, msgId: "prompt", kind: "text", payload: "{}", createdAt: 10)
        let snapshot = TranscriptSnapshot(revision: 1, messageCount: 1, rows: [0: row], historyState: nil)
        let cold = try await cache.read(key)
        try #require(try await cache.commit(snapshot, replacing: cold) == .committed)
        let folder = SHA256.hash(data: Data(#"["alpha","person"]"#.utf8)).map { String(format: "%02x", $0) }.joined()
        let files = try contents(root)
        let expected = folder + "/transcript.sqlite"
        let compatible = files[expected] != nil && Set(files.keys).isSubset(of: [expected, expected + "-wal", expected + "-shm"])
        #expect(compatible)
        let source = try RemoteRequestPolicy(scope: HistoryFixture.scope(),
            capabilities: .init(kind: .mac, catalog: HistoryFixture.catalog(["chats.history"])), current: { false }) { _ in
            Issue.record("Unexpected request")
            throw RemoteError.invalid
        }
        await #expect(throws: RemoteError.self) { _ = try await RemoteHistory(source).newest() }
        let unchanged = try contents(root) == files
        #expect(unchanged)
        let reopened = try await GRDBChatCache(directory: root).read(key)
        let same = reopened.key == key && reopened.snapshot == snapshot && reopened.generation == cold.generation
        #expect(same)
        let requests: [CloudHistoryRequest] = [
            .chatsList, .window(chatId: "chat-42", limit: 50, before: 0),
            .older(chatId: "chat-42", beforeMsgId: "message-100", limit: 50),
            .range(chatId: "chat-42", fromIndex: 1, toIndex: 3), .since(chatId: "chat-42", revision: 5)
        ]
        let names = ["chats-list", "messages-window", "messages-window-older", "messages-range", "messages-since"]
        let expectedRequests = try names.map { name in
            let url = try #require(Bundle.module.url(forResource: "history-\(name)-request", withExtension: "json", subdirectory: "Fixtures"))
            return try JSONDecoder().decode(CloudJSONValue.self, from: Data(contentsOf: url))
        }
        let matches = try JSONDecoder().decode([CloudJSONValue].self, from: JSONEncoder().encode(requests)) == expectedRequests
        #expect(matches)
    }

    private func contents(_ root: URL) throws -> [String: Data] {
        var files = [String: Data]()
        for name in try FileManager.default.subpathsOfDirectory(atPath: root.path) {
            let file = root.appending(path: name)
            if try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
                files[name] = try Data(contentsOf: file)
            }
        }
        return files
    }
}

private actor CloudRangeRecorder {
    private(set) var reads = [CloudJSONValue]()

    func read(_ request: CloudHistoryRequest) throws -> TranscriptRange {
        reads.append(try JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(request)))
        guard case .range(let chat, let start, let end) = request, chat == "chat-42",
              start >= 0, start <= end, end <= 503 else { throw WholeChat.Failure.unreadable }
        let rows = (start..<end).map { CloudIndexedMessage(index: $0, msgId: "row-\($0)", kind: "text", payload: "{}", createdAt: $0) }
        return TranscriptRange(revision: 1, messageCount: 503, indices: start..<end, rows: rows, historyState: nil)
    }
}

extension RemoteIsolationTests {
    @Test func cloudReadsTheCountThenRangesFromNewestToOldest() async throws {
        let recorder = CloudRangeRecorder()
        let chat = try await WholeChat.read("chat-42", held: nil) { try await recorder.read($0) }
        let expected: [CloudJSONValue] = [
            ["op": "messages.range", "params": ["chatId": "chat-42", "fromIndex": 0, "toIndex": 0]],
            ["op": "messages.range", "params": ["chatId": "chat-42", "fromIndex": 3, "toIndex": 503]],
            ["op": "messages.range", "params": ["chatId": "chat-42", "fromIndex": 0, "toIndex": 3]]
        ]
        #expect(await recorder.reads == expected)
        #expect(chat.rows.map(\.msgId) == (0..<503).map { "row-\($0)" })
        #expect(!chat.isCut)
    }
}
