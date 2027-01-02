import CryptoKit
import Foundation
import Security

protocol RelayPrivate: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {}

extension RelayPrivate {
    var description: String { "<private>" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: [:]) }
}

enum DeviceKeyError: Error { case unavailable }

struct DeviceSigner: Sendable, RelayPrivate {
    let publicKey: Data
    let sign: @Sendable (Data) async throws -> Data
}

protocol DeviceKeyStorage: Sendable {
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

    func create(for bound: BoundRefresh) throws -> Data {
        let key = Curve25519.Signing.PrivateKey()
        do {
            try storage.save(key.rawRepresentation)
            let reference = try binding(key, bound)
            guard try binding(read(), bound) == reference else { throw DeviceKeyError.unavailable }
            return reference
        } catch {
            throw DeviceKeyError.unavailable
        }
    }

    func remove() throws {
        do { try storage.save(nil) }
        catch { throw DeviceKeyError.unavailable }
    }

    func publicKey(for bound: BoundRefresh) throws -> Data {
        try checked(bound).publicKey.rawRepresentation
    }

    func sign(_ message: Data, for bound: BoundRefresh) throws -> Data {
        do { return try checked(bound).signature(for: message) }
        catch { throw DeviceKeyError.unavailable }
    }

    private func checked(_ bound: BoundRefresh) throws -> Curve25519.Signing.PrivateKey {
        do {
            let key = try read()
            guard try binding(key, bound) == bound.deviceBinding else { throw DeviceKeyError.unavailable }
            return key
        } catch { throw DeviceKeyError.unavailable }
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

    var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "build.zeros.ios.device",
         kSecAttrAccount as String: account, kSecAttrAccessGroup as String: group,
         kSecAttrSynchronizable as String: false, kSecUseDataProtectionKeychain as String: true]
    }

    func load() throws -> Data {
        var request = query
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { throw DeviceKeyError.unavailable }
        return data
    }

    func save(_ data: Data?) throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw DeviceKeyError.unavailable }
        guard let data else { return }
        var item = query
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecValueData as String] = data
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw DeviceKeyError.unavailable }
    }
}
