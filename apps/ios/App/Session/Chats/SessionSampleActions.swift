#if DEBUG
import Foundation
import ZerosCore

/// What a sample answers to the requests of `WorkspaceActions`, from its `answers`: pull requests by their operation
/// ("gh.prGet"), "messages.prompts" for your messages, "members" for the organization's people, "repository-behavior",
/// "start" for the workspace's start.
/// A change is taken as asked, unless the sample refuses it: an answer `["refused": "code"]`.
extension SessionSampleTransport {
    private func answer<Answer: Decodable>(_ name: String) throws -> Answer {
        guard let value = sample.answers[name] else { throw ShellError.missingFixture }
        if case .object(let fields) = value, case .string(let code)? = fields["refused"] { throw CloudRefusal(status: 409, code: code) }
        return try JSONDecoder().decode(Answer.self, from: JSONEncoder().encode(value))
    }

    func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws -> CloudGithubReply<Answer> {
        let result: Answer = try answer(call.op.rawValue)
        return CloudGithubReply(authority: try JSONDecoder().decode(CloudGithubAuthority.self, from: Data(#"{"repositoryId":"1"}"#.utf8)), result: result)
    }

    func editChat(_ key: ChatCacheKey, _ edit: CloudChatEdit) async throws -> CloudChatEditReply.Chat {
        if sample.answers["chats.edit"] != nil { let _: CloudJSONValue = try answer("chats.edit") }
        edits[key.chatID, default: []].append(edit)
        return try JSONDecoder().decode(CloudChatEditReply.Chat.self, from: JSONEncoder().encode(["id": key.chatID]))
    }

    func sentMessages(_ key: ChatCacheKey) async throws -> [CloudSentMessage] {
        let all: CloudSentMessages = try answer("messages.prompts")
        return all.prompts
    }

    func startWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        if sample.answers["start"] != nil { let _: CloudJSONValue = try answer("start") }
        changes["state"] = "running"
        return try await detail(key)
    }

    func archiveWorkspace(_ key: ChatCacheKey.Workspace, idempotencyKey: String) async throws -> CloudWorkspaceDocument {
        changes["archivedAt"] = "2026-01-01T09:00:00.000Z"
        return try await detail(key).workspace
    }

    func repositoryPrompts(_ owner: OrganizationKey, repository: String) async throws -> RepositoryPrompts { try answer("repository-behavior") }

    func members(_ owner: OrganizationKey) async throws -> [CloudMember] {
        let all: CloudMembers = try answer("members")
        return all.members
    }
}
#endif
