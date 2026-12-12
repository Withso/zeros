import CryptoKit
import Foundation
internal import GRDB

/// The app owns one cache for its sandbox; pool access and file removal share this actor.
public actor GRDBChatCache: ChatCache {
    private let directory: URL?
    private let afterWritingRows: @Sendable (Int) throws -> Void
    private var databases: [ChatCacheKey.Account: any DatabaseWriter] = [:]
    private var purgedAccounts = Set<ChatCacheKey.Account>()

    public init() {
        self.init(directory: URL.applicationSupportDirectory.appending(path: "ChatCache", directoryHint: .isDirectory))
    }

    public static func inMemory() -> GRDBChatCache {
        GRDBChatCache(inMemoryAfterWritingRows: { _ in })
    }

    init(directory: URL) {
        self.directory = directory
        afterWritingRows = { _ in }
    }

    init(inMemoryAfterWritingRows: @escaping @Sendable (Int) throws -> Void = { _ in }) {
        directory = nil
        afterWritingRows = inMemoryAfterWritingRows
    }

    public func read(_ key: ChatCacheKey) throws -> ChatCacheRead {
        let writer = try database(for: key.workspace.account)
        if let hit = try writer.read({ db in try ChatRecord.lookup(key).fetchOne(db)?.read(key, db) }) {
            return hit
        }
        return try writer.write { db in
            if let hit = try ChatRecord.lookup(key).fetchOne(db) { return try hit.read(key, db) }
            // A cold read needs an identity too: a purge must fence its eventual response.
            let cold = ChatRecord(generation: UUID(), organizationID: key.workspace.organizationID,
                                  workspaceID: key.workspace.workspaceID, chatID: key.chatID)
            try cold.insert(db)
            return ChatCacheRead(key: key, generation: cold.generation, snapshot: nil)
        }
    }

    public func commit(_ next: TranscriptSnapshot, replacing base: ChatCacheRead) throws -> ChatCacheCommit {
        let account = base.key.workspace.account
        guard !purgedAccounts.contains(account), let writer = databases[account] else { return .invalidated }
        return try writer.write { [afterWritingRows] db in
            guard var chat = try ChatRecord.lookup(base.key).fetchOne(db),
                  chat.generation == base.generation else { return .invalidated }
            guard chat.revision == base.snapshot?.revision,
                  try chat.read(base.key, db).snapshot == base.snapshot else {
                guard let held = chat.revision else { return .invalidated }
                return .conflict(heldRevision: held)
            }
            let previous = base.snapshot?.rows ?? [:]
            for index in previous.keys where next.rows[index] == nil {
                try MessageRecord.filter(Column("generation") == chat.generation && Column("position") == index)
                    .deleteAll(db)
            }
            for (index, message) in next.rows where previous[index] != message {
                try MessageRecord(generation: chat.generation, position: index, message: message).upsert(db)
            }
            try afterWritingRows(next.revision)
            chat.revision = next.revision
            chat.messageCount = next.messageCount
            chat.historyState = next.historyState
            chat.turnOpenings = next.turnOpenings
            try chat.update(db)
            return .committed
        }
    }

    public func purge(_ scope: ChatCacheKey.Workspace) throws {
        let writer = try database(for: scope.account)
        _ = try writer.write { db in
            try ChatRecord.filter(Column("organizationID") == scope.organizationID && Column("workspaceID") == scope.workspaceID)
                .deleteAll(db)
            try SendQueueRecord.filter(Column("organizationID") == scope.organizationID && Column("workspaceID") == scope.workspaceID)
                .deleteAll(db)
        }
    }

    public func purge(_ scope: ChatCacheKey.Account) throws {
        purgedAccounts.insert(scope)
        try removeDatabase(for: scope)
    }

    public func activate(_ account: ChatCacheKey.Account) throws {
        guard purgedAccounts.contains(account) else { return }
        // A failed sign-out cleanup must finish before an old database can be opened again.
        try removeDatabase(for: account)
        purgedAccounts.remove(account)
    }

    private func removeDatabase(for scope: ChatCacheKey.Account) throws {
        try databases[scope]?.close()
        databases.removeValue(forKey: scope)
        guard let directory else { return }
        let account = try Self.accountDirectory(for: scope, in: directory)
        do {
            try FileManager.default.removeItem(at: account)
        } catch CocoaError.fileNoSuchFile {
            // Sign-out is idempotent, including accounts never cached on this device.
        }
    }

    private static func accountDirectory(for account: ChatCacheKey.Account, in directory: URL) throws -> URL {
        // Hash a tuple, not a concatenation: IDs cannot alias another scope or become path components.
        let bytes = try JSONEncoder().encode([account.environment, account.accountID])
        let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        return directory.appending(path: digest, directoryHint: .isDirectory)
    }

    private func database(for account: ChatCacheKey.Account) throws -> any DatabaseWriter {
        guard !purgedAccounts.contains(account) else { throw ChatCacheError.accountPurged }
        if let existing = databases[account] { return existing }
        let writer: any DatabaseWriter
        if let directory {
            var folder = try Self.accountDirectory(for: account, in: directory)
            var attributes = [FileAttributeKey: Any]()
            #if os(iOS)
            // Set protection before SQLite creates the database, WAL and shared-memory files.
            attributes[.protectionKey] = FileProtectionType.completeUntilFirstUserAuthentication
            #endif
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: attributes)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try folder.setResourceValues(values)
            writer = try DatabasePool(path: folder.appending(path: "transcript.sqlite").path)
        } else {
            writer = try DatabaseQueue()
        }
        var migrator = DatabaseMigrator()
        migrator.registerMigration("v1-transcripts") { db in
            try db.create(table: ChatRecord.databaseTableName) { t in
                t.primaryKey("generation", .blob)
                t.column("organizationID", .text).notNull()
                t.column("workspaceID", .text).notNull()
                t.column("chatID", .text).notNull()
                t.uniqueKey(["organizationID", "workspaceID", "chatID"])
                t.column("revision", .integer)
                t.column("messageCount", .integer).notNull()
                t.column("historyState", .text)
                t.column("turnOpenings", .text).notNull()
            }
            try db.create(table: MessageRecord.databaseTableName) { t in
                t.column("generation", .blob).notNull().references(ChatRecord.databaseTableName, onDelete: .cascade)
                t.column("position", .integer).notNull()
                t.column("message", .text).notNull()
                t.primaryKey(["generation", "position"])
            }
        }
        migrator.registerMigration("v2-send-queues") { db in
            try db.create(table: SendQueueRecord.databaseTableName) { t in
                t.column("organizationID", .text).notNull()
                t.column("workspaceID", .text).notNull()
                t.column("chatID", .text).notNull()
                t.column("queue", .blob).notNull()
                t.primaryKey(["organizationID", "workspaceID", "chatID"])
            }
        }
        try migrator.migrate(writer)
        databases[account] = writer
        return writer
    }
}

private struct ChatRecord: Codable, Sendable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "chat"
    let generation: UUID
    let organizationID: String
    let workspaceID: String
    let chatID: String
    var revision: Int?
    var messageCount = 0
    var historyState: CloudHistoryState?
    var turnOpenings = [Int: CloudMessageRow]()

    static func lookup(_ key: ChatCacheKey) -> QueryInterfaceRequest<Self> {
        filter(Column("organizationID") == key.workspace.organizationID && Column("workspaceID") == key.workspace.workspaceID
               && Column("chatID") == key.chatID)
    }

    func read(_ key: ChatCacheKey, _ db: Database) throws -> ChatCacheRead {
        let snapshot = try revision.map { revision in
            let messages = try MessageRecord.filter(Column("generation") == generation).fetchAll(db)
            return TranscriptSnapshot(revision: revision, messageCount: messageCount,
                                      rows: Dictionary(uniqueKeysWithValues: messages.map { ($0.position, $0.message) }),
                                      historyState: historyState, turnOpenings: turnOpenings)
        }
        return ChatCacheRead(key: key, generation: generation, snapshot: snapshot)
    }
}

private struct MessageRecord: Codable, Sendable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "message"
    let generation: UUID
    let position: Int
    let message: CloudIndexedMessage
}

/// Queued messages share the account's database, so sign-out removes them with everything else the account saved, and
/// no other account can ever post them. Unlike transcript rows they are not a cache: nothing evicts them.
extension GRDBChatCache: SendJournal {
    public func sendQueue(_ chat: ChatCacheKey) throws -> ChatSendQueue {
        let writer = try database(for: chat.workspace.account)
        guard let record = try writer.read({ db in try SendQueueRecord.lookup(chat).fetchOne(db) }) else { return ChatSendQueue() }
        return try JSONDecoder().decode(ChatSendQueue.self, from: record.queue)
    }

    public func save(_ queue: ChatSendQueue, for chat: ChatCacheKey) throws {
        let writer = try database(for: chat.workspace.account)
        let bytes = try JSONEncoder().encode(queue)
        try writer.write { db in
            if queue.isEmpty {
                try SendQueueRecord.lookup(chat).deleteAll(db)
            } else {
                try SendQueueRecord(organizationID: chat.workspace.organizationID, workspaceID: chat.workspace.workspaceID,
                                    chatID: chat.chatID, queue: bytes).upsert(db)
            }
        }
    }

    public func chatsWithSends(_ account: ChatCacheKey.Account) throws -> [ChatCacheKey] {
        let writer = try database(for: account)
        return try writer.read { db in try SendQueueRecord.fetchAll(db) }.map {
            ChatCacheKey(workspace: .init(account: account, organizationID: $0.organizationID, workspaceID: $0.workspaceID),
                         chatID: $0.chatID)
        }
    }
}

private struct SendQueueRecord: Codable, Sendable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "send_queue"
    let organizationID: String
    let workspaceID: String
    let chatID: String
    let queue: Data

    static func lookup(_ key: ChatCacheKey) -> QueryInterfaceRequest<Self> {
        filter(Column("organizationID") == key.workspace.organizationID && Column("workspaceID") == key.workspace.workspaceID
               && Column("chatID") == key.chatID)
    }
}
