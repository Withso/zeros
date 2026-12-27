import Foundation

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
        guard let data = try? Data(contentsOf: list) else { return [] }
        return (try? JSONDecoder().decode([SharedChat].self, from: data)) ?? []
    }

    /// Leaves a message for the app, whole or not at all. `folder` has its files, each named by its item's id, and is
    /// gone afterwards: it is moved, so a long video takes no time and no room.
    public func add(_ message: SharedMessage, from folder: URL) throws {
        guard chats().contains(where: { $0.key == message.chat }) else { throw SharedInboxError.chatGone }
        try JSONEncoder().encode(message).write(to: folder.appending(path: Self.messageName))
        try prepare(inbox)
        try FileManager.default.moveItem(at: folder, to: self.folder(message))
    }

    // MARK: The app

    /// You opened this chat or sent something there, or its name changed while it was open.
    public func use(_ chat: SharedChat) throws {
        let workspace = Self.plain(chat.key.workspace)
        guard !purgedAccounts.contains(workspace.account) else { throw ChatCacheError.accountPurged }
        guard !purgedWorkspaces.contains(workspace) else { throw ChatCacheError.workspacePurged }
        let others = chats().filter { $0.key.workspace.account == workspace.account && $0.id != chat.id }
        try keep(Array(([chat] + others).prefix(Self.mostChats)))
    }

    /// What waits for this account, the oldest first. What another account left is erased.
    public func messages(of account: ChatCacheKey.Account) throws -> [SharedMessage] {
        try erase { $0.account != account }.sorted { $0.sharedAt < $1.sharedAt }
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
    public func remove(_ message: SharedMessage) throws { try AttachmentFiles.remove(folder(message)) }

    // MARK: Access

    /// Access to the workspace ended. Until `activate` confirms it again its chats can't be put back.
    public func purge(_ workspace: ChatCacheKey.Workspace) throws {
        let gone = Self.plain(workspace)
        purgedWorkspaces.insert(gone)
        suggestions?.forget(gone)
        try erase { $0 == gone }
    }

    public func activate(_ workspace: ChatCacheKey.Workspace) { purgedWorkspaces.remove(Self.plain(workspace)) }

    /// Erases every organization of the account except these, its complete membership list.
    public func purgeOrganizations(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) throws {
        let kept = Set(organizationIDs.map { $0.lowercased() })
        func isGone(_ workspace: ChatCacheKey.Workspace) -> Bool {
            workspace.account == account && !kept.contains(workspace.organizationID)
        }
        for workspace in Set(chats().map { Self.plain($0.key.workspace) }) where isGone(workspace) { suggestions?.forget(workspace) }
        try erase(isGone)
    }

    /// Sign-out: refused until sign-in activates the account.
    public func purge(_ account: ChatCacheKey.Account) throws {
        purgedAccounts.insert(account)
        suggestions?.forgetAll()
        try erase { $0.account == account }
    }

    public func activate(_ account: ChatCacheKey.Account) { purgedAccounts.remove(account) }

    /// Answers with the messages that are left. One that can't be read goes too: nobody could ever send it.
    @discardableResult
    private func erase(_ gone: (ChatCacheKey.Workspace) -> Bool) throws -> [SharedMessage] {
        let chats = chats(), kept = chats.filter { !gone(Self.plain($0.key.workspace)) }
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
