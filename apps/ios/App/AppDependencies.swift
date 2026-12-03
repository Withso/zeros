import Foundation
import Observation
import ZerosCore

nonisolated struct OrganizationKey: Codable, Hashable, Sendable {
    let account: ChatCacheKey.Account
    let organizationID: String

    func workspace(_ id: String) -> ChatCacheKey.Workspace {
        .init(account: account, organizationID: organizationID, workspaceID: id)
    }
}

nonisolated enum Route: Hashable, Codable {
    case newWorkspace(OrganizationKey)
    case workspace(ChatCacheKey.Workspace)
    case chat(ChatCacheKey)
}

protocol ShellTransport: Actor {
    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse
    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing
    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse
    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult>
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse
}

@MainActor
struct AppDependencies {
    let session: SessionStore

    init(transport: any ShellTransport, credentials: @escaping () -> ChatCacheKey.Account,
         cache: any ChatCache, now: @escaping () -> Date, uuid: @escaping () -> UUID) {
        session = SessionStore(transport: transport, credentials: credentials, cache: cache, now: now, uuid: uuid)
    }

    static func fixture() -> Self {
        var counter: UInt32 = 0
        return Self(transport: FixtureTransport(), credentials: { FixtureTransport.account },
                    cache: GRDBChatCache.inMemory(), now: { Date(timeIntervalSince1970: 0) }, uuid: {
                        counter += 1
                        return UUID(uuid: (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                                           UInt8(truncatingIfNeeded: counter >> 24), UInt8(truncatingIfNeeded: counter >> 16),
                                           UInt8(truncatingIfNeeded: counter >> 8), UInt8(truncatingIfNeeded: counter)))
                    })
    }
}

@MainActor @Observable
final class SessionStore {
    private let transport: any ShellTransport
    private let credentials: () -> ChatCacheKey.Account
    private let cache: any ChatCache
    private let now: () -> Date
    private let uuid: () -> UUID
    private var account: ChatCacheKey.Account?
    private(set) var identity = Resource<CloudMeResponse>()
    private(set) var scope: OrganizationStores?
    var organizations: [CloudOrganizationSummary] { identity.value?.organizations ?? [] }

    init(transport: any ShellTransport, credentials: @escaping () -> ChatCacheKey.Account, cache: any ChatCache,
         now: @escaping () -> Date, uuid: @escaping () -> UUID) {
        self.transport = transport
        self.credentials = credentials
        self.cache = cache
        self.now = now
        self.uuid = uuid
    }

    func open() async {
        let current = credentials()
        if account != current {
            scope?.invalidate()
            scope = nil
            identity.invalidate()
            identity = Resource()
            account = current
        }
        let request = identity
        if request.value == nil {
            await request.load { [transport] in
                let result = try await transport.identity(for: current)
                guard result.user.id == current.accountID else { throw ShellError.mismatchedOwner }
                return result
            }
        }
        guard identity === request, scope == nil, let id = organizations.first?.id else { return }
        select(id)
    }

    func select(_ id: String) {
        guard let account, let organization = organizations.first(where: { $0.id == id }), scope?.key.organizationID != id else { return }
        scope?.invalidate()
        scope = OrganizationStores(key: OrganizationKey(account: account, organizationID: id),
                                   generation: uuid(), transport: transport, cache: cache, isPersonal: organization.isPersonal, now: now)
    }
}

enum ShellError: Error { case mismatchedOwner, missingFixture }

@MainActor
final class OrganizationStores {
    let key: OrganizationKey
    let generation: UUID
    let workspaces: WorkspaceStore
    let chats: ChatRegistry
    private var valid = true

    init(key: OrganizationKey, generation: UUID, transport: any ShellTransport, cache: any ChatCache,
         isPersonal: Bool, now: @escaping () -> Date) {
        self.key = key
        self.generation = generation
        let workspaces = WorkspaceStore(owner: key, transport: transport, isPersonal: isPersonal, now: now)
        self.workspaces = workspaces
        chats = ChatRegistry(owner: key, cache: cache, transport: transport, metadata: workspaces.session)
    }

    func authorizes(_ route: Route) -> Bool {
        guard valid else { return false }
        switch route {
        case .newWorkspace(let owner): return owner == key
        case .workspace(let workspace): return key.workspace(workspace.workspaceID) == workspace
        case .chat(let chat): return workspaces.session(chat) != nil
        }
    }

    func invalidate() {
        valid = false
        workspaces.invalidate()
        chats.invalidate()
    }
}
