#if DEBUG
import Foundation
import ZerosCore

extension FixtureTransport {
    /// Two launches of the same example account share a store and a last chat, isolated from other tests.
    static let openingCache = ProcessInfo.processInfo.environment["OPENING_CACHE"].flatMap(UUID.init(uuidString:))
        .map { "fixture-" + $0.uuidString }
    static let openingNews = ProcessInfo.processInfo.arguments.contains("-fixture-opening-news")
    static let openingReconnect = ProcessInfo.processInfo.arguments.contains("-fixture-opening-reconnect")
    static let openingPath = AsyncStream.makeStream(of: Bool.self)
    static let historyStarted = AsyncStream.makeStream(of: Void.self)

    func openingDetail() async throws {
        if Self.openingNews {
            // Hold the workspace reply until the phone asks for news of the saved chat.
            for await _ in Self.historyStarted.stream { break }
        }
        try openingRequest(list: false)
    }

    func openingRequest(list: Bool) throws {
        guard Self.openingReconnect, list == ProcessInfo.processInfo.arguments.contains("-fixture-opening-miss") else { return }
        openingReads += 1
        if openingReads == 1 {
            Task {
                try await Task.sleep(for: .seconds(list ? 10 : 5))
                Self.openingPath.continuation.yield(true)
            }
            throw URLError(.notConnectedToInternet)
        }
        if openingReads == 2, list {
            throw URLError(.timedOut)
        }
    }

    func openingChats(_ chats: inout [[String: Any]]) {
        guard Self.openingCache != nil, let index = chats.firstIndex(where: { $0["id"] as? String == "chat-1" }) else { return }
        chats[index]["historyCache"] = Self.openingNews ? ["revision": 2, "messageCount": 3] : ["revision": 1, "messageCount": 2]
        if Self.openingNews { chats[index]["title"] = "Revised plan" }
    }

    func news() async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        Self.historyStarted.continuation.yield()
        try await Task.sleep(for: .seconds(8))
        let row: [String: Any] = ["index": 2, "msgId": "plan-3", "kind": "text", "createdAt": 1_700_000_000_002,
                                  "payload": #"{"role":"user","text":"The tests passed."}"#]
        let data = try JSONSerialization.data(withJSONObject: ["result": ["resync": false, "revision": 2, "fromRevision": 1,
                                                                        "messageCount": 3, "rows": [row]]])
        return try JSONDecoder().decode(CloudHistoryReply<CloudMessageDeltaResult>.self, from: data)
    }
}
#endif
