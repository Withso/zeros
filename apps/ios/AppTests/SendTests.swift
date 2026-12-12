import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct SendTests {
    private static let key = ChatCacheKey(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111",
                                          organizationID: "22222222-2222-4222-8222-222222222222",
                                          workspaceID: "44444444-4444-4444-8444-444444444444", chatID: "chat")

    private func sender(_ transport: SendScript, journal: GRDBChatCache) -> ChatSender {
        var counter: UInt8 = 0
        return ChatSender(key: Self.key, transport: transport, journal: journal, now: { Date(timeIntervalSince1970: 1) },
                          uuid: {
                              counter += 1
                              return UUID(uuid: (0, 0, 0, 0, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0, counter))
                          }, settleDelay: .zero)
    }

    @Test func aMessageIsSavedWithItsIDBeforeItIsPosted() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        try await sender.send("  Run the parity tests \n", options: SendOptions(agent: .codex, model: "gpt-5"))
        try await waitUntil { await transport.posts.count == 1 }
        let post = try #require(await transport.posts.first)
        #expect(post.savedState == .sending)
        let prompt = try JSONDecoder().decode(CloudPromptRequest.self, from: post.body)
        #expect(prompt.userMessageId == post.savedID && prompt.chatId == "chat" && prompt.agentId == .codex)
        #expect(prompt.model == "gpt-5" && prompt.startedAt == 1000)
        guard case .text(let text, _) = prompt.prompt.first else { Issue.record("Expected text"); return }
        #expect(text == "Run the parity tests")
        try await waitUntil { sender.queue.delivered?.id == post.savedID }
        #expect(try await journal.sendQueue(Self.key).delivered?.id == post.savedID)
    }

    @Test func aLostAnswerIsCheckedByReadingAndNeverPostedAgain() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.answer(.lost)
        let sender = sender(transport, journal: journal)
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { sender.queue.entries.first?.state == .notSent }
        #expect(sender.queue.entries.first?.reason == "not_received")
        #expect(await transport.posts.count == 1)
        #expect(await transport.listReads >= 1)

        // Retry is the person's choice, and it posts the same bytes under the same id.
        let first = try #require(await transport.posts.first)
        await transport.answer(nil)
        await sender.retry(first.savedID)
        try await waitUntil { await transport.posts.count == 2 }
        #expect(await transport.posts.last?.body == first.body)
    }

    @Test func aLostAnswerThatArrivedBecomesTheDeliveredTurn() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.answer(.lost, butSave: true)
        let sender = sender(transport, journal: journal)
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        #expect(sender.queue.entries.isEmpty)
        #expect(await transport.posts.count == 1)
    }

    @Test func stopEndsTheTurnAndKeepsWhatIsQueued() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        try await sender.send("first", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        try await sender.send("second", options: SendOptions())
        await sender.drain()
        #expect(await transport.posts.count == 1)
        #expect(sender.canStop)

        await sender.stopTurn()
        #expect(await transport.stops == [CloudPromptStopRequest(chatId: "chat", throughEpoch: "0")])
        #expect(sender.queue.pausedAfterStop && sender.queue.delivered == nil)
        #expect(sender.queue.entries.map(\.text) == ["second"])
        await sender.drain()
        #expect(await transport.posts.count == 1)

        await sender.resume()
        try await waitUntil { await transport.posts.count == 2 }
    }

    @Test func aBusyChatHoldsTheQueueUntilItsTurnEnds() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("later", options: SendOptions())
        await sender.drain()
        #expect(await transport.posts.isEmpty)
        sender.live = nil
        try await waitUntil { await transport.posts.count == 1 }
    }

    @Test func savedMessagesGoOnAfterARelaunchWithoutDoubleSending() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.hold()
        let first = sender(transport, journal: journal)
        try await first.send("hello", options: SendOptions())
        try await waitUntil { await transport.posts.count == 1 }
        // The app is killed while the post is unanswered.
        first.invalidate()

        let relaunched = sender(transport, journal: journal)
        await relaunched.load()
        #expect(await transport.posts.count == 1)
        #expect(relaunched.queue.entries.first?.state == .notSent)
        await transport.release()
    }

    private func waitUntil(_ condition: @MainActor () async -> Bool) async throws {
        for _ in 0..<200 {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("Timed out")
    }
}

private actor SendScript: ShellTransport {
    struct Post { let body: Data; let savedID: String; let savedState: QueuedSend.State? }
    private let journal: GRDBChatCache
    private let key: ChatCacheKey
    private(set) var posts: [Post] = []
    private(set) var stops: [CloudPromptStopRequest] = []
    private(set) var listReads = 0
    private var receipts: [CloudPromptReceipt] = []
    private var next: CloudSendOutcome?
    private var saveLost = false
    private var held: CheckedContinuation<Void, Never>?
    private var holding = false

    init(journal: GRDBChatCache, key: ChatCacheKey) {
        self.journal = journal
        self.key = key
    }

    func answer(_ outcome: CloudSendOutcome?, butSave: Bool = false) {
        next = outcome
        saveLost = butSave
    }

    func hold() { holding = true }
    func release() { held?.resume(); held = nil }

    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        let saved = try? await journal.sendQueue(key)
        let prompt = try? JSONDecoder().decode(CloudPromptRequest.self, from: body)
        let id = prompt?.userMessageId ?? ""
        posts.append(Post(body: body, savedID: id, savedState: saved?.entries.first { $0.id == id }?.state))
        if holding { await withCheckedContinuation { held = $0 } }
        let receipt = try! JSONDecoder().decode(CloudPromptReceipt.self, from: JSONSerialization.data(withJSONObject: [
            "workspaceId": key.workspace.workspaceID, "chatId": key.chatID, "userMessageId": id,
            "sequence": String(receipts.count + 1), "epoch": "0", "acceptedAt": "2026-01-01T00:00:00.000Z",
            "workspaceState": "running",
        ]))
        if let next {
            if saveLost { receipts.append(receipt) }
            return next
        }
        receipts.append(receipt)
        return .accepted(receipt)
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse {
        listReads += 1
        let after = Int(query.after) ?? 0
        let items = try receipts.filter { (Int($0.sequence) ?? 0) > after }.prefix(query.limit).map { receipt in
            ["receipt": try JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt)), "state": "queued",
             "payload": NSNull(), "cancelRequested": false] as [String: Any]
        }
        let page: [String: Any] = ["epoch": String(stops.count), "items": items, "nextAfter": NSNull(), "queueRevision": 1]
        return try JSONDecoder().decode(CloudPromptListResponse.self, from: JSONSerialization.data(withJSONObject: page))
    }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) throws -> CloudPromptStopOutcome {
        stops.append(stop)
        return .epochAdvanced
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) throws -> CloudHistoryReply<TranscriptRange> {
        throw ShellError.missingFixture
    }
    func since(_ key: ChatCacheKey, revision: Int) throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        throw ShellError.missingFixture
    }
    func detail(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { throw ShellError.missingFixture }
    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing { throw ShellError.missingFixture }
    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse { throw ShellError.missingFixture }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse {
        throw ShellError.missingFixture
    }
    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        throw ShellError.missingFixture
    }
}
