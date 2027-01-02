import CryptoKit
import Foundation

enum RelayEnvironment: String { case dev, staging, alpha, production }

struct RelayContext: RelayPrivate {
    let environment: RelayEnvironment
    let room: Data
    let generation: UInt32

    init(environment: RelayEnvironment, room: Data, generation: UInt32) throws {
        try requireRelay(room.count == 16)
        self.environment = environment
        self.room = room
        self.generation = generation
    }

    var prologue: Data {
        Data("zeros.remote.relay.v4\0\(environment.rawValue)\0".utf8) + room
            + withUnsafeBytes(of: generation.bigEndian) { Data($0) }
    }
}

final class NoiseNK: RelayPrivate {
    private struct State: RelayPrivate {
        let ephemeral: Curve25519.KeyAgreement.PrivateKey
        var hash = Data("Noise_NK_25519_ChaChaPoly_SHA256".utf8)
        var chain = Data("Noise_NK_25519_ChaChaPoly_SHA256".utf8)

        mutating func mix(_ data: Data) {
            hash = Data(SHA256.hash(data: hash + data))
        }

        mutating func agree(_ peer: Data) throws -> SymmetricKey {
            try requireRelay(peer.count == 32)
            let secret = try ephemeral.sharedSecretFromKeyAgreement(with: .init(rawRepresentation: peer))
            let valid = secret.withUnsafeBytes { $0.count == 32 && $0.reduce(UInt8(0), |) != 0 }
            try requireRelay(valid)
            let (next, key) = derive(secret.withUnsafeBytes { SymmetricKey(data: $0) })
            chain = next.withUnsafeBytes { Data($0) }
            return key
        }

        func derive(_ input: SymmetricKey) -> (SymmetricKey, SymmetricKey) {
            let output = HKDF<SHA256>.deriveKey(inputKeyMaterial: input, salt: chain, info: Data(), outputByteCount: 64)
            return output.withUnsafeBytes { (SymmetricKey(data: $0.prefix(32)), SymmetricKey(data: $0.suffix(32))) }
        }
    }

    let message: Data
    private var pending: State?

    convenience init(context: RelayContext, responder: Data) throws {
        try self.init(prologue: context.prologue, responder: responder, ephemeral: .init(), payload: Data())
    }

    init(prologue: Data, responder: Data, ephemeral: Curve25519.KeyAgreement.PrivateKey, payload: Data) throws {
        do {
            try requireRelay(payload.count <= 65_535 - 48)
            var state = State(ephemeral: ephemeral)
            let first = ephemeral.publicKey.rawRepresentation
            state.mix(prologue)
            state.mix(responder)
            state.mix(first)
            let key = try state.agree(responder)
            let ciphertext = try NoiseCipher.seal(payload, key: key, ad: state.hash)
            state.mix(ciphertext)
            message = first + ciphertext
            pending = state
        } catch { throw RelayError.invalid }
    }

    func finish(_ response: Data) throws -> RelaySession {
        guard response.count == 48 else {
            pending = nil
            throw RelayError.invalid
        }
        return try read(response).0
    }

    func read(_ response: Data) throws -> (RelaySession, Data) {
        guard var state = pending else { throw RelayError.invalid }
        pending = nil
        do {
            try requireRelay((48...65_535).contains(response.count))
            let peer = response.prefix(32), ciphertext = response.dropFirst(32)
            state.mix(peer)
            let key = try state.agree(peer)
            let payload = try NoiseCipher.open(ciphertext, key: key, ad: state.hash)
            state.mix(ciphertext)
            let (send, receive) = state.derive(SymmetricKey(data: Data()))
            return (RelaySession(binding: state.hash, send: send, receive: receive), payload)
        } catch { throw RelayError.invalid }
    }
}
