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
