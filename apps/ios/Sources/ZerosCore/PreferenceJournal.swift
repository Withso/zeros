import Foundation

/// Choices this iPhone keeps for an account, such as how Home's lists are grouped. They live in the account's own store,
/// so signing out removes them with everything else the account saved.
public protocol PreferenceJournal: Sendable {
    func preference(_ name: String, account: ChatCacheKey.Account) async throws -> Data?
    /// Nil erases the saved value.
    func save(preference value: Data?, named name: String, account: ChatCacheKey.Account) async throws
}
