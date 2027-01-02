import Foundation

public struct ChatCacheKey: Hashable, Codable, Sendable {
    public struct Account: Hashable, Codable, Sendable {
        public let environment: String
        public let accountID: String

        public init(environment: String, accountID: String) {
            self.environment = environment
            self.accountID = accountID
        }
    }

    public struct Workspace: Hashable, Codable, Sendable {
        public let account: Account
        public let organizationID: String
        public let workspaceID: String

        public init(account: Account, organizationID: String, workspaceID: String) {
            self.account = account
            self.organizationID = organizationID
            self.workspaceID = workspaceID
        }
    }

    public let workspace: Workspace
    public let chatID: String

    public init(workspace: Workspace, chatID: String) {
        self.workspace = workspace
        self.chatID = chatID
    }

    public init(environment: String, accountID: String, organizationID: String, workspaceID: String, chatID: String) {
        workspace = Workspace(account: Account(environment: environment, accountID: accountID),
                              organizationID: organizationID, workspaceID: workspaceID)
        self.chatID = chatID
    }
}

public struct TranscriptSnapshot: Equatable, Sendable {
    public enum Availability: Sendable { case available, missingContent, missingOriginal, unavailable }
    public internal(set) var availability = [String: Availability]()
    public let revision: Int
    public let messageCount: Int
    // Only these indices are loaded, even when revision is current.
    public let rows: [Int: CloudIndexedMessage]
    // Keyed by page start: the opening is context, not a row at an inferred index.
    public let turnOpenings: [Int: CloudMessageRow]
    public let historyState: CloudHistoryState?

    public init(revision: Int, messageCount: Int, rows: [Int: CloudIndexedMessage], historyState: CloudHistoryState?,
                turnOpenings: [Int: CloudMessageRow] = [:]) {
        self.revision = revision
        self.messageCount = messageCount
        self.rows = rows
        self.turnOpenings = turnOpenings
        self.historyState = historyState
    }
}

public struct ChatCacheRead: Sendable {
    public let key: ChatCacheKey
    public let generation: UUID
    public let snapshot: TranscriptSnapshot?
    public let senders: [String: String]

    public var nextRangeRequest: CloudHistoryRequest? {
        guard let snapshot, snapshot.rows.count < snapshot.messageCount else { return nil }
        var end = snapshot.messageCount
        while end > 0 && snapshot.rows[end - 1] != nil { end -= 1 }
        guard end > 0 else { return nil }
        var start = CloudHistoryRequest.tailIndices(messageCount: end).lowerBound
        while start < end && snapshot.rows[start] != nil { start += 1 }
        return .range(chatId: key.chatID, fromIndex: start, toIndex: end)
    }

    public init(key: ChatCacheKey, generation: UUID, snapshot: TranscriptSnapshot?, senders: [String: String] = [:]) {
        self.senders = senders
        self.key = key
        self.generation = generation
        self.snapshot = snapshot
    }
}

public enum TranscriptEffect: Equatable, Sendable {
    case committed, ignored, invalidated
    case readSince(Int), readTail(atLeast: Int, messageCount: Int?)
}

public enum ChatCacheCommit: Equatable, Sendable {
    case committed, conflict(heldRevision: Int), invalidated
}

public enum ChatCacheError: Error { case accountPurged, workspacePurged }

public protocol ChatCache: Sendable {
    /// Only for messages still in this generation. A reply after deletion cannot recreate a chat.
    func rememberSenders(_ people: [String: String], for page: ChatCacheRead) async throws
    func read(_ key: ChatCacheKey) async throws -> ChatCacheRead

    /// Compare the key, generation and base snapshot (including its revision) inside the write transaction.
    /// Publish all fields or none. On a race, return the current cursor to reconcile; never retry a purged generation.
    func commit(_ next: TranscriptSnapshot, replacing base: ChatCacheRead) async throws -> ChatCacheCommit

    /// Erase only these histories and fence outstanding reads. Queued messages and drafts stay.
    func eraseTranscripts(_ ids: Set<String>, in workspace: ChatCacheKey.Workspace) async throws

    /// Both purges must fence outstanding reads, including those that had no cached rows yet. A workspace purge also
    /// rejects its reads and queue saves until `activate` confirms access to that workspace again.
    func purge(_ scope: ChatCacheKey.Workspace) async throws
    func activate(_ scope: ChatCacheKey.Workspace) async throws
    /// Erases every organization of the account except these, the account's complete membership list, and refuses
    /// the others' reads, commits and saves until a later list names them again.
    func purgeOrganizations(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) async throws
    /// Sign-out also rejects new reads and workspace purges until sign-in explicitly activates the account.
    func purge(_ scope: ChatCacheKey.Account) async throws
    func activate(_ account: ChatCacheKey.Account) async throws
}

extension ChatCache {
    public func rememberSenders(_ people: [String: String], for page: ChatCacheRead) async throws {}
}
