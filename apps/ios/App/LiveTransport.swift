import Foundation
import ZerosCore

nonisolated enum CloudReadFailure: Error, Equatable {
    case maintenance(retryAfter: TimeInterval?), unavailable, transient
}

actor LiveTransport: ShellTransport {
    let api: URL
    private let auth: AuthSession
    private let stopped: @Sendable (AuthFailure) async -> Void

    init(config: NativeAuthConfig, auth: AuthSession, stopped: @escaping @Sendable (AuthFailure) async -> Void) {
        api = config.api
        self.auth = auth
        self.stopped = stopped
    }

    private var list: URL { api.appending(path: "v1/cloud-v2/workspaces") }

    func workspace(_ key: ChatCacheKey.Workspace) throws -> URL {
        guard UUID(uuidString: key.workspaceID) != nil else { throw ShellError.mismatchedOwner }
        return list.appending(component: key.workspaceID)
    }

    func read<T: Decodable & Sendable>(_ route: CloudReadRoute, _ request: URLRequest,
                                       _ owner: ChatCacheKey.Account, beforeSend: @Sendable () throws -> Void = {}) async throws -> T {
        do {
            let data = try await auth.cloudRead(request, owner: owner, route: route, beforeSend: beforeSend)
            return try JSONDecoder().decode(T.self, from: data)
        } catch let error as AuthFailure {
            switch error {
            case .upgradeRequired, .clientDisabled: await stopped(error)
            default: break
            }
            throw error
        } catch let error as AuthHTTPError {
            if error.status == 404, error.code == "chat_not_found" {
                throw CloudRefusal(status: 404, code: "chat_not_found")
            }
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

    func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions? {
        let options: CloudAgentOptions
        do {
            var request = URLRequest(url: try workspace(key).appending(component: "agent-options"))
            request.setValue("prompt-speed-v1, plan-usage-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
            options = try await read(.agentOptions, request, key.account)
        } catch let error as AuthHTTPError where error.status == 404 {
            // A server before this route answers 404, as one does for a workspace you can't reach; either way the chat
            // keeps its own agent and a send is judged by the server.
            return nil
        }
        guard options.workspaceId.lowercased() == key.workspaceID.lowercased() else { throw ShellError.mismatchedOwner }
        return options
    }

    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        let url = api.appending(path: "v1/cloud-v2/organizations").appending(component: owner.organizationID)
            .appending(path: "computer/repositories")
        return try await read(.repositories, URLRequest(url: url), owner.account)
    }

    func repositoryIcons(_ owner: OrganizationKey) async throws -> RepositoryIconList {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        let url = api.appending(path: "v1/cloud-v2/organizations").appending(component: owner.organizationID)
            .appending(component: "repository-icons")
        return try await read(.repositoryIcons, URLRequest(url: url), owner.account)
    }

    func accountPicture(_ account: String) async throws -> RepositoryPicture? { try await AccountPictures.read(account) }

    func branches(_ owner: OrganizationKey, repository: String) async throws -> [CloudSourceBranches.Branch] {
        let parts = repository.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard UUID(uuidString: owner.organizationID) != nil, parts.count == 2,
              CloudWorkspaceCreateRequest(organizationId: owner.organizationID, repository: repository).isValid
        else { throw ShellError.mismatchedOwner }
        let url = api.appending(path: "v1/cloud-v2/organizations").appending(component: owner.organizationID)
            .appending(path: "github/repositories").appending(component: parts[0]).appending(component: parts[1])
            .appending(component: "branches")
        do {
            let reply: CloudSourceBranches = try await read(.branches, URLRequest(url: url), owner.account)
            return reply.branches
        } catch let error as AuthHTTPError where (400..<500).contains(error.status) {
            throw CloudRefusal(status: error.status, code: error.code ?? "unavailable")
        }
    }

    func createWorkspace(_ owner: OrganizationKey, _ create: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply {
        var intent = CloudCreateIntent()
        _ = intent.key(for: create) { key }
        return try await createWorkspace(owner, intent: intent)
    }

    func createWorkspace(_ owner: OrganizationKey, intent: CloudCreateIntent,
                         beforePost: @Sendable () throws -> Void = {}) async throws -> CloudWorkspaceCreateReply {
        guard let create = intent.request, let key = intent.key, let body = intent.body,
              create.organizationId == owner.organizationID, create.isValid,
              try JSONDecoder().decode(CloudWorkspaceCreateRequest.self, from: body) == create
        else { throw ShellError.mismatchedOwner }
        var request = CloudWorkspaceAPI.request(to: list)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(key, forHTTPHeaderField: "Idempotency-Key")
        request.httpBody = body
        let reply: CloudWorkspaceCreateReply
        do { reply = try await read(.create, request, owner.account, beforeSend: beforePost) }
        catch let error as AuthHTTPError where (400..<500).contains(error.status) {
            throw CloudRefusal(status: error.status, code: error.code ?? "unavailable", repository: error.repository, branch: error.branch)
        }
        guard reply.workspace.organizationId == owner.organizationID else { throw ShellError.mismatchedOwner }
        return reply
    }

    /// Asks for a bridge ticket without waking the workspace, then opens the socket on it. A workspace that isn't
    /// running answers with a refusal the caller asks again on later, still without waking it; one that refuses the
    /// phone ends the caller's retries.
    func openBridge(_ key: ChatCacheKey.Workspace) async throws -> any BridgeSocket {
        let request = try CloudBridge.connectRequest(workspace: workspace(key), idempotencyKey: UUID().uuidString.lowercased())
        let ticket: CloudBridgeTicket
        do { ticket = try await read(.connect, request, key.account) }
        catch let error as AuthHTTPError where (400..<500).contains(error.status) && error.status != 429 {
            throw CloudRefusal(status: error.status, code: error.code ?? "unavailable")
        }
        guard let url = ticket.socketURL else { throw BridgeTicketInvalid() }
        return WebSocketBridge(url: url, protocols: ticket.offeredProtocols)
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        guard query.chatId == key.chatID else { throw ShellError.mismatchedOwner }
        let request = try query.request(to: workspace(key.workspace).appending(component: "prompts"))
        let result: CloudPromptListResponse = try await read(.prompts, request, key.workspace.account)
        guard result.items.allSatisfy({ $0.receipt.chatId == key.chatID && $0.receipt.workspaceId == key.workspace.workspaceID })
        else { throw ShellError.mismatchedOwner }
        return result
    }

    /// Posts the saved bytes as they are. Nothing here retries: the caller decides from what the answer proved.
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        do {
            var request = try CloudPendingSend.request(to: workspace(key.workspace).appending(component: "prompts"), body: body)
            if let fields = try JSONSerialization.jsonObject(with: body) as? [String: Any], fields["expectedStopCount"] != nil {
                request.addValue("prompt-wake-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
            }
            let data = try await auth.cloudRead(request, owner: key.workspace.account, route: .send)
            guard let reply = try? JSONDecoder().decode(CloudPromptReply.self, from: data),
                  reply.receipt.workspaceId == key.workspace.workspaceID, reply.receipt.chatId == key.chatID else { return .lost }
            return .accepted(reply.receipt)
        } catch let error as AuthHTTPError {
            // The queue knows whether this ID is shared with another device or belongs to a local edit.
            if error.status == 409, error.code == "prompt_conflict" { return .refused("prompt_conflict") }
            return CloudSendOutcome(status: error.status, code: error.code, waitsForCreator: error.waitsForCreator)
        } catch let error as URLError {
            return CloudSendOutcome(error.code)
        } catch let error as AuthFailure {
            switch error {
            case .upgradeRequired, .clientDisabled: await stopped(error)
            default: break
            }
            return .neverLeft
        } catch is CancellationError {
            return .neverLeft
        } catch ShellError.mismatchedOwner {
            return .refused("mismatched_owner")
        } catch {
            return .lost
        }
    }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        guard stop.chatId == key.chatID else { throw ShellError.mismatchedOwner }
        var request = try URLRequest(url: workspace(key.workspace).appending(path: "prompts/stop"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if stop.expectedSequence != nil {
            request.setValue("prompt-stop-target-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
        }
        request.httpBody = try JSONEncoder().encode(stop)
        do {
            let reply: CloudPromptStopReply = try await read(.stop, request, key.workspace.account)
            return stop.outcome(for: reply)
        } catch let error as AuthHTTPError where error.status == 400 && error.code == "invalid_request" {
            throw CloudRefusal(status: 400, code: "invalid_request")
        } catch let refusal as CloudRefusal where refusal.code == CloudErrorCode.promptEpochChanged.rawValue {
            return .readEpochAndOfferStop
        }
    }

    func history<T>(_ route: CloudReadRoute, _ op: CloudHistoryRequest,
                            _ key: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<T> {
        var request = try URLRequest(url: workspace(key).appending(component: "history"))
        request.setValue("interaction-result-v1, context-compact-v1, chat-closed-at-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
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
