import Foundation

/// What a screen last read from the server, and when, so the app can open on it while the server can't be reached.
public struct SavedRead: Sendable, Equatable {
    public let value: Data
    public let savedAt: Date

    public init(value: Data, savedAt: Date) {
        self.value = value
        self.savedAt = savedAt
    }
}

/// Which part of the account a read belongs to. An organization's and a workspace's reads go when access to them
/// ends, like their chats.
public enum SavedReadScope: Hashable, Sendable {
    case account
    case organization(String)
    case workspace(organizationID: String, workspaceID: String)
}

public struct SavedReadChange: Sendable {
    public let name: String
    public let scope: SavedReadScope
    /// Nil erases the saved read.
    public let value: Data?

    public init(_ name: String, in scope: SavedReadScope, value: Data?) {
        self.name = name
        self.scope = scope
        self.value = value
    }
}

/// The account's saved copy: who you are, Home's lists, and each workspace and its sessions as last read. It lives in
/// the account's own store, so sign-out removes it with everything else the account saved.
public protocol SavedReadJournal: Sendable {
    func savedRead(_ name: String, in scope: SavedReadScope, of account: ChatCacheKey.Account) async throws -> SavedRead?
    /// The organization's workspaces' saved reads of this name, by workspace id in lowercase.
    func savedReads(_ name: String, inWorkspacesOf organizationID: String,
                    of account: ChatCacheKey.Account) async throws -> [String: SavedRead]
    /// Saves the changes together. A change for an organization or workspace whose access ended is left out.
    func save(_ changes: [SavedReadChange], of account: ChatCacheKey.Account, at date: Date) async throws
}
