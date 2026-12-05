import Foundation
import ZerosCore

nonisolated enum CloudReadFailure: Error, Equatable {
    case maintenance(retryAfter: TimeInterval?), unavailable, transient
}

actor LiveTransport: ShellTransport {
    private let api: URL
    private let auth: AuthSession
    private let stopped: @Sendable (AuthFailure) async -> Void

    init(config: NativeAuthConfig, auth: AuthSession, stopped: @escaping @Sendable (AuthFailure) async -> Void) {
        api = config.api
        self.auth = auth
        self.stopped = stopped
    }

    private var list: URL { api.appending(path: "v1/cloud-v2/workspaces") }

    private func workspace(_ key: ChatCacheKey.Workspace) throws -> URL {
        guard UUID(uuidString: key.workspaceID) != nil else { throw ShellError.mismatchedOwner }
        return list.appending(component: key.workspaceID)
    }

    private func read<T: Decodable & Sendable>(_ route: CloudReadRoute, _ request: URLRequest,
                                              _ owner: ChatCacheKey.Account) async throws -> T {
        do {
            let data = try await auth.cloudRead(request, owner: owner, route: route)
            return try JSONDecoder().decode(T.self, from: data)
        } catch let error as AuthFailure {
            switch error {
            case .upgradeRequired, .clientDisabled: await stopped(error)
            default: break
            }
            throw error
        } catch let error as AuthHTTPError {
            if error.status == 409 {
                if let code = error.code { throw CloudRefusal(status: 409, code: code) }
                throw CloudReadFailure.unavailable
            }
            if error.status == 503, error.code == "maintenance" { throw CloudReadFailure.maintenance(retryAfter: error.retryAfter) }
            if error.isTransient { throw CloudReadFailure.transient }
            throw error
        }
    }

    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse {
        let me: CloudMeResponse = try await read(.me, URLRequest(url: api.appending(path: "v1/me")), account)
        guard me.user.id == account.accountID else { throw ShellError.mismatchedOwner }
        return me
    }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        guard query.organizationId == owner.organizationID else { throw ShellError.mismatchedOwner }
        let page: CloudWorkspaceListResponse = try await read(.list, query.request(to: list), owner.account)
        guard page.workspaces.allSatisfy({ $0.organizationId == owner.organizationID }) else { throw ShellError.mismatchedOwner }
        return page
    }

    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        let result: CloudWorkspaceResponse = try await read(.detail, URLRequest(url: workspace(key)), key.account)
        guard result.workspace.id == key.workspaceID, result.workspace.organizationId == key.organizationID else {
            throw ShellError.mismatchedOwner
        }
        return result
    }

    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        let url = api.appending(path: "v1/cloud-v2/organizations").appending(component: owner.organizationID)
            .appending(path: "computer/repositories")
        return try await read(.repositories, URLRequest(url: url), owner.account)
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        guard query.chatId == key.chatID else { throw ShellError.mismatchedOwner }
        let request = try query.request(to: workspace(key.workspace).appending(component: "prompts"))
        let result: CloudPromptListResponse = try await read(.prompts, request, key.workspace.account)
        guard result.items.allSatisfy({ $0.receipt.chatId == key.chatID && $0.receipt.workspaceId == key.workspace.workspaceID })
        else { throw ShellError.mismatchedOwner }
        return result
    }

    private func history<T>(_ route: CloudReadRoute, _ op: CloudHistoryRequest,
                            _ key: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<T> {
        var request = try URLRequest(url: workspace(key).appending(component: "history"))
        request.httpMethod = "POST"
        request.httpBody = try JSONEncoder().encode(op)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let reply: CloudHistoryReply<T> = try await read(route, request, key.account)
        if let owner = reply.workspace, owner.id != key.workspaceID || owner.organizationId != key.organizationID {
            throw ShellError.mismatchedOwner
        }
        return reply
    }

    func sessions(_ key: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        try await history(.sessions, .chatsList, key)
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        guard case .range(let chat, _, _) = request, chat == key.chatID else { throw ShellError.mismatchedOwner }
        return try await history(.range, request, key.workspace)
    }

    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        try await history(.since, .since(chatId: key.chatID, revision: revision), key.workspace)
    }
}
