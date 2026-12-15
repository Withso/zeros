import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct LiveAskConnectionTests {
    private static let key = ChatCacheKey(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111",
                                          organizationID: "22222222-2222-4222-8222-222222222222",
                                          workspaceID: "44444444-4444-4444-8444-444444444444", chatID: "chat")

    @Test func aCancelledRunLeavesItsReplacementsSocketAndSession() async throws {
        let script = BridgeScript()
        let connection = LiveAskConnection(transport: script, now: { Date(timeIntervalSince1970: 1) }, uuid: { UUID() })
        let old = Task { await connection.run(Self.key, agentId: "claude") }
        try await waitUntil { await script.sockets.first?.sent.count == 2 }
        let first = try #require(await script.sockets.first)
        // The old receive stays open after its cancel, until the replacement has its own socket and session.
        first.hold()
        old.cancel()
        let replacement = Task { await connection.run(Self.key, agentId: "claude") }
        try await waitUntil {
            let sockets = await script.sockets
            return sockets.count == 2 && sockets.last?.sent.count == 2
        }
        let second = try #require(await script.sockets.last)
        first.release()
        await old.value

        #expect(first.closed)
        #expect(!second.closed)
        #expect(connection.session?.ready == true)
        replacement.cancel()
        await replacement.value
        #expect(second.closed && connection.session == nil)
    }

    private func waitUntil(_ condition: @MainActor () async -> Bool) async throws {
        for _ in 0..<200 {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("Timed out")
    }
}

/// A socket that says it is ready, then waits; closing it ends the wait unless the test holds it open.
private final class HeldSocket: BridgeSocket, @unchecked Sendable {
    private let lock = NSLock()
    private var served = false
    private var ended = false
    private var held = false
    private var waiting: CheckedContinuation<Data, any Error>?
    private var isClosed = false
    private var frames: [String] = []

    var closed: Bool { lock.withLock { isClosed } }
    var sent: [String] { lock.withLock { frames } }

    func hold() { lock.withLock { held = true } }

    func release() { end() }

    func send(_ text: String) async throws { lock.withLock { frames.append(text) } }

    func receive() async throws -> Data {
        let first = lock.withLock { () -> Bool in
            defer { served = true }
            return !served
        }
        if first { return Data(#"{"type":"ENGINE_READY","capabilities":[]}"#.utf8) }
        return try await withCheckedThrowingContinuation { continuation in
            let over = lock.withLock { () -> Bool in
                if ended { return true }
                waiting = continuation
                return false
            }
            if over { continuation.resume(throwing: URLError(.networkConnectionLost)) }
        }
    }

    func close() {
        let keep = lock.withLock { () -> Bool in
            isClosed = true
            return held
        }
        if !keep { end() }
    }

    private func end() {
        let continuation = lock.withLock { () -> CheckedContinuation<Data, any Error>? in
            ended = true
            defer { waiting = nil }
            return waiting
        }
        continuation?.resume(throwing: URLError(.networkConnectionLost))
    }
}

private actor BridgeScript: ShellTransport {
    private(set) var sockets: [HeldSocket] = []

    func openBridge(_ key: ChatCacheKey.Workspace) -> any BridgeSocket {
        let socket = HeldSocket()
        sockets.append(socket)
        return socket
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) throws -> CloudHistoryReply<TranscriptRange> {
        throw ShellError.missingFixture
    }
    func since(_ key: ChatCacheKey, revision: Int) throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        throw ShellError.missingFixture
    }
    func detail(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { throw ShellError.missingFixture }
    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing { throw ShellError.missingFixture }
    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse { throw ShellError.missingFixture }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse {
        throw ShellError.missingFixture
    }
    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        throw ShellError.missingFixture
    }
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse {
        throw ShellError.missingFixture
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? { nil }
    func send(_ key: ChatCacheKey, body: Data) -> CloudSendOutcome { .refused("unexpected_send") }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) throws -> CloudPromptStopOutcome {
        throw ShellError.missingFixture
    }
}
