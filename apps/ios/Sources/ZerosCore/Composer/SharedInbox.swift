import Foundation
@preconcurrency import Dispatch

/// A chat you can share into from another app.
public struct SharedChat: Codable, Sendable, Equatable, Identifiable {
    public let key: ChatCacheKey
    public let title: String
    public let repository: String
    /// The workspace's title.
    public let workspace: String
    /// When you last opened the chat or sent something there.
    public let usedAt: Date

    public init(key: ChatCacheKey, title: String, repository: String, workspace: String, usedAt: Date) {
        self.key = key
        self.title = title
        self.repository = repository
        self.workspace = workspace
        self.usedAt = usedAt
    }

    fileprivate var choiceText: String {
        let owner = key.workspace.account
        let fields = [title, workspace, repository, key.chatID, key.workspace.organizationID,
                      key.workspace.workspaceID, owner.environment, owner.accountID]
        return fields.map { field in
            guard field.contains("%"), let decoded = field.removingPercentEncoding else { return field }
            return field + "\n;\n" + decoded
        }.joined(separator: "\n;\n")
    }

    public var safeToShare: Bool { SharedInbox.safeWords(choiceText) }

    /// iOS gets this with the chat's name, and hands it back when you tap the chat in the share sheet's top row.
    public var id: String {
        [key.workspace.organizationID.lowercased(), key.workspace.workspaceID.lowercased(), key.chatID]
            .joined(separator: "/")
    }
}

/// What you shared into a chat from another app: your words, and what you bring with them.
public struct SharedMessage: Codable, Sendable, Equatable, Identifiable {
    /// The message is sent under this id, so it can't go twice.
    public let id: String
    public let chat: ChatCacheKey
    public let text: String
    public let items: [ComposerItem]
    public let sharedAt: Date

    public init(id: String, chat: ChatCacheKey, text: String, items: [ComposerItem], sharedAt: Date) {
        self.id = id
        self.chat = chat
        self.text = text
        self.items = items
        self.sharedAt = sharedAt
    }
}

public enum SharedInboxError: Error, Sendable, Equatable {
    /// The app no longer has this chat: you signed out, or your access ended.
    case chatGone
    case unavailable
}

/// The names of your chats that iOS itself keeps, for the top row of its share sheet.
public protocol ShareSuggesting: Sendable {
    /// Access to the workspace ended.
    func forget(_ workspace: ChatCacheKey.Workspace)
    /// Nobody is signed in any more.
    func forgetAll()
}

/// The one folder the app and its share extension have in common. The app keeps the names of your last chats there, and
/// the extension leaves what you share. It never holds a sign-in: the refresh token works once, so an extension that
/// used it would sign the app out.
public actor SharedInbox {
    static let mostChats = 50
    static let messageName = "message.json"

    private let directory: URL
    /// They go with the chats here.
    private let suggestions: (any ShareSuggesting)?
    private var writable: [ChatCacheKey.Account: Set<String>] = [:]
    private var memberships: [ChatCacheKey.Account: Set<String>] = [:]
    private var purgedAccounts = Set<ChatCacheKey.Account>()
    private var purgedWorkspaces = Set<ChatCacheKey.Workspace>()

    #if canImport(Darwin)
    /// Nil in a build without the share extension: iOS gives it no such folder.
    public init?(channel: AppChannel, suggestions: (any ShareSuggesting)? = nil) {
        guard let group = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: "group." + channel.rawValue) else { return nil }
        self.init(directory: group.appending(path: "Share", directoryHint: .isDirectory), suggestions: suggestions)
    }
    #endif

    public init(directory: URL, suggestions: (any ShareSuggesting)? = nil) {
        self.directory = directory
        self.suggestions = suggestions
    }

    // MARK: The extension

    /// Your last chats, the one you used last first.
    public func chats() -> [SharedChat] {
        (try? locked { readChats() }) ?? []
    }

    public func options() -> SharedSessionOptions? {
        try? locked { readOptions() }
    }

    // Repair older snapshots under the same lock as publication. A stale read must
    // never erase a different process’s newly authorized choices.
    private func readChats() -> [SharedChat] {
        guard let data = try? Data(contentsOf: list),
              let rows = try? JSONDecoder().decode([SharedChat].self, from: data) else { return [] }
        if Self.safeWords(rows.map(\.choiceText).joined(separator: "\n;\n")) { return rows }
        let kept = rows.filter(\.safeToShare)
        if kept.count != rows.count { try? keep(kept) }
        return kept
    }

    private func readOptions() -> SharedSessionOptions? {
        guard let data = try? Data(contentsOf: index) else { return nil }
        guard Self.safeIndex(data) else {
            try? AttachmentFiles.remove(index)
            return nil
        }
        return try? JSONDecoder().decode(SharedSessionOptions.self, from: data)
    }

    public func add(_ message: SharedMessage, from folder: URL) throws {
        try locked {
            guard readChats().contains(where: { $0.key == message.chat }) else { throw SharedInboxError.chatGone }
            guard AttachmentFiles.isID(message.id), Self.accepts(message.text, items: message.items) else {
                throw SharedInboxError.unavailable
            }
            try deliver(message, items: message.items, from: folder, to: self.folder(message))
        }
    }

    public func add(_ session: SharedSession, from folder: URL) throws {
        try locked {
            guard readOptions()?.accepts(session) == true else { throw SharedInboxError.unavailable }
            for item in session.items {
                guard try AttachmentFile(folder.appending(path: item.id)).size == item.size else {
                    throw SharedInboxError.unavailable
                }
            }
            try deliver(session, items: session.items, from: folder, to: sessions.appending(path: session.id))
        }
    }

    public static func safeWords(_ text: String) -> Bool {
        guard !text.isEmpty else { return true }
        let words = text.removingPercentEncoding ?? text
        guard ProviderText.withoutSecrets(words) == words,
              words == text || ProviderText.withoutSecrets(text) == text else { return false }
        for part in words.split(whereSeparator: { $0.isWhitespace }) where part.contains("://") {
            guard let url = URLComponents(string: String(part)), let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
                  url.user == nil, url.password == nil, url.host != nil else { return false }
            var fragment = URLComponents()
            fragment.query = url.fragment
            let keys = ((url.queryItems ?? []) + (fragment.queryItems ?? [])).map { $0.name.lowercased() }
            if keys.contains(where: { name in
                let key = name.filter { $0.isLetter || $0.isNumber }
                return ["signature", "sig", "code", "key", "auth", "authorization", "credential", "token",
                        "secret", "password", "session", "sessionid"].contains { key.hasSuffix($0) }
            }) { return false }
        }
        return true
    }

    static func accepts(_ text: String, items: [ComposerItem]) -> Bool {
        items.count <= AttachmentPolicy.maxCount && Set(items.map(\.id)).count == items.count &&
            safeWords(text) && items.allSatisfy {
                AttachmentFiles.isID($0.id) && $0.file == $0.id && $0.state == .waiting &&
                    [.photo, .file, .video, .pastedText].contains($0.kind) && safeWords($0.name) &&
                    AttachmentPolicy.verdict(name: $0.name, mimeType: $0.mimeType, size: $0.size) == .allowed
            }
    }

    private func deliver(_ request: some Encodable, items: [ComposerItem], from folder: URL, to target: URL) throws {
        let ids = Set(items.map(\.id))
        for file in try AttachmentFiles.contents(folder) where !ids.contains(file.lastPathComponent) {
            try AttachmentFiles.remove(file)
        }
        try JSONEncoder().encode(request).write(to: folder.appending(path: Self.messageName), options: .atomic)
        try prepare(target.deletingLastPathComponent())
        guard rename(folder.path, target.path) == 0 else { throw AttachmentFilesError.failed }
    }

    // Actors serialize only their own process. Lock the permanent directory across authorization,
    // rename and revocation, never across an await or a file upload.
    private func locked<T>(_ body: () throws -> T) throws -> T {
        try prepare(directory)
        let fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        guard fd >= 0 else { throw AttachmentFilesError.failed }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw AttachmentFilesError.failed }
        defer { _ = flock(fd, LOCK_UN) }
        return try body()
    }

    private var index: URL { directory.appending(path: "options.json") }
    private var sessions: URL { directory.appending(path: "Sessions", directoryHint: .isDirectory) }

    // Check decoded values, including labels, identifiers and nested provider choices.
    // JSON escapes and percent encoding must not hide a protected value.
    private static func safeIndex(_ data: Data) -> Bool {
        guard let root = try? JSONSerialization.jsonObject(with: data) else { return false }
        var fields: [String] = []
        func collect(_ value: Any) {
            if let text = value as? String {
                fields.append(text)
                if text.contains("%"), let decoded = text.removingPercentEncoding { fields.append(decoded) }
            } else if let object = value as? [String: Any] {
                object.values.forEach(collect)
            } else if let array = value as? [Any] {
                array.forEach(collect)
            }
        }
        collect(root)
        let text = fields.joined(separator: "\n;\n")
        return !text.contains("://") && ProviderText.withoutSecrets(text) == text
    }

    public func publish(_ value: SharedSessionOptions) throws {
        try locked {
            guard !Task.isCancelled, !purgedAccounts.contains(value.account),
                  memberships[value.account]?.contains(value.organizationID.lowercased()) != false,
                  writable[value.account]?.contains(value.organizationID.lowercased()) != false else {
                throw SharedInboxError.unavailable
            }
            let data = try JSONEncoder().encode(value)
            guard Self.safeIndex(data) else {
                try AttachmentFiles.remove(index)
                throw SharedInboxError.unavailable
            }
            try data.write(to: index, options: .atomic)
        }
    }

    public func withdraw(_ account: ChatCacheKey.Account) throws {
        try locked {
            guard !Task.isCancelled, readOptions()?.account == account else { return }
            try AttachmentFiles.remove(index)
        }
    }

    /// A seat can become read-only without losing membership. Hide its destinations but retain queued work.
    public func restrictSharing(to organizations: Set<String>, of account: ChatCacheKey.Account) throws {
        let allowed = Set(organizations.map { $0.lowercased() })
        guard !purgedAccounts.contains(account) else { throw ChatCacheError.accountPurged }
        writable[account] = allowed
        try locked {
            if let value = readOptions() {
                if value.account != account || !allowed.contains(value.organizationID.lowercased()) {
                    try AttachmentFiles.remove(index)
                }
            } else { try AttachmentFiles.remove(index) }
            let current = readChats()
            let kept = current.filter { chat in
                let owner = Self.plain(chat.key.workspace)
                if owner.account == account && allowed.contains(owner.organizationID) { return true }
                suggestions?.forget(owner)
                return false
            }
            if kept.count != current.count { try keep(kept) }
        }
    }

    /// Subscribe before the initial scan. A rename can arrive with the app already active.
    public func arrivals() -> AsyncStream<Void> {
        let (stream, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        #if os(iOS)
        try? prepare(sessions)
        let fd = open(sessions.path, O_EVTONLY | O_CLOEXEC)
        guard fd >= 0 else { continuation.finish(); return stream }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: .write, queue: .global())
        source.setRegistrationHandler { continuation.yield(()) }
        source.setEventHandler { continuation.yield(()) }
        source.setCancelHandler { close(fd) }
        continuation.onTermination = { _ in source.cancel() }
        source.resume()
        #else
        continuation.finish()
        #endif
        return stream
    }

    public func pending(_ account: ChatCacheKey.Account, organizationID: String) throws -> [SharedSession] {
        try locked {
            try AttachmentFiles.contents(sessions).compactMap { folder -> SharedSession? in
                guard let session = try? readSession(folder) else { return nil }
                return session.account == account && session.organizationID == organizationID && session.valid ? session : nil
            }.sorted { $0.sharedAt < $1.sharedAt }
        }
    }

    private func readSession(_ folder: URL) throws -> SharedSession {
        let data = try Data(contentsOf: folder.appending(path: Self.messageName))
        let session = try JSONDecoder().decode(SharedSession.self, from: data)
        guard session.id == folder.lastPathComponent else { throw SharedInboxError.unavailable }
        return session
    }

    public func file(_ item: ComposerItem, sessionID: String) throws -> AttachmentFile {
        guard AttachmentFiles.isID(item.id), UUID(uuidString: sessionID) != nil else { throw SharedInboxError.unavailable }
        let file = try AttachmentFile(sessions.appending(path: sessionID).appending(path: item.id))
        guard file.size == item.size else { throw SharedInboxError.unavailable }
        return file
    }

    public func remove(_ session: SharedSession) throws {
        try locked {
            guard UUID(uuidString: session.id) != nil else { throw SharedInboxError.unavailable }
            let folder = sessions.appending(path: session.id)
            guard try readSession(folder) == session else { throw SharedInboxError.unavailable }
            try AttachmentFiles.remove(folder)
        }
    }

    private func purgeSessions(_ gone: (ChatCacheKey.Account, String) -> Bool) throws {
        if let value = readOptions(), gone(value.account, value.organizationID.lowercased()) {
            try AttachmentFiles.remove(index)
        }
        for folder in try AttachmentFiles.contents(sessions) {
            do {
                let session = try readSession(folder)
                if gone(session.account, session.organizationID.lowercased()) { try AttachmentFiles.remove(folder) }
            } catch is DecodingError {
                try AttachmentFiles.remove(folder)
            } catch SharedInboxError.unavailable {
                try AttachmentFiles.remove(folder)
            } catch CocoaError.fileReadNoSuchFile {
                try AttachmentFiles.remove(folder)
            }
        }
    }

    // MARK: The app

    /// You opened this chat or sent something there, or its name changed while it was open.
    public func use(_ chat: SharedChat) throws {
        let workspace = Self.plain(chat.key.workspace)
        guard !purgedAccounts.contains(workspace.account) else { throw ChatCacheError.accountPurged }
        guard !purgedWorkspaces.contains(workspace) else { throw ChatCacheError.workspacePurged }
        guard memberships[workspace.account]?.contains(workspace.organizationID) != false,
              writable[workspace.account]?.contains(workspace.organizationID) != false else { throw ChatCacheError.workspacePurged }
        try locked {
            if let value = readOptions(), value.account != workspace.account { try AttachmentFiles.remove(index) }
            let others = readChats().filter { $0.key.workspace.account == workspace.account && $0.id != chat.id }
            guard chat.safeToShare else {
                try keep(others)
                return
            }
            try keep(Array(([chat] + others).prefix(Self.mostChats)))
        }
    }

    /// What waits for this account, the oldest first. What another account left is erased.
    public func messages(of account: ChatCacheKey.Account) throws -> [SharedMessage] {
        try locked { try erase { $0.account != account }.sorted { $0.sharedAt < $1.sharedAt } }
    }

    /// The message as its chat sends it, with its files copied into the chat's own folder, where they share their room.
    /// It stays here until `remove`, so it isn't lost when the app is closed before it stands in the chat's queue.
    public func draft(of message: SharedMessage, in files: AttachmentFiles) async throws -> ComposerDraft {
        var items = message.items
        for index in items.indices {
            do {
                try await files.copy(folder(message).appending(path: items[index].id), as: items[index].id,
                                     in: message.chat)
            } catch let error as AttachmentFilesError where error != .failed {
                items[index].state = error == .tooLarge ? .tooLarge : .notFound
            }
        }
        return ComposerDraft(text: ComposerText(message.text), items: items, changedAt: message.sharedAt)
    }

    /// The message stands in its chat's queue.
    public func remove(_ message: SharedMessage) throws {
        guard AttachmentFiles.isID(message.id) else { throw SharedInboxError.unavailable }
        try locked { try AttachmentFiles.remove(folder(message)) }
    }

    // MARK: Access

    /// Access to the workspace ended. Until `activate` confirms it again its chats can't be put back.
    public func purge(_ workspace: ChatCacheKey.Workspace) throws {
        let gone = Self.plain(workspace)
        purgedWorkspaces.insert(gone)
        suggestions?.forget(gone)
        try locked { _ = try erase { $0 == gone } }
    }

    public func activate(_ workspace: ChatCacheKey.Workspace) { purgedWorkspaces.remove(Self.plain(workspace)) }

    /// Erases every organization of the account except these, its complete membership list.
    public func purgeOrganizations(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) throws {
        let kept = Set(organizationIDs.map { $0.lowercased() })
        func isGone(_ workspace: ChatCacheKey.Workspace) -> Bool {
            workspace.account == account && !kept.contains(workspace.organizationID)
        }
        for workspace in Set(chats().map { Self.plain($0.key.workspace) }) where isGone(workspace) { suggestions?.forget(workspace) }
        memberships[account] = kept
        try locked {
            try purgeSessions { $0 != account || !kept.contains($1) }
            try erase(isGone)
        }
    }

    /// Sign-out: refused until sign-in activates the account.
    public func purge(_ account: ChatCacheKey.Account) throws {
        purgedAccounts.insert(account)
        suggestions?.forgetAll()
        memberships[account] = nil
        writable[account] = nil
        try locked {
            if readOptions() == nil { try AttachmentFiles.remove(index) }
            try purgeSessions { person, _ in person == account }
            try erase { $0.account == account }
        }
    }

    public func activate(_ account: ChatCacheKey.Account) { purgedAccounts.remove(account) }

    /// Answers with the messages that are left. One that can't be read goes too: nobody could ever send it.
    @discardableResult
    private func erase(_ gone: (ChatCacheKey.Workspace) -> Bool) throws -> [SharedMessage] {
        let chats = readChats(), kept = chats.filter { !gone(Self.plain($0.key.workspace)) }
        if kept.count < chats.count { try keep(kept) }
        var left: [SharedMessage] = []
        for folder in try AttachmentFiles.contents(inbox) {
            if let message = message(in: folder), !gone(Self.plain(message.chat.workspace)) {
                left.append(message)
            } else {
                try AttachmentFiles.remove(folder)
            }
        }
        return left
    }

    /// An organization's and a workspace's id match in any letter case, as everywhere else.
    private static func plain(_ workspace: ChatCacheKey.Workspace) -> ChatCacheKey.Workspace {
        .init(account: workspace.account, organizationID: workspace.organizationID.lowercased(),
              workspaceID: workspace.workspaceID.lowercased())
    }

    // MARK: Files

    private var list: URL { directory.appending(path: "chats.json") }
    private var inbox: URL { directory.appending(path: "Inbox", directoryHint: .isDirectory) }
    private func folder(_ message: SharedMessage) -> URL {
        inbox.appending(path: message.id, directoryHint: .isDirectory)
    }

    private func keep(_ chats: [SharedChat]) throws {
        try prepare(directory)
        try JSONEncoder().encode(chats).write(to: list, options: .atomic)
    }

    /// Nil for what isn't a message of ours, whose id is its folder's name.
    private func message(in folder: URL) -> SharedMessage? {
        guard let data = try? Data(contentsOf: folder.appending(path: Self.messageName)),
              let message = try? JSONDecoder().decode(SharedMessage.self, from: data),
              message.id == folder.lastPathComponent else { return nil }
        return message
    }

    /// Like the message field's own files, this never goes into a backup.
    private func prepare(_ folder: URL) throws {
        guard !FileManager.default.fileExists(atPath: folder.path) else { return }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var top = directory
        try top.setResourceValues(values)
    }
}
