import Foundation
@testable import ZerosCore

actor MemoryChatCache: ChatCache {
    private var entries = [ChatCacheKey: ChatCacheRead]()
    private var purgedAccounts = Set<ChatCacheKey.Account>()
    private var purgedWorkspaces = Set<ChatCacheKey.Workspace>()
    private let beforePublish: @Sendable (Int) throws -> Void

    init(beforePublish: @escaping @Sendable (Int) throws -> Void) {
        self.beforePublish = beforePublish
    }

    func read(_ key: ChatCacheKey) throws -> ChatCacheRead {
        guard !purgedAccounts.contains(key.workspace.account) else { throw ChatCacheError.accountPurged }
        guard !purgedWorkspaces.contains(key.workspace) else { throw ChatCacheError.workspacePurged }
        if let current = entries[key] { return current }
        let empty = ChatCacheRead(key: key, generation: UUID(), snapshot: nil)
        entries[key] = empty
        return empty
    }

    func commit(_ next: TranscriptSnapshot, replacing base: ChatCacheRead) throws -> ChatCacheCommit {
        guard !purgedAccounts.contains(base.key.workspace.account), !purgedWorkspaces.contains(base.key.workspace) else {
            return .invalidated
        }
        let current = try read(base.key)
        guard current.generation == base.generation else { return .invalidated }
        guard current.snapshot == base.snapshot else {
            // A lost baseline has no held revision from which the old writer can reconcile.
            guard let snapshot = current.snapshot else { return .invalidated }
            return .conflict(heldRevision: snapshot.revision)
        }
        try beforePublish(next.revision)
        entries[base.key] = ChatCacheRead(key: base.key, generation: base.generation, snapshot: next)
        return .committed
    }

    func eraseTranscripts(_ ids: Set<String>, in workspace: ChatCacheKey.Workspace) {
        entries = entries.filter { $0.key.workspace != workspace || !ids.contains($0.key.chatID) }
    }

    func purge(_ scope: ChatCacheKey.Workspace) throws {
        guard !purgedAccounts.contains(scope.account) else { throw ChatCacheError.accountPurged }
        purgedWorkspaces.insert(scope)
        entries = entries.filter { $0.key.workspace != scope }
    }

    func activate(_ scope: ChatCacheKey.Workspace) { purgedWorkspaces.remove(scope) }

    func purgeOrganizations(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) {
        let kept = Set(organizationIDs.map { $0.lowercased() })
        entries = entries.filter { $0.key.workspace.account != account || kept.contains($0.key.workspace.organizationID.lowercased()) }
    }

    func purge(_ scope: ChatCacheKey.Account) {
        purgedAccounts.insert(scope)
        purgedWorkspaces = purgedWorkspaces.filter { $0.account != scope }
        entries = entries.filter { $0.key.workspace.account != scope }
    }

    func activate(_ account: ChatCacheKey.Account) {
        purgedAccounts.remove(account)
    }
}
