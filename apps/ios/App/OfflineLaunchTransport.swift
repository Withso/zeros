#if DEBUG
import Foundation
import ZerosCore

/// `-fixture-offline-launch`: the phone has no connection as the app opens, so nothing answers. An earlier launch
/// saved the fixture's account, Home's lists and every workspace with its chats at 9:12, and the app opens on that copy
/// (Access board, Opening the app; Home board, Offline).
actor OfflineLaunchTransport: ShellTransport {
    static let enabled = ProcessInfo.processInfo.arguments.contains("-fixture-offline-launch")
    /// When the earlier launch read what it saved: 9:12 on the fixture's day, in the phone's own time zone.
    static let savedAt = Calendar.current.date(bySettingHour: 9, minute: 12, second: 0, of: Date(timeIntervalSince1970: 0))
        ?? Date(timeIntervalSince1970: 9 * 3600 + 12 * 60)
    private let saved: Task<Void, Never>

    init(saving fixture: FixtureTransport, into cache: any AppCache) {
        saved = Task { await Self.save(fixture, into: cache) }
    }

    /// No answer comes, but only once the earlier launch's copy is in place, as it would be on the phone.
    private func unreachable() async throws -> Never {
        await saved.value
        throw URLError(.notConnectedToInternet)
    }

    private static func save(_ fixture: FixtureTransport, into cache: any AppCache) async {
        let account = FixtureTransport.account
        guard let me = try? await fixture.identity(for: account), let organization = me.organizations.first else { return }
        await SavedIdentity.save(me, cache, account, at: savedAt)
        let owner = OrganizationKey(account: account, organizationID: organization.id)
        let copy = SavedCopy(journal: cache, owner: owner)
        var opened: [CloudWorkspaceDocument] = []
        for archived in [CloudWorkspaceListQuery.Archived.exclude, .only] {
            let query = CloudWorkspaceListQuery(organizationId: owner.organizationID, archived: archived)
            guard let reply = try? await fixture.workspaces(owner, query: query) else { continue }
            let rows = query.workspaces(in: reply)
            await copy.save(rows, at: savedAt, filter: ListFilter(archived: archived))
            if archived == .exclude { opened = rows }
        }
        // The workspaces on Home were opened then too, so each opens on what was said there.
        let reader = TranscriptReader(transport: fixture, cache: cache)
        for row in opened {
            let key = owner.workspace(row.id)
            if let detail = try? await fixture.detail(key) {
                await copy.save(.available(detail.workspace), of: row.id, at: savedAt)
            }
            guard let sessions = try? await fixture.sessions(key) else { continue }
            await copy.save(sessions.result, of: row.id, at: savedAt)
            for chat in sessions.result.chats {
                guard let base = try? await cache.read(ChatCacheKey(workspace: key, chatID: chat.id)) else { continue }
                _ = try? await reader.read(base, count: chat.historyCache?.messageCount, older: false)
            }
        }
    }

    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse { try await unreachable() }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        try await unreachable()
    }
    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await unreachable() }
    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        try await unreachable()
    }
    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        try await unreachable()
    }
    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        try await unreachable()
    }
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        try await unreachable()
    }
    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing { try await unreachable() }
    func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions? { try await unreachable() }
    func branches(_ owner: OrganizationKey, repository: String) async throws -> [CloudSourceBranches.Branch] {
        try await unreachable()
    }
    func createWorkspace(_ owner: OrganizationKey, _ request: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply {
        try await unreachable()
    }
    func openBridge(_ key: ChatCacheKey.Workspace) async throws -> any BridgeSocket { try await unreachable() }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        try await unreachable()
    }
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        await saved.value
        return .neverLeft
    }
}
#endif
