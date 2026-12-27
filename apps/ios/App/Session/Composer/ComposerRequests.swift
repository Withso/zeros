import Foundation
import ZerosCore

/// What the message field reads from the server itself: the pull requests behind "#".
nonisolated protocol ComposerRequests: Sendable {
    var api: URL { get }
    /// Sends one of `RepositoryPullRequests`' requests. It throws for every answer but a good one.
    func pullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data
}

/// For transports in tests that never list any. `@concurrent` for the same reason as in `SessionTroubleRequests`.
extension ComposerRequests {
    nonisolated var api: URL { URL(string: "https://example.invalid")! }

    @concurrent nonisolated func pullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data {
        throw ShellError.missingFixture
    }
}

extension LiveTransport {
    func pullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data {
        let answer: CloudJSONValue = try await read(.pullRequests, request, account)
        return try JSONEncoder().encode(answer)
    }
}
