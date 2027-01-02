import CryptoKit
import Foundation
import Testing
@testable import ZerosCore

struct RelayStreamTests {
    let id = RelayID(stream: .max, generation: 7)

    private func pair(_ admitted: Bool = true) throws -> (RelayStream, RelayStream) {
        let a = SymmetricKey(size: .bits256), b = SymmetricKey(size: .bits256)
        func make(_ send: SymmetricKey, _ receive: SymmetricKey) -> RelayStream {
            RelayStream(id: id, session: RelaySession(binding: Data(repeating: 0, count: 32), send: send, receive: receive))
        }
        let left = make(a, b), right = make(b, a)
        if admitted { try left.admit(); try right.admit() }
        return (left, right)
    }

    @Test func wireAndHandshake() throws {
        let message = Data(repeating: 1, count: 48)
        let packet = try id.handshake(message)
        let matches = try id.readHandshake(packet) == message
        #expect(matches)
        for i in 0..<24 {
            var changed = packet
            changed[i] ^= 1
            #expect(throws: RelayError.invalid) { _ = try id.readHandshake(changed) }
        }
        #expect(try RelayLane.bulk.cost(0) == 296)
        #expect(try RelayLane.bulk.cost(219) == 552)
        #expect(try RelayLane.bulk.cost(65481) == 65559)
        #expect(try RelayLane.control.cost(32730) == 32808)
    }

    @Test func controlPreemptsStalledBulk() throws {
        let (a, b) = try pair()
        let big = try relayFrame(Data(repeating: 12, count: 16 * 1024 * 1024))
        let small = try relayFrame(Data([1]))
        try a.queue(.bulk, big)
        for _ in 0..<3 { _ = try b.receive(a.required()) }
        let stalled = try a.next() == nil && b.next() == nil
        #expect(stalled)
        try a.queue(.control, small)
        let delivered = try b.receive(a.required()) == small
        #expect(delivered)
        var frame: Data?
        for _ in 0..<300 {
            frame = try b.takeBulk()
            if frame != nil { break }
            while let credit = try b.next() { _ = try a.receive(credit) }
            while let packet = try a.next() { _ = try b.receive(packet) }
        }
        let matches = frame == big
        #expect(matches)
        _ = try b.receive(a.required(closing: true))
        #expect(b.endOfInput() == .closed)
        #expect(a.endOfInput() == .interrupted)
    }

    @Test func setupAndLimits() throws {
        for (lane, size, admitted) in [(RelayLane.control, 1025, false), (.bulk, 1, false),
                                        (.control, 32727, true), (.bulk, 16 * 1024 * 1024 + 1, true)] {
            let (a, _) = try pair(admitted)
            let prefix = withUnsafeBytes(of: UInt32(size).bigEndian) { Data($0) }
            let frame = prefix + Data(repeating: 1, count: size)
            #expect(throws: RelayError.invalid) { try a.queue(lane, frame) }
            #expect(!a.active)
        }
    }

    @Test func replayHeaderAndTruncation() throws {
        for i in 0...25 {
            let (a, b) = try pair()
            try a.queue(.bulk, relayFrame(Data(repeating: 1, count: 80_000)))
            var packet = try a.required()
            if i < 24 { packet[i] ^= 1 }
            if i == 24 { _ = try b.receive(packet) }
            if i == 25 {
                _ = try b.receive(packet)
                _ = try b.takeBulk()
                _ = try b.receive(a.required(closing: true))
                #expect(b.endOfInput() == .interrupted)
            } else {
                #expect(throws: RelayError.invalid) { _ = try b.receive(packet) }
            }
            #expect(!b.active)
        }
    }
}

extension RelayStream {
    func required(closing: Bool = false) throws -> Data {
        guard let packet = try next(closing: closing) else { throw RelayError.invalid }
        return packet
    }
}

extension RelayStreamTests {
    @Test func rejectsAuthenticatedInvalidRecords() throws {
        for mode in 0..<5 {
            let a = SymmetricKey(size: .bits256), b = SymmetricKey(size: .bits256)
            let sender = RelaySession(binding: Data(count: 32), send: a, receive: b)
            let receiver = RelaySession(binding: Data(count: 32), send: b, receive: a)
            let stream = RelayStream(id: id, session: receiver)
            try stream.admit()
            let frame = try relayFrame(Data([9]))
            var record = RelayRecord(kind: .data, lane: .bulk, grant: 0, count: 1, total: frame.count, bytes: frame)
            switch mode {
            case 0: record = RelayRecord(kind: .credit, lane: .bulk, grant: 1)
            case 1: record.sequence = 1
            case 2: record.count = 2
            case 3: record.bytes[3] = 2
            default: record = RelayRecord(kind: .close, lane: .bulk, grant: 0)
            }
            let packet = try record.seal(sender, id: id)
            #expect(throws: RelayError.invalid) {
                _ = try stream.receive(packet)
                _ = try stream.takeBulk()
            }
            #expect(!stream.active)
        }
    }

    @Test func rejectsAuthenticatedNonzeroPadding() throws {
        let a = SymmetricKey(size: .bits256), b = SymmetricKey(size: .bits256)
        let session = RelaySession(binding: Data(count: 32), send: b, receive: a)
        let stream = RelayStream(id: id, session: session)
        var plain = Data(count: 256)
        plain[0] = 4
        plain[1] = 3
        plain[2] = 1
        plain.replaceSubrange(4..<12, with: Data(repeating: 255, count: 8))
        plain[15] = 7
        plain[37] = 218
        plain[255] = 1
        let packet = try plain.prefix(24) + NoiseCipher.seal(plain, key: a)
        #expect(throws: RelayError.invalid) { _ = try stream.receive(packet) }
        #expect(!stream.active)
    }
}

extension RelayStreamTests {
    @Test func budgetIsSharedAndReleasedOnAbort() throws {
        let budget = RelayBudget()
        var streams: [RelayStream] = []
        for _ in 0..<4 {
            let a = SymmetricKey(size: .bits256), b = SymmetricKey(size: .bits256)
            let sender = RelaySession(binding: Data(count: 32), send: a, receive: b)
            let receiver = RelaySession(binding: Data(count: 32), send: b, receive: a)
            let stream = RelayStream(id: id, session: receiver, budget: budget)
            try stream.admit()
            var bytes = Data(count: RelayLane.bulk.body)
            bytes[0] = 1
            let record = RelayRecord(kind: .data, lane: .bulk, grant: 0, count: 257, total: 16_777_220, bytes: bytes)
            _ = try stream.receive(record.seal(sender, id: id))
            _ = try stream.takeBulk()
            streams.append(stream)
        }
        let waiting = try streams[3].next() == nil
        #expect(waiting)
        streams[0].abort()
        _ = try streams[3].takeBulk()
        let credited = try streams[3].next() != nil
        #expect(credited)
    }
}

extension RelayStreamTests {
    private func connected() throws -> (RelayConnection, RelayStream) {
        let (device, computer) = try pair()
        let signer = DeviceSigner(publicKey: Data(count: 32), current: { true }) { $0 }
        let grant = try RelayGrant(RelayObject(field: ["grantEpoch": 1, "repositories": ["one": ["read"]]]))
        return (RelayConnection(stream: device, signer: signer, host: Data(count: 32), transcript: Data(),
                                grant: grant, clock: .system), computer)
    }

    @Test(arguments: [
        #"{"type":"answer","id":"a","request":{"answer":{"kind":"question"},"response":{"answers":[{"choices":[0]}]}}}"#,
        #"{"type":"\u0061nswer","id":"a"}"#,
        #"{"type":"operate","id":"a","request":{"operation":"AGENT_CANCEL"},"params":{"chatId":"b","turnId":"c"}}"#,
    ])
    func answerAndStopLeaveOnControl(json: String) async throws {
        let (device, computer) = try connected()
        let frame = try relayFrame(Data(json.utf8))
        try await device.queue(frame)
        let packet = try await device.next().required()
        #expect(try computer.receive(packet) == frame)
        #expect(try computer.takeBulk() == nil)
        #expect(try await device.next() == nil)
    }

    @Test(arguments: [
        #"{"type":"operate","id":"a","request":{"operation":"AGENT_PROMPT"},"params":{"chatId":"b","prompt":"AGENT_CANCEL"}}"#,
        #"{"type":"read","id":"a","request":{"operation":"AGENT_CANCEL"}}"#,
        #"{"type":"operate","id":"a","operation":"AGENT_CANCEL","request":{"operation":"AGENT_PROMPT"}}"#,
        #"{"type":"operate","id":"a","operation":"AGENT_CANCEL"}"#,
        #"{"type":"operate","id":"a","request":{"operation":"AGENT_PROMPT"},"params":{"operation":"AGENT_CANCEL"}}"#,
        #"{"type":"operate","id":"a","request":{"request":{"operation":"AGENT_CANCEL"}}}"#,
        #"{"type":"operate","id":"a","request":{"operation":["AGENT_CANCEL"]}}"#,
        #"{"type":"operate","id":"a","request":{"operation":"agent_cancel"}}"#,
        #"{"type":"operate","id":"a","request":{"operation":"AGENT_CANCEL "}}"#,
        #"{"type":"Operate","id":"a","request":{"operation":"AGENT_CANCEL"}}"#,
        #"{"type":"Answer","id":"a"}"#,
        #"{"type":"read","id":"a","request":{"type":"answer","operation":"answer"}}"#,
        #"{"id":"a"}"#,
    ])
    func everythingElseLeavesOnBulk(json: String) async throws {
        let (device, computer) = try connected()
        let frame = try relayFrame(Data(json.utf8))
        try await device.queue(frame)
        let packet = try await device.next().required()
        #expect(try computer.receive(packet) == nil)
        #expect(try computer.takeBulk() == frame)
        #expect(try await device.next() == nil)
    }

    @Test(arguments: [#"{"type":"answer","id":"a"}"#, #"{"type":"read","id":"a"}"#])
    func brokenFramingIsNotSent(json: String) async throws {
        let frame = try relayFrame(Data(json.utf8))
        var short = frame, long = frame, empty = frame
        short[3] -= 1
        long[3] += 1
        empty.replaceSubrange(0..<4, with: Data(count: 4))
        for broken in [short, long, empty, frame.dropLast(), frame + Data([32]), Data(json.utf8), frame.prefix(4), Data()] {
            try await refused(Data(broken))
        }
    }

    @Test(arguments: [
        #"{"type":"answer","id":"a""#, #"{"type":"answer"} {"type":"read"}"#, #"{type:"read"}"#,
        #"[{"type":"answer"}]"#, #""answer""#, "null", " ",
    ])
    func brokenJSONIsNotSent(json: String) async throws {
        try await refused(relayFrame(Data(json.utf8)))
    }

    @Test func brokenTextIsNotSent() async throws {
        try await refused(relayFrame(Data(#"{"type":"read","id":""#.utf8) + Data([0xff]) + Data(#""}"#.utf8)))
    }

    private func refused(_ frame: Data) async throws {
        let (device, _) = try connected()
        await #expect(throws: RelayError.invalid) { try await device.queue(frame) }
        #expect(!device.active)
        await #expect(throws: RelayError.invalid) { _ = try await device.next() }
    }
}

private extension Data? {
    func required() throws -> Data {
        guard let self else { throw RelayError.invalid }
        return self
    }
}
