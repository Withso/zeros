#if DEBUG
import Foundation
import Observation
import UIKit
import ZerosCore

@MainActor func prepareSessionPaste() {
    let arguments = ProcessInfo.processInfo.arguments
    guard arguments.contains("-fixture-account"), arguments.contains("-fixture-new-paste") else { return }
    UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image {
        UIColor.systemOrange.setFill()
        $0.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
    }
}

/// Only in the relaunch fixture. Record every transport result, even a repeated or refused post.
@MainActor @Observable final class TransferProbe {
    private let file: URL
    private(set) var report: String

    init?() {
        let args = ProcessInfo.processInfo.arguments
        guard args.contains("-fixture-account"), args.contains("-fixture-new-transfer"),
              let suite = FixtureTransport.openingCache else { return nil }
        let url = URL.applicationSupportDirectory.appending(path: suite + ".transfer")
        file = url
        report = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
    }

    func observe(_ outcome: CloudSendOutcome) {
        if case .accepted(let receipt) = outcome { record(report + " " + receipt.userMessageId) }
        else { record(report + " refused") }
    }

    private func record(_ value: String) {
        do {
            try value.write(to: file, atomically: true, encoding: .utf8)
            report = value
        } catch { report = "recording failed" }
    }

    /// Leave the origin untouched while the fixture server completes its turn and the real queue forgets it.
    func stopAfterTransfer(_ id: String, store: ChatStore) async {
        await store.sender.posting?.value
        await store.sender.refreshDelivered()
        let queue = store.sender.queue
        guard queue.entries.isEmpty, queue.unsettled.isEmpty, queue.delivered == nil else { return }
        record("completed " + id + report)
        while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
    }
}

actor CreationReplies: ShellTransport {
    let server: FixtureTransport
    private(set) var posts: [Data] = []
    private var uploadGate: AsyncStream<Void>?
    func holdUploads(until gate: AsyncStream<Void>) { uploadGate = gate }
    func openBridge(_ key: ChatCacheKey.Workspace) async throws -> any BridgeSocket {
        guard let uploadGate else { return try await server.openBridge(key) }
        for await _ in uploadGate {}
        return SessionSampleBridge(SessionSample(uploads: FixtureAttachments()))
    }

    private var membership: CloudMeResponse?
    func serve(_ identity: CloudMeResponse) { membership = identity }
    private var atCreate = false
    private var action: (@MainActor @Sendable () async -> Void)?
    private var disconnected: CloudAgentID?
    private let removeOnCreate: Bool

    nonisolated let probe: TransferProbe?

    init(_ server: FixtureTransport, probe: TransferProbe? = nil, removeOnCreate: Bool = false) {
        self.removeOnCreate = removeOnCreate
        self.server = server
        self.probe = probe
    }
    func interrupt(atCreate: Bool, action: @escaping @MainActor @Sendable () async -> Void) {
        self.atCreate = atCreate
        self.action = action
    }
    func disconnect() { disconnected = .codex }

    func createWorkspace(_ owner: OrganizationKey, _ request: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply {
        let response = try await server.createWorkspace(owner, request, key: key)
        if removeOnCreate { disconnected = .codex }
        if atCreate { await action?() }
        return response
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions? {
        if !atCreate { await action?() }
        return try await server.agentOptions(key, disconnected: disconnected)
    }
    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        try await server.range(key, request: request)
    }
    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        try await server.since(key, revision: revision)
    }
    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await server.detail(key) }
    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing { try await server.repositories(owner) }
    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse {
        if let membership { return membership }
        return try await server.identity(for: account)
    }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        try await server.workspaces(owner, query: query)
    }
    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        try await server.sessions(workspace)
    }
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        try await server.prompts(key, query: query)
    }
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        posts.append(body)
        let outcome = await server.send(key, body: body)
        if let probe { await probe.observe(outcome) }
        return outcome
    }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        try await server.stop(key, stop)
    }
}
#endif
