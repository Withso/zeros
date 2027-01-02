import Foundation
import Security

public enum AuthScope: String, Codable, Sendable { case current, all }

struct BoundRefresh: Codable, Sendable {
    let account: ChatCacheKey.Account
    let sub: String
    let sid: String
    var refresh: String
    /// How this device signed in and when, for the Account screen. A refresh keeps both; a sign-in saved before
    /// they were kept has neither.
    var method: String? = nil
    var since: Date? = nil
    /// The server turned this sign-in down at its last check, its refresh or who it belongs to, without ending it. It
    /// is kept for Try again, but opens nothing from the saved copy until a check lets it in.
    var refused: Bool? = nil
    var deviceBinding: Data? = nil
}

struct PendingRevoke: Codable, Sendable {
    let bound: BoundRefresh
    let scope: AuthScope

    /// A sign-out of every session: of this person's (`sub`), or with nil of anyone's.
    func everywhere(of person: String? = nil) -> Bool { scope == .all && (person == nil || bound.sub == person) }
}

struct UnboundRefresh: Codable, Sendable {
    let sub: String
    let sid: String
    let refresh: String
    var revoke: AuthScope?
    /// Carried to the bound record once an updated app can bind this sign-in.
    var method: String? = nil
    var since: Date? = nil
}

// Logical slots share one Keychain item: moving active → pending must be atomic across a crash.
struct AuthRecord: Codable, Sendable {
    var active: BoundRefresh?
    var unbound: UnboundRefresh?
    var pending: [PendingRevoke] = []
    var cleanup: Set<ChatCacheKey.Account> = []

    var empty: Bool { active == nil && unbound == nil && pending.isEmpty && cleanup.isEmpty }
}

protocol AuthVault: Sendable {
    func read() throws -> AuthRecord?
    func write(_ record: AuthRecord?) throws
}

struct KeychainAuthVault: AuthVault {
    let group: String
    var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "build.zeros.ios.auth",
         kSecAttrAccount as String: "session.v1", kSecAttrAccessGroup as String: group,
         kSecAttrSynchronizable as String: false, kSecUseDataProtectionKeychain as String: true]
    }
    var protection: [String: Any] {
        [kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
    }

    func read() throws -> AuthRecord? {
        var q = query
        q[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw AuthFailure.storage }
        return try JSONDecoder().decode(AuthRecord.self, from: data)
    }

    func write(_ record: AuthRecord?) throws {
        guard let record else {
            let status = SecItemDelete(query as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw AuthFailure.storage }
            return
        }
        var attrs = protection
        attrs[kSecValueData as String] = try JSONEncoder().encode(record)
        let status = SecItemAdd(query.merging(attrs) { _, new in new } as CFDictionary, nil)
        if status == errSecDuplicateItem {
            guard SecItemUpdate(query as CFDictionary, attrs as CFDictionary) == errSecSuccess else { throw AuthFailure.storage }
        } else if status != errSecSuccess { throw AuthFailure.storage }
    }
}
