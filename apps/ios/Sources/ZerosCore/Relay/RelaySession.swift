import CryptoKit
import Foundation

enum RelayError: Error { case invalid }

func requireRelay(_ condition: Bool) throws {
    guard condition else { throw RelayError.invalid }
}

struct RelayClock {
    let wall: () -> Int64
    let elapsed: () -> Int64

    static var system: Self {
        let start = ContinuousClock.now
        return Self(wall: { Int64(Date().timeIntervalSince1970 * 1000) }, elapsed: {
            let time = start.duration(to: .now).components
            return time.seconds * 1000 + time.attoseconds / 1_000_000_000_000_000
        })
    }

    func deadline(after milliseconds: Int64) -> () -> Bool {
        let start = elapsed(), date = wall()
        return { elapsed() - start >= milliseconds || wall() - date >= milliseconds }
    }
}

enum NoiseCipher {
    static func seal(_ data: Data, key: SymmetricKey, counter: UInt64 = 0, ad: Data = Data()) throws -> Data {
        let box = try ChaChaPoly.seal(data, using: key, nonce: nonce(counter), authenticating: ad)
        return box.ciphertext + box.tag
    }

    static func open(_ data: Data, key: SymmetricKey, counter: UInt64 = 0, ad: Data = Data()) throws -> Data {
        let box = try ChaChaPoly.SealedBox(nonce: nonce(counter), ciphertext: data.dropLast(16), tag: data.suffix(16))
        return try ChaChaPoly.open(box, using: key, authenticating: ad)
    }

    private static func nonce(_ counter: UInt64) throws -> ChaChaPoly.Nonce {
        try ChaChaPoly.Nonce(data: Data(repeating: 0, count: 4) + withUnsafeBytes(of: counter.littleEndian) { Data($0) })
    }
}

final class RelaySession: RelayPrivate {
    let binding: Data
    private let expired: () -> Bool
    private var keys: (send: SymmetricKey, receive: SymmetricKey)?
    private var sent: UInt64
    private var received: UInt64

    init(binding: Data, send: SymmetricKey, receive: SymmetricKey, clock: RelayClock = .system,
         sent: UInt64 = 0, received: UInt64 = 0) {
        self.binding = binding
        keys = (send, receive)
        expired = clock.deadline(after: 86_400_000)
        self.sent = sent
        self.received = received
    }

    var active: Bool {
        if expired() || sent >= 1 << 31 || received >= 1 << 31 { close() }
        return keys != nil
    }

    func close() { keys = nil }

    func seal(_ data: Data) throws -> Data { try transform(data, sending: true) }
    func open(_ data: Data) throws -> Data { try transform(data, sending: false) }

    private func transform(_ data: Data, sending: Bool) throws -> Data {
        do {
            guard active, let keys else { throw RelayError.invalid }
            if sending {
                try requireRelay(data.count <= 65_519)
                let packet = try NoiseCipher.seal(data, key: keys.send, counter: sent)
                sent += 1
                return packet
            }
            try requireRelay((16...65_535).contains(data.count))
            let plain = try NoiseCipher.open(data, key: keys.receive, counter: received)
            received += 1
            return plain
        } catch {
            close()
            throw RelayError.invalid
        }
    }
}
