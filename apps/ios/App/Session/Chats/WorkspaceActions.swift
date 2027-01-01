import Foundation
import ZerosCore

/// What a person does to a workspace and its chats from the phone, apart from sending. All of it is answered by the
/// server alone, and nothing here wakes a workspace.
protocol WorkspaceActions: Actor {
    func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws -> CloudGithubReply<Answer>
    func editChat(_ key: ChatCacheKey, _ edit: CloudChatEdit) async throws -> CloudChatEditReply.Chat
    /// What people wrote in a chat, oldest first.
    func sentMessages(_ key: ChatCacheKey) async throws -> [CloudSentMessage]
    func archiveWorkspace(_ key: ChatCacheKey.Workspace, idempotencyKey: String) async throws -> CloudWorkspaceDocument
    /// What the repository's settings add to the tasks of the pull request's buttons.
    func repositoryPrompts(_ owner: OrganizationKey, repository: String) async throws -> RepositoryPrompts
    func members(_ owner: OrganizationKey) async throws -> [CloudMember]
}

/// Reading scripts in tests that never do any of this. `@concurrent` for the reason `ShellTransport`'s have it.
extension WorkspaceActions {
    @concurrent nonisolated func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws
        -> CloudGithubReply<Answer> { throw ShellError.missingFixture }

    @concurrent nonisolated func editChat(_ key: ChatCacheKey, _ edit: CloudChatEdit) async throws -> CloudChatEditReply.Chat {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func sentMessages(_ key: ChatCacheKey) async throws -> [CloudSentMessage] { throw ShellError.missingFixture }

    @concurrent nonisolated func archiveWorkspace(_ key: ChatCacheKey.Workspace, idempotencyKey: String) async throws -> CloudWorkspaceDocument {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func repositoryPrompts(_ owner: OrganizationKey, repository: String) async throws -> RepositoryPrompts {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func members(_ owner: OrganizationKey) async throws -> [CloudMember] { throw ShellError.missingFixture }
}

extension LiveTransport {
    /// Asks the server for a change. Its refusals keep their code, so a button can say what stands in the way.
    private func post<Answer: Decodable & Sendable>(_ route: CloudReadRoute, _ url: URL, _ body: some Encodable, idempotencyKey: String? = nil,
                                                    _ owner: ChatCacheKey.Account) async throws -> Answer {
        var request = CloudWorkspaceAPI.request(to: url)
        request.httpMethod = "POST"
        if body is CloudChatEdit {
            request.addValue("chat-closed-at-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
        }
        if let call = body as? CloudGithubCall, call.op == .checks {
            request.addValue("partial-checks-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
        }
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let idempotencyKey { request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key") }
        request.httpBody = try JSONEncoder().encode(body)
        do { return try await read(route, request, owner) }
        catch let error as AuthHTTPError where (400..<500).contains(error.status) {
            throw CloudRefusal(status: error.status, code: error.code ?? "unavailable")
        }
    }

    func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws -> CloudGithubReply<Answer> {
        let reply: CloudGithubReply<Answer> = try await post(.github, workspace(key).appending(component: "github"), call, key.account)
        if let name = call.repository, reply.authority.fields["repository"] != .string(name) { throw ShellError.mismatchedOwner }
        return reply
    }

    func editChat(_ key: ChatCacheKey, _ edit: CloudChatEdit) async throws -> CloudChatEditReply.Chat {
        let url = try workspace(key.workspace).appending(component: "chats").appending(component: key.chatID).appending(component: "edit")
        let reply: CloudChatEditReply = try await post(.editChat, url, edit, key.workspace.account)
        guard reply.chat.id == key.chatID else { throw ShellError.mismatchedOwner }
        return reply.chat
    }

    func sentMessages(_ key: ChatCacheKey) async throws -> [CloudSentMessage] {
        let reply: CloudHistoryReply<CloudSentMessages> = try await history(.sentMessages, .prompts(chatId: key.chatID), key.workspace)
        return reply.result.prompts
    }

    private struct Nothing: Encodable {}

    func archiveWorkspace(_ key: ChatCacheKey.Workspace, idempotencyKey: String) async throws -> CloudWorkspaceDocument {
        let reply: CloudWorkspaceResponse = try await post(.archive, workspace(key).appending(component: "archive"), Nothing(),
                                                           idempotencyKey: idempotencyKey, key.account)
        guard reply.workspace.id == key.workspaceID, reply.workspace.organizationId == key.organizationID else { throw ShellError.mismatchedOwner }
        return reply.workspace
    }

    func repositoryPrompts(_ owner: OrganizationKey, repository: String) async throws -> RepositoryPrompts {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        let url = api.appending(path: "v1/cloud-v2/organizations").appending(component: owner.organizationID)
            .appending(component: "repository-behavior")
            .appending(queryItems: [URLQueryItem(name: "repository", value: repository),
                                    URLQueryItem(name: "fields", value: "review-effort,run-actions")])
        return try await read(.repositoryPrompts, CloudWorkspaceAPI.request(to: url), owner.account)
    }

    func members(_ owner: OrganizationKey) async throws -> [CloudMember] {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        let url = api.appending(path: "v1/organizations").appending(component: owner.organizationID).appending(component: "members")
        let reply: CloudMembers = try await read(.members, CloudWorkspaceAPI.request(to: url), owner.account)
        return reply.members
    }
}
