import CryptoKit
import Foundation
import Testing
@testable import ZerosCore

private struct Example: Decodable, RelayPrivate {
    struct Message: Decodable, RelayPrivate {
        let payload: String
        let ciphertext: String
    }

    let init_prologue: String
    let init_ephemeral: String
    let init_remote_static: String
    let handshake_hash: String?
    let messages: [Message]
}

func relayExample<T: Decodable>(_ name: String) throws -> T {
    guard let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures/Relay"),
          let bytes = try? Data(contentsOf: url), let value = try? JSONDecoder().decode(T.self, from: bytes)
    else { throw RelayError.invalid }
    return value
}

func hexBytes(_ text: String) throws -> Data {
    var bytes = Data(), rest = text[...]
    while !rest.isEmpty {
        guard rest.count >= 2, let byte = UInt8(rest.prefix(2), radix: 16) else { throw RelayError.invalid }
        bytes.append(byte)
        rest = rest.dropFirst(2)
    }
    return bytes
}

struct NoiseNKTests {
    @Test(arguments: ["cacophony", "snow"])
    func published(_ name: String) throws {
        let v: Example = try relayExample(name)
        guard v.messages.count >= 4 else { throw RelayError.invalid }
        let initiator = try NoiseNK(prologue: hexBytes(v.init_prologue), responder: hexBytes(v.init_remote_static),
                                    ephemeral: .init(rawRepresentation: hexBytes(v.init_ephemeral)),
                                    payload: hexBytes(v.messages[0].payload))
        let first = try initiator.message == hexBytes(v.messages[0].ciphertext)
        #expect(first)
        let response = try hexBytes(v.messages[1].ciphertext)
        let (session, payload) = try initiator.read(response)
        let second = try payload == hexBytes(v.messages[1].payload)
        #expect(second)
        if let hash = v.handshake_hash {
            let matches = try session.binding == hexBytes(hash)
            #expect(matches)
        }
        for (index, message) in v.messages.dropFirst(2).enumerated() {
            let plain = try hexBytes(message.payload), sealed = try hexBytes(message.ciphertext)
            let matches = try index.isMultiple(of: 2) ? session.seal(plain) == sealed : session.open(sealed) == plain
            #expect(matches)
        }
        #expect(throws: RelayError.invalid) { _ = try initiator.read(response) }
        #expect(Mirror(reflecting: session).children.isEmpty)
        let another = try NoiseNK(prologue: hexBytes(v.init_prologue), responder: hexBytes(v.init_remote_static),
                                  ephemeral: .init(rawRepresentation: hexBytes(v.init_ephemeral)),
                                  payload: hexBytes(v.messages[0].payload))
        #expect(throws: RelayError.invalid) { _ = try another.finish(response) }
        #expect(throws: RelayError.invalid) { _ = try another.read(response) }
    }

    @Test func contextAndFailures() throws {
        let room = Data(0..<16)
        let context = try RelayContext(environment: .dev, room: room, generation: 0x01020304)
        let expected = Data("zeros.remote.relay.v4\0dev\0".utf8) + room + Data([1, 2, 3, 4])
        let same = context.prologue == expected
        #expect(same)
        #expect(throws: RelayError.invalid) { _ = try RelayContext(environment: .dev, room: Data(), generation: 1) }
        for size in [31, 32, 33] {
            #expect(throws: RelayError.invalid) {
                _ = try NoiseNK(context: context, responder: Data(repeating: 0, count: size))
            }
        }
        let host = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
        #expect(throws: RelayError.invalid) {
            _ = try NoiseNK(prologue: Data(), responder: host, ephemeral: .init(), payload: Data(repeating: 0, count: 65_488))
        }
        for size in [47, 48, 49, 65536] {
            let initiator = try NoiseNK(context: context, responder: host)
            #expect(throws: RelayError.invalid) { _ = try initiator.finish(Data(repeating: 0, count: size)) }
            #expect(throws: RelayError.invalid) { _ = try initiator.finish(Data()) }
        }
    }

    @Test func transportLimits() throws {
        let key = SymmetricKey(size: .bits256)
        var wall: Int64 = 0, elapsed: Int64 = 0
        let clock = RelayClock(wall: { wall }, elapsed: { elapsed })
        func fresh(_ sent: UInt64 = 0, _ received: UInt64 = 0) -> RelaySession {
            RelaySession(binding: Data(repeating: 0, count: 32), send: key, receive: key,
                         clock: clock, sent: sent, received: received)
        }
        let a = fresh(), b = fresh()
        let packet = try a.seal(Data(repeating: 0, count: 65519))
        #expect(packet.count == 65535)
        _ = try b.open(packet)
        #expect(throws: RelayError.invalid) { _ = try b.open(packet) }
        #expect(!b.active)
        #expect(throws: RelayError.invalid) { _ = try a.seal(Data(repeating: 0, count: 65520)) }
        #expect(!a.active)
        for size in [15, 65536] {
            let session = fresh()
            #expect(throws: RelayError.invalid) { _ = try session.open(Data(repeating: 0, count: size)) }
            #expect(!session.active)
        }
        let last: UInt64 = (1 << 31) - 1
        let sender = fresh(last), receiver = fresh(0, last)
        _ = try receiver.open(sender.seal(Data()))
        for session in [sender, receiver] {
            #expect(!session.active)
            #expect(throws: RelayError.invalid) { _ = try session.seal(Data()) }
        }
        let sleeping = fresh()
        wall = 86_400_000
        #expect(!sleeping.active)
        let running = fresh()
        elapsed = 86_400_000
        #expect(!running.active)
    }
}
