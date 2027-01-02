import CryptoKit
import Foundation
import Testing
@testable import ZerosCore

struct RelayAdmissionTests {
    private struct Published: Decodable { let certificate, certificateSignature, device, deviceSignature: String }
    private let now: Int64 = 1_800_000_000_000
    private let room = Data(0..<16)
    private func hash(_ name: String) -> Data { Data(SHA256.hash(data: Data(name.utf8))) }
    private func key(_ name: String) throws -> Curve25519.Signing.PrivateKey {
        try .init(rawRepresentation: hash(name))
    }
    private func certificate(_ generation: Int, label: String = "relay-vector", start: Int64? = nil,
                             signature: Data? = nil) throws -> Data {
        let start = start ?? now
        var body: [String: Any] = ["environment": "dev", "roomId": room.relayEncoded, "generation": generation,
                                   "relayKey": hash(label).relayEncoded, "notBefore": start, "notAfter": start + 120 * 86_400_000]
        let signature = try signature ?? key("host-vector").signature(for: relaySigned("relay-key-certificate", body))
        body["signature"] = signature.relayEncoded
        return try relayJSON(body)
    }

    private func changed(_ data: Data, at index: Int) -> Data {
        var bytes = [UInt8](data)
        bytes[index] ^= 1
        return Data(bytes)
    }

    // CryptoKit's own signatures differ each time, so the published ones are fixed examples.
    @Test func publishedCertificate() throws {
        let example: Published = try relayExample("admit")
        let signature = try hexBytes(example.certificateSignature)
        let original = try certificate(7, signature: signature)
        let matches = try Data(SHA256.hash(data: original)) == hexBytes(example.certificate)
        #expect(matches)
        let host = try key("host-vector").publicKey.rawRepresentation
        func accept(_ data: Data) throws {
            _ = try RelayKeyRotation(environment: .dev, room: room, hostKey: host).accept(data, now: now)
        }
        try accept(original)
        #expect(throws: RelayError.invalid) { try accept(certificate(8, signature: signature)) }
        for index in signature.indices {
            #expect(throws: RelayError.invalid) { try accept(certificate(7, signature: changed(signature, at: index))) }
        }
    }

    @Test func publishedAccessProof() throws {
        let example: Published = try relayExample("admit")
        let proof = try hexBytes(example.deviceSignature), binding = Data(0..<32)
        let matches = try Data(SHA256.hash(data: proof)) == hexBytes(example.device)
        #expect(matches)
        let device = try key("controller-vector").publicKey
        let verified = device.isValidSignature(proof, for: RelayAdmission.accessProof(binding))
        #expect(verified)
        for index in binding.indices {
            let other = device.isValidSignature(proof, for: RelayAdmission.accessProof(changed(binding, at: index)))
            #expect(!other)
        }
        for index in proof.indices {
            let other = device.isValidSignature(changed(proof, at: index), for: RelayAdmission.accessProof(binding))
            #expect(!other)
        }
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
