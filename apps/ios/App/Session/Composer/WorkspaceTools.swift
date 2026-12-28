import Foundation
import Observation
import ZerosCore

/// The server speaks for a workspace. An agent speaks only for the chat and execution being watched.
@MainActor @Observable
final class WorkspaceTools {
    typealias List = ZerosCore.SessionToolList
    typealias Stream = AsyncStream<ComposerListState<List>>
    private enum Server { case waiting, answered, missing, failed }
    private var serverState = Server.waiting
    private var inventory: List?
    private var previous: (chat: ChatCacheKey, agent: String?, list: List)?
    private var current: List?
    private var chat: ChatCacheKey?
    private var agent: String?
    private var awaitingLive = true
    private(set) var valid = true
    private var visit = 0

    var list: List? { current ?? inventory ?? previous?.list }
    var failed: Bool { !awaitingLive && serverState == .failed && list == nil }
    var idle: Bool { !awaitingLive && serverState == .missing && list == nil }

    func visible(in key: ChatCacheKey, agent: String?, live: Bool) -> List? {
        guard chat == key, self.agent == agent else { return inventory }
        return live ? list : inventory ?? previous?.list
    }

    func invalidate() {
        valid = false
        inventory = nil
        current = nil
        previous = nil
    }

    func read(_ key: ChatCacheKey, agent: String? = nil, open: [String] = [], closed: [String] = [],
              server: @escaping @MainActor (ChatCacheKey) async throws -> CloudChatTools?,
              live: @escaping @MainActor () async throws -> Stream?) async {
        guard valid else { return }
        visit += 1
        let ticket = visit
        defer { if ticket == visit && Task.isCancelled { current = nil } }
        chat = key
        self.agent = agent
        if previous?.chat != key || previous?.agent != agent { previous = nil }
        current = nil
        serverState = .waiting
        awaitingLive = true

        @MainActor func watching() -> Bool { valid && ticket == visit && !Task.isCancelled }

        @MainActor func readServer() async {
            do {
                var result = try await server(key)
                if result == nil, !open.contains(key.chatID), !closed.contains(key.chatID),
                   let other = open.first ?? closed.first, watching() {
                    result = try await server(ChatCacheKey(workspace: key.workspace, chatID: other))
                }
                guard watching() else { return }
                inventory = result.map(List.init(server:))
                serverState = result == nil ? .missing : .answered
            } catch {
                if watching() { serverState = .failed }
            }
        }

        async let saved: Void = readServer()
        if let stream = try? await live() {
            for await state in stream {
                guard watching() else { return }
                switch state {
                case .loading: continue
                case .failed: current = nil
                case .rows(let result), .empty(let result):
                    current = result.isComplete || !result.tools.isEmpty ? result : nil
                    if let current { previous = (key, agent, current.unverified) }
                }
                awaitingLive = false
            }
        }
        if watching() { awaitingLive = false }
        await saved
    }
}
