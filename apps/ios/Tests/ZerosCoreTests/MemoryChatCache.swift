import Foundation
@testable import ZerosCore

actor MemoryChatCache: ChatCache {
    enum Failure: Error { case interruptedCommit }

    private var entries = [ChatCacheKey: ChatCacheRead]()
    private var shouldFail = false

    func read(_ key: ChatCacheKey) -> ChatCacheRead {
        if let current = entries[key] { return current }
        let empty = ChatCacheRead(key: key, generation: UUID(), snapshot: nil)
        entries[key] = empty
        return empty
    }

    func commit(_ next: TranscriptSnapshot, replacing base: ChatCacheRead) throws -> ChatCacheCommit {
        let current = read(base.key)
        guard current.generation == base.generation else { return .invalidated }
        guard current.snapshot == base.snapshot else {
            // A lost baseline has no held revision from which the old writer can reconcile.
            guard let snapshot = current.snapshot else { return .invalidated }
            return .conflict(heldRevision: snapshot.revision)
        }
        if shouldFail {
            shouldFail = false
            throw Failure.interruptedCommit
        }
        entries[base.key] = ChatCacheRead(key: base.key, generation: base.generation, snapshot: next)
        return .committed
    }

    func failNextCommit() { shouldFail = true }

    func purge(_ scope: ChatCacheKey.Workspace) {
        entries = entries.filter { $0.key.workspace != scope }
    }

    func purge(_ scope: ChatCacheKey.Account) {
        entries = entries.filter { $0.key.workspace.account != scope }
    }
}
