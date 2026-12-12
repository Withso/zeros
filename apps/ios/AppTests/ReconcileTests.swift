import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct ReconcileTests {
    private static let owner = OrganizationKey(account: FixtureTransport.account,
                                               organizationID: "22222222-2222-4222-8222-222222222222")
    private static let key = ChatCacheKey(workspace: owner.workspace("44444444-4444-4444-8444-444444444444"),
                                          chatID: "live-chat")

    private func opened(_ transport: HistoryScript) async throws -> ChatStore {
        let summary = try #require(try await transport.sessions(Self.key.workspace).result.chats.first)
        let store = ChatStore(key: Self.key, cache: GRDBChatCache.inMemory(), transport: transport, metadata: { _ in summary })
        await store.open()
        #expect(store.transcript.value?.read.snapshot?.revision == 1)
        return store
    }

    @Test func visibleChatReadsANewerRevisionOnceAndIgnoresStaleNotices() async throws {
        let transport = HistoryScript()
        let store = try await opened(transport)
        store.isVisible = true
        await transport.append("Second answer")
        await store.noticed(revision: 1)
        await store.noticed(revision: 2)
        await store.noticed(revision: 2)
        await store.noticed(revision: 1)
        #expect(store.transcript.value?.read.snapshot?.revision == 2)
        #expect(store.transcript.value?.read.snapshot?.messageCount == 4)
        #expect(await transport.reads == [.range(chatId: "live-chat", fromIndex: 0, toIndex: 3),
                                          .since(chatId: "live-chat", revision: 1)])
    }

    @Test func hiddenChatDefersNoticesUntilItIsShownAgain() async throws {
        let transport = HistoryScript()
        let store = try await opened(transport)
        await transport.append("Second answer")
        await store.noticed(revision: 2)
        #expect(await transport.reads.count == 1)
        store.isVisible = true
        await store.open()
        #expect(store.transcript.value?.read.snapshot?.revision == 2)
        #expect(await transport.reads.last == .since(chatId: "live-chat", revision: 1))
    }

    @Test func noticesDuringAReadCoalesceIntoOneFollowUp() async throws {
        let transport = HistoryScript()
        let store = try await opened(transport)
        store.isVisible = true
        await transport.append("Second answer")
        await transport.holdNextSince()
        let first = Task { await store.noticed(revision: 2) }
        await transport.waitForHeldSince()
        await transport.append("Third answer")
        await store.noticed(revision: 3)
        await transport.append("Fourth answer")
        await store.noticed(revision: 4)
        await transport.releaseSince()
        await first.value
        #expect(store.transcript.value?.read.snapshot?.revision == 4)
        #expect(store.transcript.value?.read.snapshot?.messageCount == 6)
        #expect(await transport.reads.dropFirst() == [.since(chatId: "live-chat", revision: 1),
                                                      .since(chatId: "live-chat", revision: 2)])
    }

    @Test func invalidatedChatIgnoresLateNotices() async throws {
        let transport = HistoryScript()
        let store = try await opened(transport)
        store.isVisible = true
        store.invalidate()
        await transport.append("Second answer")
        await store.noticed(revision: 2)
        #expect(await transport.reads.count == 1)
        #expect(store.transcript.value == nil)
    }

    @Test func returningWithinAMinuteReadsOnlyWhatTheStreamAnnouncedMeanwhile() async throws {
        let transport = HistoryScript()
        let scope = OrganizationStores(key: Self.owner, generation: UUID(), transport: transport, cache: GRDBChatCache.inMemory(),
                                       isPersonal: false, now: { Date(timeIntervalSince1970: 0) })
        await scope.workspaces.openWorkspace(Self.key.workspace)
        let route = Route.chat(Self.key)
        #expect(scope.authorizes(route))
        let reads = WorkspaceReads()
        await reads.open(route, in: scope, live: true)
        let store = try #require(scope.chats.store(for: Self.key))
        scope.workspaces.backgrounded()
        reads.hide()
        await reads.open(route, in: scope, live: true)
        #expect(await transport.reads.count == 1)
        #expect(store.isVisible)
        await transport.append("Second answer")
        scope.workspaces.backgrounded()
        reads.hide()
        await store.noticed(revision: 2)
        #expect(await transport.reads.count == 1)
        await reads.open(route, in: scope, live: true)
        #expect(await transport.reads.last == .since(chatId: "live-chat", revision: 1))
        #expect(store.transcript.value?.read.snapshot?.revision == 2)
        #expect(await transport.listReads == 0)
    }
}

/// A chat whose mirror advances under test control. A held `since` answers from the state when it was asked.
private actor HistoryScript: ShellTransport {
    private(set) var reads: [CloudHistoryRequest] = []
    private(set) var listReads = 0
    private var revision = 1
    private var texts = ["Question", "First answer", "Follow-up"]
    private var holding = false
    private var held: CheckedContinuation<Void, Never>?
    private var heldStarted: CheckedContinuation<Void, Never>?

    func append(_ text: String) {
        texts.append(text)
        revision += 1
    }

    func holdNextSince() { holding = true }

    func waitForHeldSince() async {
        if held == nil { await withCheckedContinuation { heldStarted = $0 } }
    }

    func releaseSince() {
        held?.resume()
        held = nil
    }

    private func row(_ index: Int, _ text: String) throws -> [String: Any] {
        let payload = try JSONEncoder().encode(["role": index == 0 ? "user" : "agent", "text": text])
        return ["index": index, "msgId": "row-\(index)", "kind": "text", "payload": String(decoding: payload, as: UTF8.self),
                "createdAt": index]
    }

    private func decode<T: Decodable>(_ object: [String: Any]) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        try decode(["result": ["chats": [["id": "live-chat", "title": "Live session",
                                          "historyCache": ["revision": 1, "messageCount": 3]]], "chatDeletions": []]])
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        reads.append(request)
        guard case let .range(_, from, to) = request else { throw ShellError.missingFixture }
        let bounds = min(from, texts.count)..<min(to, texts.count)
        return try decode(["result": ["revision": revision, "messageCount": texts.count, "fromIndex": bounds.lowerBound,
                                      "toIndex": bounds.upperBound, "rows": try bounds.map { try row($0, texts[$0]) }]])
    }

    func since(_ key: ChatCacheKey, revision from: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        reads.append(.since(chatId: key.chatID, revision: from))
        let current = revision, rows = texts
        if holding {
            holding = false
            await withCheckedContinuation {
                held = $0
                heldStarted?.resume()
                heldStarted = nil
            }
        }
        // Rows are appended one per revision, so revision r holds texts[0..<r + 2].
        let changed = (from + 2)..<rows.count
        return try decode(["result": ["resync": false, "fromRevision": from, "revision": current, "messageCount": rows.count,
                                      "rows": try changed.map { try row($0, rows[$0]) }]])
    }

    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await FixtureTransport().detail(key) }
    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing { try await FixtureTransport().repositories(owner) }
    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse { try await FixtureTransport().identity(for: account) }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        listReads += 1
        return try await FixtureTransport().workspaces(owner, query: query)
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        throw ShellError.missingFixture
    }
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome { .refused("unexpected_send") }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) throws -> CloudPromptStopOutcome {
        throw ShellError.missingFixture
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? { nil }
}
