#if DEBUG
import SwiftUI
import ZerosCore

/// A tap from the screen test lets the next answer through. A slow test never misses an answer.
@MainActor @Observable final class OpeningReplies {
    static let shared = OpeningReplies()
    var reads = 0
    var showedLines = false
    private(set) var step = 0
    private var waiting: [Int: [CheckedContinuation<Void, Never>]] = [:]

    func wait(for event: Int) async {
        guard step < event else { return }
        await withCheckedContinuation { waiting[event, default: []].append($0) }
    }

    func advance() {
        step += 1
        if FixtureTransport.openingReconnect, step == 1 { FixtureTransport.openingPath.continuation.yield(true) }
        waiting.removeValue(forKey: step)?.forEach { $0.resume() }
    }
}

struct OpeningControl: View {
    let online: Bool

    var body: some View {
        if FixtureTransport.holdsList || FixtureTransport.openingReconnect || FixtureTransport.openingNews
            || FixtureTransport.populated || FixtureTransport.openingDeleted || FixtureTransport.dockFailure
            || FixtureDock.stream || FixtureDock.question {
            let replies = OpeningReplies.shared
            Button(action: replies.advance) { Color.clear.frame(width: 32, height: 32).contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .accessibilityIdentifier("opening-event")
                .accessibilityValue(Text(verbatim: "\(online ? "online" : "offline") \(replies.reads)\(replies.showedLines ? " lines" : "")"))
                .padding(.top, 70)
        }
    }
}

extension FixtureTransport {
    /// Two launches of the same example account share a store and a last chat, isolated from other tests.
    static let openingCache = ProcessInfo.processInfo.environment["OPENING_CACHE"].flatMap(UUID.init(uuidString:))
        .map { "fixture-" + $0.uuidString }
    static let dockFailure = ProcessInfo.processInfo.arguments.contains("-fixture-dock-failure")
    static let openingDeleted = ProcessInfo.processInfo.arguments.contains("-fixture-opening-deleted")
    static let openingNews = ProcessInfo.processInfo.arguments.contains("-fixture-opening-news")
    static let openingReconnect = ProcessInfo.processInfo.arguments.contains("-fixture-opening-reconnect")
    static let openingPath = AsyncStream.makeStream(of: Bool.self)
    static let longChat = ProcessInfo.processInfo.arguments.contains("-fixture-opening-long")
    static let zero = ProcessInfo.processInfo.arguments.contains("-fixture-opening-zero")
    static let populated = ProcessInfo.processInfo.arguments.contains("-fixture-opening-populated")

    @MainActor static func openingRequest(list: Bool) async throws {
        let replies = OpeningReplies.shared
        if holdsList, list {
            if listExample == "paste" { UIPasteboard.general.string = String(repeating: "line ", count: 700) }
            replies.reads += 1
            await replies.wait(for: 1)
            if listExample == "failure" { throw URLError(.timedOut) }
        }
        if openingNews { await replies.wait(for: 1) }
        if populated { await replies.wait(for: 2) }
        guard openingReconnect, list == ProcessInfo.processInfo.arguments.contains("-fixture-opening-miss") else { return }
        replies.reads += 1
        if replies.reads == 1 {
            if ProcessInfo.processInfo.arguments.contains("-fixture-opening-late") { await replies.wait(for: 2) }
            throw URLError(.notConnectedToInternet)
        }
        if replies.reads == 2, list { throw URLError(.timedOut) }
    }

    @MainActor static func openingRange() async throws {
        if zero { throw URLError(.timedOut) }
        if populated {
            OpeningReplies.shared.reads += 1
            await OpeningReplies.shared.wait(for: 1)
        }
    }

    func openingChats(_ chats: inout [[String: Any]]) {
        let id = Self.longChat ? "chat-2" : "chat-1"
        guard Self.openingCache != nil, let index = chats.firstIndex(where: { $0["id"] as? String == id }) else { return }
        let count = Self.longChat ? 503 : 2
        if Self.zero || Self.populated {
            chats[index]["updatedAt"] = 1_800_000_000_000
            chats[index]["historyCache"] = ["revision": Self.zero ? 1 : 2, "messageCount": Self.zero ? 0 : 3]
        } else {
            chats[index]["historyCache"] = ["revision": Self.openingNews ? 2 : 1, "messageCount": Self.openingNews ? count + 1 : count]
        }
        if Self.openingNews { chats[index]["title"] = "Revised plan" }
    }

    @MainActor static func news() async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        let replies = OpeningReplies.shared
        replies.reads += 1
        if openingDeleted {
            await replies.wait(for: 1)
            throw CloudRefusal(status: 404, code: "chat_not_found")
        }
        await replies.wait(for: 2)
        let count = longChat ? 503 : 2
        let row: [String: Any] = ["index": count, "msgId": "plan-3", "kind": "text", "createdAt": 1_700_000_000_002,
                                  "payload": #"{"role":"user","text":"The tests passed."}"#]
        let data = try JSONSerialization.data(withJSONObject: ["result": ["resync": false, "revision": 2, "fromRevision": 1,
                                                                        "messageCount": count + 1, "rows": [row]]])
        return try JSONDecoder().decode(CloudHistoryReply<CloudMessageDeltaResult>.self, from: data)
    }
}
#endif
