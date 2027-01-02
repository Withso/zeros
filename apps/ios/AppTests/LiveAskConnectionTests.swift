import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct LiveAskConnectionTests {
    private static let key = ChatCacheKey(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111",
                                          organizationID: "22222222-2222-4222-8222-222222222222",
                                          workspaceID: "44444444-4444-4444-8444-444444444444", chatID: "chat")

    @Test(.timeLimit(.minutes(1)))
    func aCancelledRunLeavesItsReplacementsSocketAndSession() async throws {
        let script = BridgeScript()
        let connection = LiveAskConnection(transport: script, now: { Date(timeIntervalSince1970: 1) }, uuid: { UUID() })
        let old = Task { await connection.run(Self.key, agentId: "claude") }
        let first = await script.socket(0)
        await first.greeted()
        // The old receive stays open after its cancel, until the replacement has its own socket and session.
        first.hold()
        old.cancel()
        let replacement = Task { await connection.run(Self.key, agentId: "claude") }
        let second = await script.socket(1)
        await second.greeted()
        first.release()
        await old.value

        #expect(first.closed)
        #expect(!second.closed)
        #expect(connection.session?.ready == true)
        replacement.cancel()
        await replacement.value
        #expect(second.closed && connection.session == nil)
    }

    @Test(.timeLimit(.minutes(1)))
    func losingAccessEndsTheRun() async throws {
        let script = BridgeScript()
        let connection = LiveAskConnection(transport: script, now: { Date(timeIntervalSince1970: 1) }, uuid: { UUID() })
        let run = Task { await connection.run(Self.key, agentId: "claude") }
        let socket = await script.socket(0)
        await socket.greeted()
        connection.invalidate()
        await run.value
        #expect(socket.closed && connection.session == nil)
    }

    /// Refused for now: the workspace can be started again, also from the Mac, while this phone shows the chat, and rights
    /// that changed at the moment of connecting have changed by the next try.
    @Test(.timeLimit(.minutes(1)), arguments: ["cloud_workspace_not_running", "workspace_unavailable", "actor_changed", "actor_busy"])
    func aWorkspaceStartedAgainIsHeardAgain(_ code: String) async throws {
        let script = BridgeScript()
        await script.refuseOnce(code)
        let connection = LiveAskConnection(transport: script, now: { Date(timeIntervalSince1970: 1) }, uuid: { UUID() })
        var ended = false
        let run = Task { await connection.run(Self.key, agentId: "claude"); ended = true }
        while await script.opened == 0, !ended { try await Task.sleep(for: .milliseconds(20)) }
        try #require(!ended)
        await script.socket(0).greeted()
        #expect(connection.session?.ready == true)
        run.cancel()
        await run.value
    }
}

/// A socket that says it is ready, and nothing more. Closing it ends the wait, unless the test
/// holds it open.
private final class HeldSocket: BridgeSocket, @unchecked Sendable {
    private let lock = NSLock()
    private var greetingFrame: String? = #"{"type":"ENGINE_READY","capabilities":[]}"#
    private var greeting: [CheckedContinuation<Void, Never>] = []
    private var ended = false
    private var held = false
    private var waiting: CheckedContinuation<Data, any Error>?
    private var isClosed = false
    private var frames: [String] = []

    var closed: Bool { lock.withLock { isClosed } }
    var sent: [String] { lock.withLock { frames } }

    /// Returns once the phone has said CONNECTED and asked to load its chat.
    func greeted() async {
        await withCheckedContinuation { continuation in
            let done = lock.withLock { () -> Bool in
                if frames.count >= 2 { return true }
                greeting.append(continuation)
                return false
            }
            if done { continuation.resume() }
        }
    }

    func hold() { lock.withLock { held = true } }

    func release() { end() }

    func send(_ text: String) async throws {
        let ready = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
            frames.append(text)
            guard frames.count >= 2 else { return [] }
            defer { greeting = [] }
            return greeting
        }
        ready.forEach { $0.resume() }
    }

    func receive() async throws -> Data {
        let next = lock.withLock { () -> String? in
            defer { greetingFrame = nil }
            return greetingFrame
        }
        if let next { return Data(next.utf8) }
        return try await withCheckedThrowingContinuation { continuation in
            let over = lock.withLock { () -> Bool in
                if !ended { waiting = continuation }
                return ended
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
    private var sockets: [HeldSocket] = []
    private var opening: [Int: [CheckedContinuation<HeldSocket, Never>]] = [:]

    /// The socket opened in this place, once it is open.
    func socket(_ index: Int) async -> HeldSocket {
        if index < sockets.count { return sockets[index] }
        return await withCheckedContinuation { opening[index, default: []].append($0) }
    }

    var opened: Int { sockets.count }
    private var refusal: CloudRefusal?
    func refuseOnce(_ code: String) { refusal = CloudRefusal(status: 409, code: code) }

    func openBridge(_ key: ChatCacheKey.Workspace) throws -> any BridgeSocket {
        if let refusal { self.refusal = nil; throw refusal }
        let socket = HeldSocket()
        sockets.append(socket)
        opening.removeValue(forKey: sockets.count - 1)?.forEach { $0.resume(returning: socket) }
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
