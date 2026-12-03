import Foundation
import ZerosCore

actor FixtureTransport: ShellTransport {
    static let account = ChatCacheKey.Account(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111")
    private let organizationID = "22222222-2222-4222-8222-222222222222"
    private let emptyID = "33333333-3333-4333-8333-333333333333"
    private let workspaceID = "44444444-4444-4444-8444-444444444444"

    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse {
        guard account == Self.account else { throw ShellError.mismatchedOwner }
        return try decode("FixtureIdentity")
    }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse {
        guard owner.account == Self.account, owner.organizationID == query.organizationId,
              [organizationID, emptyID].contains(owner.organizationID) else { throw ShellError.mismatchedOwner }
        return try decode(owner.organizationID == organizationID && query.archived != .only && query.cursor == nil
                          ? "FixtureWorkspaces" : "FixtureEmptyPage")
    }

    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        guard workspace.account == Self.account, workspace.organizationID == organizationID,
              workspace.workspaceID == workspaceID else { throw ShellError.mismatchedOwner }
        return try decode("FixtureSessions")
    }

    private func decode<T: Decodable>(_ name: String) throws -> T {
        guard let url = Bundle.main.url(forResource: name, withExtension: "json") else { throw ShellError.missingFixture }
        return try JSONDecoder().decode(T.self, from: Data(contentsOf: url))
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse {
        guard key.workspace == ChatCacheKey.Workspace(account: Self.account, organizationID: organizationID,
                                                       workspaceID: workspaceID),
              key.chatID == "chat-1", query.chatId == key.chatID, query.after == "0" else {
            throw ShellError.mismatchedOwner
        }
        return try decode("FixturePrompts")
    }
}
