import CryptoKit
import Foundation
import Security

protocol DeviceKeyStorage: Sendable {
    var removalDirectory: URL { get }
    func load() throws -> Data
    func save(_ data: Data?) throws
}

struct DeviceKeyStore: Sendable, RelayPrivate {
    private let storage: any DeviceKeyStorage

    init(sharedGroup: String, account: String = "device.v1") throws {
        guard sharedGroup.hasSuffix(".shared"), sharedGroup.count > ".shared".count else {
            throw DeviceKeyError.unavailable
        }
        storage = DeviceKeychain(group: String(sharedGroup.dropLast(".shared".count)), account: account)
    }

    init(storage: any DeviceKeyStorage) {
        self.storage = storage
    }

    // Independent of both Keychain items. A new enrollment cannot share a pending removal.
    private var marker: URL { storage.removalDirectory.appending(path: "pending") }

    func removalPending() throws -> Bool {
        do {
            _ = try Data(contentsOf: marker)
            return true
        } catch CocoaError.fileReadNoSuchFile { return false }
        catch { throw AuthFailure.storage }
    }

    func markRemoval() throws {
        var folder = storage.removalDirectory
        var attributes = [FileAttributeKey: Any]()
        #if os(iOS)
        attributes[.protectionKey] = FileProtectionType.completeUntilFirstUserAuthentication
        #endif
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: attributes)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
        try Data().write(to: marker, options: .atomic)
    }

    func finishRemoval() throws {
        do { try FileManager.default.removeItem(at: marker) }
        catch { throw AuthFailure.storage }
    }

    func create(for bound: BoundRefresh) throws -> Data {
        let key = Curve25519.Signing.PrivateKey()
        do {
            guard try !removalPending() else { throw DeviceKeyError.unavailable }
            try storage.save(key.rawRepresentation)
            let reference = try binding(key, bound)
            guard try binding(read(), bound) == reference else { throw DeviceKeyError.unavailable }
            return reference
        } catch { throw error as? DeviceKeyError ?? .unavailable }
    }

    func remove() throws {
        do { try storage.save(nil) }
        catch { throw error as? DeviceKeyError ?? .unavailable }
    }

    func publicKey(for bound: BoundRefresh) throws -> Data {
        try checked(bound).publicKey.rawRepresentation
    }

    func sign(_ message: Data, for bound: BoundRefresh) throws -> Data {
        do { return try checked(bound).signature(for: message) }
        catch { throw error as? DeviceKeyError ?? .unavailable }
    }

    private func checked(_ bound: BoundRefresh) throws -> Curve25519.Signing.PrivateKey {
        do {
            guard try !removalPending() else { throw DeviceKeyError.unavailable }
            let key = try read()
            guard try binding(key, bound) == bound.deviceBinding else { throw DeviceKeyError.unavailable }
            return key
        } catch { throw error as? DeviceKeyError ?? .unavailable }
    }

    private func read() throws -> Curve25519.Signing.PrivateKey {
        var bytes = try storage.load()
        defer { bytes.resetBytes(in: bytes.indices) }
        return try .init(rawRepresentation: bytes)
    }

    private func binding(_ key: Curve25519.Signing.PrivateKey, _ bound: BoundRefresh) throws -> Data {
        let identity = [bound.account.environment, bound.account.accountID, bound.sub, bound.sid]
        return Data(SHA256.hash(data: try JSONEncoder().encode(identity) + key.publicKey.rawRepresentation))
    }
}

private struct DeviceKeychain: DeviceKeyStorage, RelayPrivate {
    let group: String
    var account = "device.v1"

    var removalDirectory: URL {
        let name = UUID(uuidString: account)?.uuidString ?? "DeviceRemoval"
        return URL.applicationSupportDirectory.appending(path: name, directoryHint: .isDirectory)
    }

    var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "build.zeros.ios.device",
         kSecAttrAccount as String: account, kSecAttrAccessGroup as String: group,
         kSecAttrSynchronizable as String: false, kSecUseDataProtectionKeychain as String: true]
    }

    func load() throws -> Data {
        var request = query
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            #if targetEnvironment(simulator)
            throw DeviceKeyError.read(status)
            #else
            throw DeviceKeyError.unavailable
            #endif
        }
        return data
    }

    func save(_ data: Data?) throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            #if targetEnvironment(simulator)
            throw DeviceKeyError.delete(status)
            #else
            throw DeviceKeyError.unavailable
            #endif
        }
        guard let data else { return }
        var item = query
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecValueData as String] = data
        let added = SecItemAdd(item as CFDictionary, nil)
        guard added == errSecSuccess else {
            #if targetEnvironment(simulator)
            throw DeviceKeyError.add(added)
            #else
            throw DeviceKeyError.unavailable
            #endif
        }
    }
}
