import CryptoKit
import Foundation
internal import GRDB

/// The app owns one cache for its sandbox; pool access and file removal share this actor.
public actor GRDBChatCache: ChatCache, AttachmentJournal {
    /// What you bring with messages that aren't sent. Every purge here is one there too.
    public nonisolated let attachments: AttachmentFiles
    /// And what you shared from other apps, which is purged here as well.
    public nonisolated let shared: SharedInbox?
    private let directory: URL?
    private let afterWritingRows: @Sendable (Int) throws -> Void
    private var databases: [ChatCacheKey.Account: any DatabaseWriter] = [:]
    private var purgedAccounts = Set<ChatCacheKey.Account>()
    private var purgedWorkspaces = Set<Fence>()
    /// Each account's complete membership list from its last `purgeOrganizations`, in lowercase.
    private var members: [ChatCacheKey.Account: Set<String>] = [:]

    public init(shared: SharedInbox? = nil) {
        self.init(directory: URL.applicationSupportDirectory.appending(path: "ChatCache", directoryHint: .isDirectory),
                  shared: shared)
    }

    public static func inMemory(shared: SharedInbox? = nil) -> GRDBChatCache {
        GRDBChatCache(shared: shared, inMemoryAfterWritingRows: { _ in })
    }

    init(directory: URL, shared: SharedInbox? = nil) {
        self.directory = directory
        self.shared = shared
        attachments = AttachmentFiles(directory: directory.appending(path: "Composer", directoryHint: .isDirectory))
        afterWritingRows = { _ in }
    }

    init(shared: SharedInbox? = nil, inMemoryAfterWritingRows: @escaping @Sendable (Int) throws -> Void = { _ in }) {
        directory = nil
        self.shared = shared
        attachments = AttachmentFiles(directory: URL.temporaryDirectory
            .appending(path: "Composer-" + UUID().uuidString, directoryHint: .isDirectory))
        afterWritingRows = inMemoryAfterWritingRows
    }

    public func read(_ key: ChatCacheKey) throws -> ChatCacheRead {
        let writer = try open(key.workspace)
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
        guard !purgedAccounts.contains(account), !purgedWorkspaces.contains(Fence(base.key.workspace)),
              admits(account, base.key.workspace.organizationID), let writer = databases[account] else { return .invalidated }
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
            if let senders = chat.senders {
                let ids = Set(next.rows.values.map(\.msgId) + next.turnOpenings.values.map(\.msgId))
                chat.senders = senders.filter { ids.contains($0.key) }
            }
            try chat.update(db)
            return .committed
        }
    }

    public func rememberSenders(_ people: [String: String], for page: ChatCacheRead) async throws {
        guard !people.isEmpty, let writer = databases[page.key.workspace.account] else { return }
        try await writer.write { db in
            guard var chat = try ChatRecord.lookup(page.key).fetchOne(db), chat.generation == page.generation,
                  let snapshot = try chat.read(page.key, db).snapshot else { return }
            let ids = Set(snapshot.rows.values.map(\.msgId) + snapshot.turnOpenings.values.map(\.msgId))
            let known = (chat.senders ?? [:]).merging(people.filter { ids.contains($0.key) }) { $1 }
            if known != chat.senders {
                chat.senders = known
                try chat.update(db)
            }
        }
    }

    public func eraseTranscripts(_ ids: Set<String>, in workspace: ChatCacheKey.Workspace) throws {
        let writer = try open(workspace)
        // Each generation owns its messages. Removing it also rejects a reply that used it as a base.
        _ = try writer.write { db in
            try ChatRecord.filter(Self.matching(workspace) && ids.contains(Column("chatID"))).deleteAll(db)
        }
    }

    /// Access to the workspace ended. Its chats and queued messages go, and until `activate` confirms access again no
    /// late read, commit or queue save can put any of them back. Ids match in any letter case: the account stream
    /// names workspaces in lowercase while reads keep the server's spelling.
    public func purge(_ scope: ChatCacheKey.Workspace) async throws {
        let rows = Result { try eraseRows(of: scope) }
        async let files: Void = attachments.purge(scope)
        async let share: Void? = shared?.purge(scope)
        _ = try await (files, share)
        try rows.get()
    }

    private func eraseRows(of scope: ChatCacheKey.Workspace) throws {
        let writer = try database(for: scope.account)
        purgedWorkspaces.insert(Fence(scope))
        _ = try writer.write { db in
            try ChatRecord.filter(Self.matching(scope)).deleteAll(db)
            try SendQueueRecord.filter(Self.matching(scope)).deleteAll(db)
            try SavedReadRecord.filter(Self.matching(scope)).deleteAll(db)
        }
    }

    /// Access to the workspace was confirmed again after a purge: it starts empty.
    public func activate(_ scope: ChatCacheKey.Workspace) async throws {
        purgedWorkspaces.remove(Fence(scope))
        await attachments.activate(scope)
        await shared?.activate(scope)
    }

    /// Erases every organization the account no longer belongs to, by the server's complete membership list. Until a
    /// later list names one of them again, its reads, commits and saves are refused, so a save still on its way when
    /// access ended can't put its queue back.
    public func purgeOrganizations(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) async throws {
        let rows = Result { try eraseRows(of: account, keeping: organizationIDs) }
        async let files: Void = attachments.purgeOrganizations(of: account, keeping: organizationIDs)
        async let share: Void? = shared?.purgeOrganizations(of: account, keeping: organizationIDs)
        _ = try await (files, share)
        try rows.get()
    }

    private func eraseRows(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) throws {
        let writer = try database(for: account)
        let kept = organizationIDs.map { $0.lowercased() }
        members[account] = Set(kept)
        _ = try writer.write { db in
            try ChatRecord.filter(!kept.contains(Column("organizationID").collating(.nocase))).deleteAll(db)
            try SendQueueRecord.filter(!kept.contains(Column("organizationID").collating(.nocase))).deleteAll(db)
            try CreateIntentRecord.filter(!kept.contains(Column("organizationID").collating(.nocase))).deleteAll(db)
            try SavedReadRecord.filter(Column("organizationID") != SavedReadRecord.none
                                       && !kept.contains(Column("organizationID").collating(.nocase))).deleteAll(db)
        }
    }

    public func purge(_ scope: ChatCacheKey.Account) async throws {
        purgedAccounts.insert(scope)
        purgedWorkspaces = purgedWorkspaces.filter { $0.account != scope }
        members[scope] = nil
        let database = Result { try removeDatabase(for: scope) }
        async let files: Void = attachments.purge(scope)
        async let share: Void? = shared?.purge(scope)
        _ = try await (files, share)
        try database.get()
    }

    /// No membership list yet admits every organization: launch erases the ones a list leaves out before queues resume.
    private func admits(_ account: ChatCacheKey.Account, _ organizationID: String) -> Bool {
        members[account]?.contains(organizationID.lowercased()) ?? true
    }

    private struct Fence: Hashable {
        let account: ChatCacheKey.Account
        let organizationID: String
        let workspaceID: String

        init(_ scope: ChatCacheKey.Workspace) {
            account = scope.account
            organizationID = scope.organizationID.lowercased()
            workspaceID = scope.workspaceID.lowercased()
        }
    }

    private static func matching(_ scope: ChatCacheKey.Workspace) -> SQLExpression {
        Column("organizationID").collating(.nocase) == scope.organizationID
            && Column("workspaceID").collating(.nocase) == scope.workspaceID
    }

    private func open(_ scope: ChatCacheKey.Workspace) throws -> any DatabaseWriter {
        let writer = try database(for: scope.account)
        guard !purgedWorkspaces.contains(Fence(scope)), admits(scope.account, scope.organizationID) else {
            throw ChatCacheError.workspacePurged
        }
        return writer
    }

    public func activate(_ account: ChatCacheKey.Account) async throws {
        try await attachments.activate(account)
        await shared?.activate(account)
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
        migrator.registerMigration("v3-create-intents") { db in
            try db.create(table: CreateIntentRecord.databaseTableName) { t in
                t.primaryKey("organizationID", .text)
                t.column("intent", .blob).notNull()
            }
        }
        migrator.registerMigration("v4-preferences") { db in
            try db.create(table: PreferenceRecord.databaseTableName) { t in
                t.primaryKey("name", .text)
                t.column("value", .blob).notNull()
            }
        }
        migrator.registerMigration("v5-saved-reads") { db in
            try db.create(table: SavedReadRecord.databaseTableName) { t in
                t.column("organizationID", .text).notNull()
                t.column("workspaceID", .text).notNull()
                t.column("name", .text).notNull()
                t.column("value", .blob).notNull()
                t.column("savedAt", .double).notNull()
                t.primaryKey(["organizationID", "workspaceID", "name"])
            }
        }
        migrator.registerMigration("v6-chat-senders") { db in
            try db.alter(table: ChatRecord.databaseTableName) { t in t.add(column: "senders", .text) }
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
    var senders: [String: String]?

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
        return ChatCacheRead(key: key, generation: generation, snapshot: snapshot, senders: senders ?? [:])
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
        let writer = try open(chat.workspace)
        guard let record = try writer.read({ db in try SendQueueRecord.lookup(chat).fetchOne(db) }) else { return ChatSendQueue() }
        return try JSONDecoder().decode(ChatSendQueue.self, from: record.queue)
    }

    public nonisolated static func storageFailure(_ error: Error) -> Bool {
        if let db = error as? DatabaseError { return db.resultCode == .SQLITE_FULL || db.resultCode == .SQLITE_IOERR }
        if let disk = error as? CocoaError { return disk.code == .fileWriteOutOfSpace || disk.code == .fileWriteUnknown }
        return (error as? POSIXError).map { $0.code == .ENOSPC || $0.code == .EIO } ?? false
    }

    public func save(_ queue: ChatSendQueue, for chat: ChatCacheKey) throws {
        let writer = try open(chat.workspace)
        let bytes = try JSONEncoder().encode(queue)
        try writer.write { db in
            if queue.holdsNothing {
                try SendQueueRecord.lookup(chat).deleteAll(db)
            } else {
                try SendQueueRecord(organizationID: chat.workspace.organizationID, workspaceID: chat.workspace.workspaceID,
                                    chatID: chat.chatID, queue: bytes).upsert(db)
                if !queue.entries.isEmpty {
                    try NewChatHandoff.consume(queue, in: chat, db: db)
                    try ChatPlanDestination.record(queue, in: chat, db: db)
                    try NewSessionHandoff.record(queue.entries.map(\.id), in: chat, db: db)
                }
            }
        }
    }

    public func chatsWithSends(_ account: ChatCacheKey.Account) throws -> [ChatCacheKey] {
        let writer = try database(for: account)
        // One kept only for how its last turn ended has nothing to go on with.
        return try writer.read { db in try SendQueueRecord.fetchAll(db) }.filter {
            (try? JSONDecoder().decode(ChatSendQueue.self, from: $0.queue))?.isEmpty != true
        }.map {
            ChatCacheKey(workspace: .init(account: account, organizationID: $0.organizationID, workspaceID: $0.workspaceID),
                         chatID: $0.chatID)
        }
    }
}

/// A crash after the first queue save must not bring the same message back as a private draft.
private struct NewChatHandoff: Decodable {
    let chatID: String
    let messageID: String

    static func consume(_ queue: ChatSendQueue, in chat: ChatCacheKey, db: Database) throws {
        let scope = SavedReadScope.workspace(organizationID: chat.workspace.organizationID, workspaceID: chat.workspace.workspaceID)
        let source = SavedReadRecord.lookup("newChat.v1", scope)
        guard let saved = try source.fetchOne(db),
              let draft = try? JSONDecoder().decode(Self.self, from: saved.value),
              draft.chatID == chat.chatID, queue.entries.contains(where: { $0.id == draft.messageID }) else { return }
        try source.deleteAll(db)
        try SavedReadRecord.lookup("newChat.files.v1", scope).deleteAll(db)
    }
}

/// Indexed by the original chat and written plan. A destination can drain before its source screen returns.
public struct ChatPlanDestination: Codable, Sendable, Equatable {
    public let chatID: String
    public let messageID: String

    public static func handoffs(from chatID: String) -> String { "newChat.handoffs.v1." + chatID }
    public static func plan(in chatID: String) -> String { "newChat.plan.v1." + chatID }

    private struct Header: Decodable {
        let sourceChatID: String
        let planID: String
        let id: String
    }

    private enum Conflict: Error { case alreadySent }

    fileprivate static func record(_ queue: ChatSendQueue, in chat: ChatCacheKey, db: Database) throws {
        let scope = SavedReadScope.workspace(organizationID: chat.workspace.organizationID, workspaceID: chat.workspace.workspaceID)
        guard let saved = try SavedReadRecord.lookup(plan(in: chat.chatID), scope).fetchOne(db),
              let source = try? JSONDecoder().decode(Header.self, from: saved.value),
              queue.entries.contains(where: { $0.id == source.id }) else { return }
        let name = handoffs(from: source.sourceChatID)
        var sent: [String: Self] = [:]
        if let record = try SavedReadRecord.lookup(name, scope).fetchOne(db) {
            sent = try JSONDecoder().decode([String: Self].self, from: record.value)
        }
        let destination = Self(chatID: chat.chatID, messageID: source.id)
        if let previous = sent[source.planID] {
            guard previous == destination else { throw Conflict.alreadySent }
            return
        }
        sent[source.planID] = destination
        try SavedReadRecord(organizationID: saved.organizationID, workspaceID: saved.workspaceID, name: name,
                            value: JSONEncoder().encode(sent), savedAt: Date().timeIntervalSince1970).upsert(db)
    }
}

/// Read only the transfer header of a new session. The sender can drain immediately after its save
/// returns, and the queue forgets completed turns. Commit the ownership change in that same transaction.
/// A separate row survives older draft writes already in flight. Keep markers for every active transfer.
private struct NewSessionHandoff: Decodable {
    struct Message: Decodable { let id: String }
    let receipt: String?
    let destination: ChatCacheKey?
    let waiting: [Message]
    let starts: [NewSessionHandoff]?

    static func record(_ ids: [String], in chat: ChatCacheKey, db: Database) throws {
        let scope = SavedReadScope.organization(chat.workspace.organizationID)
        guard let source = try SavedReadRecord.lookup("newSession.v1", scope).fetchOne(db),
              let home = try? JSONDecoder().decode(Self.self, from: source.value) else { return }
        let active = [home] + (home.starts ?? [])
        guard let draft = active.first(where: { $0.destination == chat }), let receipt = draft.receipt else { return }
        let moved = Set(draft.waiting.map(\.id)).intersection(ids)
        guard !moved.isEmpty else { return }
        let name = "newSession.sent.v1"
        var known = [String: Set<String>]()
        if let saved = try SavedReadRecord.lookup(name, scope).fetchOne(db) {
            known = try JSONDecoder().decode([String: Set<String>].self, from: saved.value)
        }
        guard !moved.isSubset(of: known[receipt] ?? []) else { return }
        let receipts = Set(active.compactMap(\.receipt))
        known = known.filter { receipts.contains($0.key) }
        known[receipt, default: []].formUnion(moved)
        let value = try JSONEncoder().encode(known)
        try SavedReadRecord(organizationID: source.organizationID, workspaceID: source.workspaceID, name: name,
                            value: value, savedAt: Date().timeIntervalSince1970).upsert(db)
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

extension GRDBChatCache: CreateJournal {
    public func createIntent(_ account: ChatCacheKey.Account, organizationID: String) throws -> CloudCreateIntent {
        let writer = try database(for: account)
        // Refused like its save while the membership list leaves the organization out, rather than read as empty.
        guard admits(account, organizationID) else { throw ChatCacheError.workspacePurged }
        guard let record = try writer.read({ db in try CreateIntentRecord.lookup(organizationID).fetchOne(db) }) else {
            return CloudCreateIntent()
        }
        return try JSONDecoder().decode(CloudCreateIntent.self, from: record.intent)
    }

    public func save(_ intent: CloudCreateIntent, account: ChatCacheKey.Account, organizationID: String) throws {
        let writer = try database(for: account)
        guard admits(account, organizationID) else { throw ChatCacheError.workspacePurged }
        let bytes = try JSONEncoder().encode(intent)
        try writer.write { db in
            if intent.key == nil {
                try CreateIntentRecord.lookup(organizationID).deleteAll(db)
            } else {
                try CreateIntentRecord(organizationID: organizationID.lowercased(), intent: bytes).upsert(db)
            }
        }
    }
}

private struct CreateIntentRecord: Codable, Sendable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "create_intent"
    let organizationID: String
    let intent: Data

    static func lookup(_ organizationID: String) -> QueryInterfaceRequest<Self> {
        filter(Column("organizationID") == organizationID.lowercased())
    }
}

/// The account's own choices on this iPhone share its database, so sign-out removes them too.
extension GRDBChatCache: PreferenceJournal {
    public func preference(_ name: String, account: ChatCacheKey.Account) throws -> Data? {
        let writer = try database(for: account)
        return try writer.read { db in try PreferenceRecord.fetchOne(db, key: name)?.value }
    }

    public func save(preference value: Data?, named name: String, account: ChatCacheKey.Account) throws {
        let writer = try database(for: account)
        try writer.write { db in
            if let value {
                try PreferenceRecord(name: name, value: value).upsert(db)
            } else {
                _ = try PreferenceRecord.deleteOne(db, key: name)
            }
        }
    }
}

private struct PreferenceRecord: Codable, Sendable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "preference"
    let name: String
    let value: Data
}

/// The saved copy shares the account's database, so sign-out removes it, and the fences that refuse a removed
/// organization's or workspace's chats refuse its saved reads too.
extension GRDBChatCache: SavedReadJournal {
    public func savedRead(_ name: String, in scope: SavedReadScope, of account: ChatCacheKey.Account) throws -> SavedRead? {
        let writer = try database(for: account)
        guard admits(scope, of: account) else { throw ChatCacheError.workspacePurged }
        return try writer.read { db in try SavedReadRecord.lookup(name, scope).fetchOne(db) }?.read
    }

    public func savedReads(_ name: String, inWorkspacesOf organizationID: String,
                           of account: ChatCacheKey.Account) throws -> [String: SavedRead] {
        let writer = try database(for: account)
        guard admits(account, organizationID) else { throw ChatCacheError.workspacePurged }
        let records = try writer.read { db in
            try SavedReadRecord.filter(Column("organizationID") == organizationID.lowercased()
                                       && Column("workspaceID") != SavedReadRecord.none && Column("name") == name).fetchAll(db)
        }
        var reads: [String: SavedRead] = [:]
        for record in records where admits(.workspace(organizationID: organizationID, workspaceID: record.workspaceID), of: account) {
            reads[record.workspaceID] = record.read
        }
        return reads
    }

    public func save(_ changes: [SavedReadChange], of account: ChatCacheKey.Account, at date: Date) throws {
        let writer = try database(for: account)
        let admitted = changes.filter { admits($0.scope, of: account) }
        guard !admitted.isEmpty else { return }
        try writer.write { db in
            for change in admitted {
                if let value = change.value {
                    let (organizationID, workspaceID) = SavedReadRecord.ids(change.scope)
                    try SavedReadRecord(organizationID: organizationID, workspaceID: workspaceID, name: change.name,
                                        value: value, savedAt: date.timeIntervalSince1970).upsert(db)
                } else {
                    try SavedReadRecord.lookup(change.name, change.scope).deleteAll(db)
                }
            }
        }
    }

    private func admits(_ scope: SavedReadScope, of account: ChatCacheKey.Account) -> Bool {
        switch scope {
        case .account: true
        case .organization(let organizationID): admits(account, organizationID)
        case .workspace(let organizationID, let workspaceID):
            !purgedWorkspaces.contains(Fence(.init(account: account, organizationID: organizationID, workspaceID: workspaceID)))
                && admits(account, organizationID)
        }
    }
}

private struct SavedReadRecord: Codable, Sendable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "saved_read"
    /// The id column of a read that no organization or workspace owns.
    static let none = ""
    let organizationID: String
    let workspaceID: String
    let name: String
    let value: Data
    let savedAt: Double

    var read: SavedRead { SavedRead(value: value, savedAt: Date(timeIntervalSince1970: savedAt)) }

    /// Ids in lowercase: the account stream names workspaces in lowercase while reads keep the server's spelling.
    static func ids(_ scope: SavedReadScope) -> (String, String) {
        switch scope {
        case .account: (none, none)
        case .organization(let organizationID): (organizationID.lowercased(), none)
        case .workspace(let organizationID, let workspaceID): (organizationID.lowercased(), workspaceID.lowercased())
        }
    }

    static func lookup(_ name: String, _ scope: SavedReadScope) -> QueryInterfaceRequest<Self> {
        let (organizationID, workspaceID) = ids(scope)
        return filter(Column("organizationID") == organizationID && Column("workspaceID") == workspaceID
                      && Column("name") == name)
    }
}
