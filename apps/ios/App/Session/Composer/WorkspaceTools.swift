import Foundation
import Observation
import ZerosCore

/// Kept only for the lifetime of this account's workspace, including while it is offline.
@MainActor @Observable
final class WorkspaceTools {
    typealias List = ZerosCore.SessionToolList
    private(set) var list: List?
    private(set) var failed = false
    private(set) var idle = false
    private(set) var valid = true
    private var visit = 0
    private var liveVisit = 0

    func invalidate() {
        valid = false
        list = nil
    }

    func read(_ chat: ChatCacheKey, open: [String] = [], closed: [String] = [],
              server: @escaping @MainActor (ChatCacheKey) async throws -> CloudChatTools?,
              live: @escaping @MainActor () async throws -> List?) async {
        guard valid else { return }
        visit += 1
        let current = visit
        failed = false
        idle = false

        // Either answer can arrive first. Once the agent has reported, a slower server cannot replace it.
        @MainActor func inventory() async throws -> CloudChatTools? {
            if let result = try await server(chat) { return result }
            guard !open.contains(chat.chatID), !closed.contains(chat.chatID),
                  let other = open.first ?? closed.first else { return nil }
            try Task.checkCancellation()
            guard valid, current == visit else { return nil }
            return try await server(ChatCacheKey(workspace: chat.workspace, chatID: other))
        }

        @MainActor func running() async -> Bool {
            guard let result = try? await live(), result.isComplete || !result.tools.isEmpty,
                  valid, current == visit, !Task.isCancelled else { return false }
            liveVisit = current
            list = result
            return true
        }

        async let answered = running()
        var missing = false
        var refused = false
        do {
            if let result = try await inventory() {
                guard valid, current == visit, !Task.isCancelled else { return }
                if liveVisit != current { list = List(server: result) }
            } else { missing = true }
        } catch {
            refused = (error as? URLError)?.code != .notConnectedToInternet
        }
        if await answered { return }
        guard valid, current == visit, !Task.isCancelled else { return }
        if missing {
            list = nil
            idle = true
        } else if refused || list == nil { failed = true }
    }
}
