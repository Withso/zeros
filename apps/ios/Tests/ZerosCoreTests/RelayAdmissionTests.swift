import CryptoKit
import Foundation
import Testing
@testable import ZerosCore

struct RelayAdmissionTests {
    private struct Digests: Decodable { let certificate, device: String }
    private let now: Int64 = 1_800_000_000_000
    private let room = Data(0..<16)
    private func hash(_ name: String) -> Data { Data(SHA256.hash(data: Data(name.utf8))) }
    private func key(_ name: String) throws -> Curve25519.Signing.PrivateKey {
        try .init(rawRepresentation: hash(name))
    }
    private func certificate(_ generation: Int, label: String = "relay-vector", start: Int64? = nil) throws -> Data {
        let start = start ?? now
        var body: [String: Any] = ["environment": "dev", "roomId": room.relayEncoded, "generation": generation,
                                   "relayKey": hash(label).relayEncoded, "notBefore": start, "notAfter": start + 120 * 86_400_000]
        body["signature"] = try key("host-vector").signature(for: relaySigned("relay-key-certificate", body)).relayEncoded
        return try relayJSON(body)
    }

    @Test func published() throws {
        let digests: Digests = try relayExample("admit")
        let cert = try certificate(7)
        let matches = try Data(SHA256.hash(data: cert)) == hexBytes(digests.certificate)
        #expect(matches)
        let proof = try key("controller-vector").signature(for: RelayAdmission.accessProof(Data(0..<32)))
        let verified = try Data(SHA256.hash(data: proof)) == hexBytes(digests.device)
        #expect(verified)
    }

    @Test func rejectsInvalidRotation() throws {
        let host = try key("host-vector").publicKey.rawRepresentation
        let rotation = try RelayKeyRotation(environment: .dev, room: room, hostKey: host)
        let original = try certificate(7)
        _ = try rotation.accept(original, now: now)
        _ = try rotation.accept(original, now: now + 1)
        #expect(throws: RelayError.invalid) { _ = try rotation.accept(original, now: now - 1) }
        #expect(throws: RelayError.invalid) { _ = try rotation.accept(original, now: now + 120 * 86_400_000) }
        #expect(throws: RelayError.invalid) { _ = try rotation.accept(certificate(6), now: now) }
        #expect(throws: RelayError.invalid) { _ = try rotation.accept(certificate(7, label: "other"), now: now) }
        let wrong = try RelayKeyRotation(environment: .alpha, room: room, hostKey: host)
        #expect(throws: RelayError.invalid) { _ = try wrong.accept(original, now: now) }
        let next = try rotation.accept(certificate(8), now: now)
        #expect(next.context.generation == 8)
        #expect(throws: RelayError.invalid) { _ = try rotation.accept(original, now: now) }
    }

    @Test func rejectsBadPass() throws {
        let pass: [String: Any] = ["roomId": room.relayEncoded, "passId": Data(16..<32).relayEncoded,
                                   "scope": "session", "exp": now + 1, "epoch": 1,
                                   "signature": Data(repeating: 0, count: 64).relayEncoded]
        let raw = try relayJSON(pass)
        _ = try RelayPass(raw, room: room, scope: .session, now: now)
        #expect(throws: RelayError.invalid) { _ = try RelayPass(raw, room: room, scope: .session, now: now + 1) }
        #expect(throws: RelayError.invalid) { _ = try RelayPass(raw, room: room, scope: .reentry, now: now) }
        for (field, value) in ["scope": "pairing", "epoch": true, "extra": 1, "passId": "bad"] as [String: Any] {
            var bad = pass
            bad[field] = value
            #expect(throws: RelayError.invalid) { _ = try RelayPass(relayJSON(bad), room: room, scope: .session, now: now) }
        }
    }
}

extension RelayAdmissionTests {
    @Test func retainedGenerationOutlivesExpiry() throws {
        let host = try key("host-vector").publicKey.rawRepresentation
        let original = try certificate(7)
        let later = now + 121 * 86_400_000
        let restored = try RelayKeyRotation(environment: .dev, room: room, hostKey: host, previous: original)
        #expect(throws: RelayError.invalid) { _ = try restored.accept(certificate(6, start: later), now: later) }
        _ = try restored.accept(certificate(8, start: later), now: later)
        let wrong = try key("other").publicKey.rawRepresentation
        #expect(throws: RelayError.invalid) {
            _ = try RelayKeyRotation(environment: .dev, room: room, hostKey: wrong, previous: original)
        }
        #expect(throws: RelayError.invalid) { _ = try restored.accept(Data(count: 2049), now: now) }
    }
}
