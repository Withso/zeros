import Foundation
import ZerosCore

/// The few requests that the buttons on a trouble's card need, beside sending a message.
nonisolated protocol SessionTroubleRequests: Sendable {
    func stopWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse
    /// Wakes a stopped workspace.
    func startWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse
    /// Starts a failed workspace again. The server refuses it (`workspace_not_recoverable`) where that can't help.
    func recoverWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse
    /// You have seen that a rebuilt workspace lost work.
    func dismissLostWork(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse
    /// Begins your sign-in to a connected tool, by the tool's id, and answers with the page to open.
    func toolSignIn(_ owner: OrganizationKey, server: String, repositories: [String]) async throws -> URL
}

/// Reading scripts in tests that never use these. `@concurrent`, because an actor that takes one of these from here crashes
/// as it is called when Xcode 27.0 built it.
extension SessionTroubleRequests {
    @concurrent nonisolated func stopWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func startWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func recoverWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func dismissLostWork(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func toolSignIn(_ owner: OrganizationKey, server: String, repositories: [String]) async throws -> URL {
        throw ShellError.missingFixture
    }
}

extension CloudWorkspaceDocument {
    var toolRepositories: [String] {
        [repository] + (repositories ?? []).map(\.repository).filter { $0 != repository }
    }
}

extension LiveTransport {
    func stopWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        var request = try URLRequest(url: workspace(key).appending(path: "stop"))
        request.httpMethod = "POST"
        let reply: CloudWorkspaceResponse
        do { reply = try await read(.stopWorkspace, request, key.account) }
        catch let error as AuthHTTPError where [403, 404].contains(error.status) {
            throw CloudRefusal(status: error.status, code: error.code ?? "unavailable")
        }
        guard reply.workspace.id == key.workspaceID, reply.workspace.organizationId == key.organizationID else {
            throw ShellError.mismatchedOwner
        }
        return reply
    }

    func startWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        try await change(.start, "start", key)
    }

    func recoverWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        try await change(.recover, "recover", key)
    }

    func dismissLostWork(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        try await change(.dismissLostWork, "lost-work/dismiss", key)
    }

    nonisolated struct WakeReply: Decodable, Sendable {
        struct Owner: Decodable { let id: String, organizationId: String }
        let workspace: Owner
    }

    func wake(_ key: ChatCacheKey, count: String, recover: Bool) async throws {
        let path = recover ? "recover" : "start"
        var request = try Self.post(["chatId": key.chatID, "expectedStopCount": count],
                                    to: workspace(key.workspace).appending(path: path))
        request.setValue("prompt-wake-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
        let result: WakeReply = try await read(recover ? .recover : .start, request, key.workspace.account)
        guard result.workspace.id == key.workspace.workspaceID, result.workspace.organizationId == key.workspace.organizationID else {
            throw ShellError.mismatchedOwner
        }
    }

    /// A change that needs no words of its own. The answer is the workspace as the server has it now.
    private func change(_ route: CloudReadRoute, _ path: String,
                        _ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        let request = try Self.post([String: String](), to: workspace(key).appending(path: path))
        let result: CloudWorkspaceResponse = try await read(route, request, key.account)
        guard result.workspace.id == key.workspaceID, result.workspace.organizationId == key.organizationID else {
            throw ShellError.mismatchedOwner
        }
        return result
    }

    /// The server signs in to a tool as it is set up now, so its settings are read first and sent back as they are.
    func toolSignIn(_ owner: OrganizationKey, server: String, repositories: [String] = []) async throws -> URL {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        let tools = api.appending(path: "v1/organizations").appending(component: owner.organizationID)
            .appending(component: "extensions")
        let list = URLRequest(url: tools.appending(queryItems: [URLQueryItem(name: "kind", value: "mcp")]))
        let listed: SessionToolList = try await read(.tools, list, owner.account)
        // The worker's driverMcpKey ends in the extension UUID without hyphens.
        let key = server.lowercased()
        guard let tool = listed.extensions.first(where: {
            let id = $0.id.lowercased()
            return key == id || UUID(uuidString: id) != nil && key.hasSuffix("_" + id.replacingOccurrences(of: "-", with: ""))
        }) else {
            throw CloudRefusal(status: 404, code: "not_found")
        }
        let start = try SessionToolSignInRequest(config: tool.config, extensionId: tool.id, expectedRevision: tool.revision,
                                                accountId: tool.account(in: repositories))
        let request = try Self.post(start, to: tools.appending(path: "mcp/oauth/start"))
        let reply: SessionToolSignIn = try await read(.toolSignIn, request, owner.account)
        guard reply.authorizationUrl.scheme?.lowercased() == "https", reply.authorizationUrl.host() != nil else {
            throw CloudReadFailure.unavailable
        }
        return reply.authorizationUrl
    }

    private static func post(_ body: some Encodable, to url: URL) throws -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(UUID().uuidString.lowercased(), forHTTPHeaderField: "Idempotency-Key")
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }
}

/// The organization's connected tools, of which only what a sign-in sends back is read.
nonisolated struct SessionToolList: Decodable, Sendable {
    struct Tool: Decodable, Sendable {
        let id: String
        let revision: Int
        let config: CloudJSONValue
        let repository: String?
        struct Use: Decodable { let excluded, included: [String]; let newRepositories: Bool }
        struct Choice: Decodable { let repository, accountId: String }
        struct Account: Decodable { let id: String; let isDefault: Bool }
        let usedIn: Use?
        let accountRepositories: [Choice]?
        let accounts: [Account]?

        func account(in repositories: [String]) throws -> String? {
            // The first checkout that delivers this extension chooses its account.
            let names = repositories.map { $0.lowercased() }
            let selected = names.first { name in
                if let repository, repository.lowercased() != name { return false }
                guard let usedIn else { return true }
                return !usedIn.excluded.contains(name) && (usedIn.newRepositories || usedIn.included.contains(name))
            }
            guard let selected else {
                if (accounts?.count ?? 0) > 1 || accountRepositories?.isEmpty == false { throw CloudReadFailure.unavailable }
                return nil
            }
            let ids = Set((accountRepositories ?? []).filter { $0.repository.lowercased() == selected }.map(\.accountId))
            guard ids.count <= 1 else { throw CloudReadFailure.unavailable }
            if let id = ids.first { return id }
            if let accounts, accounts.count > 1 {
                guard accountRepositories != nil, let standard = accounts.first(where: \.isDefault) else { throw CloudReadFailure.unavailable }
                return standard.id
            }
            return nil
        }
    }
    let extensions: [Tool]
}

nonisolated struct SessionToolSignInRequest: Encodable, Sendable {
    let config: CloudJSONValue
    let extensionId: String
    let expectedRevision: Int
    let accountId: String?
}

nonisolated struct SessionToolSignIn: Decodable, Sendable {
    let authorizationUrl: URL
}
