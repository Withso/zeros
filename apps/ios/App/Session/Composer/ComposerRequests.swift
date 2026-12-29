import Foundation
import ZerosCore

/// What the message field reads from the server itself: pull requests and tools.
nonisolated protocol ComposerRequests: Sendable {
    var api: URL { get }
    func chatTools(_ chat: ChatCacheKey) async throws -> CloudChatTools?
    /// Sends one of `RepositoryPullRequests`' requests. It throws for every answer but a good one.
    func pullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data
}

/// For transports in tests that never list any. `@concurrent` for the same reason as in `SessionTroubleRequests`.
extension ComposerRequests {
    @concurrent nonisolated func chatTools(_ chat: ChatCacheKey) async throws -> CloudChatTools? { nil }

    nonisolated var api: URL { URL(string: "https://example.invalid")! }

    @concurrent nonisolated func pullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data {
        throw ShellError.missingFixture
    }
}

extension LiveTransport {
    func chatTools(_ chat: ChatCacheKey) async throws -> CloudChatTools? {
        let url = try workspace(chat.workspace).appending(component: "chats").appending(component: chat.chatID).appending(component: "tools")
        var request = CloudWorkspaceAPI.request(to: url)
        request.addValue("chat-tools-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
        do { return try await read(.chatTools, request, chat.workspace.account) }
        catch let error as AuthHTTPError where error.status == 404 { return nil }
        catch let error as CloudRefusal where error.status == 404 { return nil }
    }

    func pullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data {
        let answer: CloudJSONValue = try await read(.pullRequests, request, account)
        return try JSONEncoder().encode(answer)
    }
}
