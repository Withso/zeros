import CryptoKit
import Security
import XCTest
@testable import ZerosCore

final class DeviceKeychainTests: XCTestCase {
    func testPrivateDeviceItem() throws {
        let shared = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "ZerosAuthAccessGroup") as? String)
        let group = String(shared.dropLast(".shared".count))
        let account = UUID().uuidString
        let store = try DeviceKeyStore(sharedGroup: shared, account: account)
        defer { try? store.remove() }
        var bound = BoundRefresh(account: .init(environment: "alpha", accountID: UUID().uuidString),
                                 sub: UUID().uuidString, sid: UUID().uuidString, refresh: UUID().uuidString)
        bound.deviceBinding = try store.create(for: bound)
        let key = try Curve25519.Signing.PublicKey(rawRepresentation: store.publicKey(for: bound))
        let reopened = try DeviceKeyStore(sharedGroup: shared, account: account)
        let signature = try reopened.sign(Data(), for: bound)
        XCTAssertTrue(key.isValidSignature(signature, for: Data()))
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "build.zeros.ios.device",
            kSecAttrAccount as String: account, kSecAttrAccessGroup as String: group,
            kSecAttrSynchronizable as String: false, kSecReturnAttributes as String: true,
        ]
        var result: CFTypeRef?
        XCTAssertEqual(SecItemCopyMatching(query as CFDictionary, &result), errSecSuccess)
        guard let attributes = result as? [String: Any] else { return XCTFail() }
        XCTAssertTrue(attributes[kSecAttrAccessGroup as String] as? String == group)
        XCTAssertTrue(attributes[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        XCTAssertFalse(attributes[kSecAttrSynchronizable as String] as? Bool ?? false)
        try store.remove()
        XCTAssertEqual(SecItemCopyMatching(query as CFDictionary, nil), errSecItemNotFound)
    }
}

extension DeviceKeychainTests {
    func testPendingRemovalSurvivesReopeningTheDeviceSlot() throws {
        let shared = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "ZerosAuthAccessGroup") as? String)
        let slot = UUID().uuidString
        let store = try DeviceKeyStore(sharedGroup: shared, account: slot)
        let folder = URL.applicationSupportDirectory.appending(path: slot, directoryHint: .isDirectory)
        defer {
            try? store.remove()
            if FileManager.default.fileExists(atPath: folder.path) {
                do { try FileManager.default.removeItem(at: folder) }
                catch { XCTFail("cleanup") }
            }
        }
        var bound = BoundRefresh(account: .init(environment: "alpha", accountID: UUID().uuidString),
                                 sub: UUID().uuidString, sid: UUID().uuidString, refresh: UUID().uuidString)
        bound.deviceBinding = try store.create(for: bound)
        do { try store.markRemoval() }
        catch { return XCTFail("mark") }
        guard let attributes = try? folder.resourceValues(forKeys: [.isExcludedFromBackupKey]) else { return XCTFail("attributes") }
        XCTAssertTrue(attributes.isExcludedFromBackup == true)
        let reopened = try DeviceKeyStore(sharedGroup: shared, account: slot)
        XCTAssertTrue(try reopened.removalPending())
        let available = (try? reopened.sign(Data(), for: bound)) != nil
        XCTAssertFalse(available)
        try reopened.remove()
        try reopened.finishRemoval()
        XCTAssertFalse(try store.removalPending())
        XCTAssertFalse(try reopened.removalPending())
    }
}

extension DeviceKeychainTests {
    func testDeviceItemIsPrivateToTheApplication() throws {
        let shared = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "ZerosAuthAccessGroup") as? String)
        let bundle = try XCTUnwrap(Bundle.main.bundleIdentifier)
        let group = String(shared.dropLast(".shared".count))
        XCTAssertTrue(group == bundle || group.hasSuffix("." + bundle))
        XCTAssertFalse(group.hasSuffix(".shared"))
        let account = UUID().uuidString
        let store = try DeviceKeyStore(sharedGroup: shared, account: account)
        defer { try? store.remove() }
        let bound = BoundRefresh(account: .init(environment: "alpha", accountID: UUID().uuidString),
                                 sub: UUID().uuidString, sid: UUID().uuidString, refresh: UUID().uuidString)
        _ = try store.create(for: bound)
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "build.zeros.ios.device",
            kSecAttrAccount as String: account, kSecReturnAttributes as String: true,
            kSecUseDataProtectionKeychain as String: true, kSecAttrSynchronizable as String: false,
        ]
        var result: CFTypeRef?
        XCTAssertEqual(SecItemCopyMatching(query as CFDictionary, &result), errSecSuccess, "read")
        guard let attributes = result as? [String: Any] else { return XCTFail() }
        XCTAssertTrue(attributes[kSecAttrAccessGroup as String] as? String == group)
        XCTAssertTrue(attributes[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        XCTAssertFalse(attributes[kSecAttrSynchronizable as String] as? Bool ?? false)
        query[kSecAttrAccessGroup as String] = shared
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        XCTAssertTrue(status == errSecItemNotFound || status == -34018, "read \(status)")
    }
}
