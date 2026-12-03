import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct StoreTests {
    @Test func exactKeyReadsCoalesceAndInvalidationFencesLateCompletion() async throws {
        let gate = Gate()
        let read = Resource<Int>()
        let first = try #require(read.start { await gate.value() })
        await gate.started()
        let second = try #require(read.start { Issue.record("duplicate read"); return 2 })
        #expect(first == second)
        read.invalidate()
        gate.finish(1)
        await first.value
        await second.value
        #expect(read.value == nil)
        #expect(!read.failed)
    }

    @Test func refreshRetainsConfirmedValueThroughFailureAndCancellation() async {
        let read = Resource<Int>()
        await read.load { 1 }
        await read.load { throw URLError(.notConnectedToInternet) }
        #expect(read.value == 1 && read.failed)
        await read.load { throw CancellationError() }
        #expect(read.value == 1 && !read.failed)
    }

    @Test func switchingOrganizationsReplacesScopeEvenWhenReturningToFirst() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let first = try #require(app.session.scope)
        await first.workspaces.load()
        let document = try #require(first.workspaces.documents.first)
        let route = Route.workspace(first.key.workspace(document.id))
        #expect(first.authorizes(route))
        let workspace = first.key.workspace(document.id)
        await first.workspaces.loadSessions(in: workspace)
        let chatID = try #require(first.workspaces.sessions(in: workspace)?.value?.chats.first?.id)
        let key = ChatCacheKey(workspace: workspace, chatID: chatID)
        let chat = try #require(first.chats.store(for: key))
        #expect(chat.metadata?.id == chatID)
        chat.selection.model = "fixture-model"
        await chat.loadQueue()
        #expect(chat.queue.value?.everyoneInChat.isEmpty == true)
        #expect(first.chats.store(for: key)?.selection.model == "fixture-model")
        let secondID = try #require(app.session.organizations.first { $0.id != first.key.organizationID }?.id)
        app.session.select(secondID)
        let second = try #require(app.session.scope)
        #expect(!second.authorizes(route))
        #expect(first.workspaces.documents.isEmpty)
        #expect(chat.queue.value == nil && chat.metadata == nil && chat.selection.model == nil)
        await second.workspaces.load()
        #expect(second.workspaces.documents.isEmpty)
        app.session.select(first.key.organizationID)
        let again = try #require(app.session.scope)
        #expect(again !== first && again.workspaces.documents.isEmpty)
        await again.workspaces.load()
        #expect(again.authorizes(route))
        #expect(!first.authorizes(route))
    }

    @Test func routesRoundTripWithFullOwnerAndChatIdentity() throws {
        let key = ChatCacheKey(environment: "fixture", accountID: "viewer", organizationID: "org",
                               workspaceID: "workspace", chatID: "session")
        let route = Route.chat(key)
        #expect(try JSONDecoder().decode(Route.self, from: JSONEncoder().encode(route)) == route)
    }

    @Test func latePageCannotRestoreWorkspaceAfterAccountRoundTrip() async throws {
        let gate = Gate()
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in
            _ = await gate.value()
            return try await fixture.workspaces(owner, query: query)
        }
        var account = FixtureTransport.account
        let store = SessionStore(transport: transport, credentials: { account }, cache: GRDBChatCache.inMemory(),
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        let original = try #require(store.scope)
        let pending = Task { await original.workspaces.load() }
        await gate.started()
        account = .init(environment: "other", accountID: account.accountID)
        await store.open()
        #expect(store.scope == nil && store.identity.failed)
        account = FixtureTransport.account
        await store.open()
        let replacement = try #require(store.scope)
        gate.finish(1)
        await pending.value
        #expect(original !== replacement)
        #expect(original.workspaces.documents.isEmpty && replacement.workspaces.documents.isEmpty)
    }

    @Test func emptyPageAdvancesOpaqueCursorWithoutLosingDocumentsOrMixingFilters() async throws {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let transport = ListTransport { owner, query in
            if query.archived == .exclude && query.cursor == nil {
                return try JSONDecoder().decode(CloudWorkspaceListResponse.self, from:
                    Data(#"{"teamSharing":1,"workspaces":[],"nextCursor":"next+1"}"#.utf8))
            }
            let first = CloudWorkspaceListQuery(organizationId: owner.organizationID, archived: query.archived)
            return try await fixture.workspaces(owner, query: first)
        }
        let now = Date(timeIntervalSince1970: 45)
        let store = WorkspaceStore(owner: owner, transport: transport, now: { now })
        await store.load()
        #expect(store.documents.isEmpty && store.page?.value?.nextCursor == "next+1")
        await store.load(next: true)
        let document = try #require(store.documents.first)
        #expect(store.page?.value?.confirmedAt == now)
        #expect(document.access(for: owner.account.accountID).allowsExecution == false)
        await store.load(next: true)
        store.filter.archived = .only
        #expect(store.page == nil)
        await store.load()
        #expect(store.documents.isEmpty)
        #expect(store.document(owner.workspace(document.id))?.name == document.name)
        store.filter.archived = .exclude
        #expect(store.documents.map(\.id) == [document.id])
        #expect(await transport.queries.map(\.cursor) == [nil, "next+1", nil])
        #expect(await transport.queries.map(\.archived) == [.exclude, .exclude, .only])
    }

    @Test func chatRetentionDoesNotDuplicateLiveStoresOrMixOwners() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
        let registry = ChatRegistry(owner: owner, cache: GRDBChatCache.inMemory(), transport: FixtureTransport(),
                                    metadata: { _ in nil }, capacity: 1)
        let key = ChatCacheKey(workspace: owner.workspace("one"), chatID: "same-id")
        let other = ChatCacheKey(workspace: owner.workspace("two"), chatID: key.chatID)
        let first = try #require(registry.store(for: key))
        weak var evicted: ChatStore?
        evicted = registry.store(for: other)
        #expect(evicted !== first)
        #expect(registry.store(for: key) === first)
        #expect(evicted == nil)
        let foreign = ChatCacheKey(environment: "production", accountID: owner.account.accountID,
                                   organizationID: owner.organizationID, workspaceID: "one", chatID: key.chatID)
        #expect(registry.store(for: foreign) == nil)
        await first.open()
        #expect(first.transcript.value?.key == key)
        registry.invalidate()
        await first.open()
        #expect(registry.store(for: key) == nil && first.transcript.value == nil)
    }
}

private actor ListTransport: ShellTransport {
    let list: @Sendable (OrganizationKey, CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse
    var queries: [CloudWorkspaceListQuery] = []

    init(list: @escaping @Sendable (OrganizationKey, CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse) {
        self.list = list
    }

    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse {
        try await FixtureTransport().identity(for: account)
    }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        queries.append(query)
        return try await list(owner, query)
    }

    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        throw ShellError.missingFixture
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse {
        throw ShellError.missingFixture
    }
}

@MainActor
private final class Gate {
    var continuation: CheckedContinuation<Int, Never>?
    var onStart: CheckedContinuation<Void, Never>?

    func value() async -> Int {
        await withCheckedContinuation {
            continuation = $0
            onStart?.resume()
        }
    }

    func started() async {
        if continuation == nil { await withCheckedContinuation { onStart = $0 } }
    }

    func finish(_ value: Int) { continuation?.resume(returning: value) }
}
