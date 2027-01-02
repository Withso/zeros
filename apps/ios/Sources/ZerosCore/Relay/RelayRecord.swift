import Foundation

private func bigEndian<T: FixedWidthInteger>(_ value: T) -> Data {
    withUnsafeBytes(of: value.bigEndian) { Data($0) }
}

private extension Data {
    func number<T: FixedWidthInteger>(_ offset: Int, _ type: T.Type) -> T {
        withUnsafeBytes { T(bigEndian: $0.loadUnaligned(fromByteOffset: offset, as: type)) }
    }
}

func relayFrame(_ body: Data) throws -> Data {
    try requireRelay((1...16_777_216).contains(body.count))
    return bigEndian(UInt32(body.count)) + body
}

func checkRelayFrame(_ frame: Data) throws {
    try requireRelay(frame.count > 4 && frame.number(0, UInt32.self) == frame.count - 4)
}

enum RelayLane: UInt8 {
    case bulk, control

    /// The computer ends a connection that sends a request on the other lane.
    static func request(type: String?, operation: String?) -> Self {
        type == "answer" || (type == "operate" && operation == "AGENT_CANCEL") ? .control : .bulk
    }

    var body: Int { self == .bulk ? 65_481 : 32_730 }
    var window: Int { self == .bulk ? 262_144 : 65_536 }

    func cost(_ size: Int) throws -> Int {
        try requireRelay((0...body).contains(size))
        var padded = 256
        while padded < 38 + size { padded *= 2 }
        return 40 + min(padded, body + 38)
    }
}

struct RelayID {
    let stream: UInt64
    let generation: UInt32

    fileprivate func header(_ kind: UInt8, _ lane: RelayLane, _ grant: UInt32) -> Data {
        var bytes = Data([4, kind, lane.rawValue, 0])
        bytes += bigEndian(stream)
        bytes += bigEndian(generation)
        bytes += bigEndian(grant)
        bytes += Data(count: 4)
        return bytes
    }

    func handshake(_ message: Data) throws -> Data {
        try requireRelay(message.count == 48)
        return header(0, .control, 0) + message
    }

    func readHandshake(_ packet: Data) throws -> Data {
        try requireRelay(packet.count == 72 && packet.prefix(24) == header(0, .control, 0))
        return Data(packet.suffix(48))
    }
}

struct RelayRecord: RelayPrivate {
    enum Kind: UInt8 { case data = 1, credit, close }

    let kind: Kind
    let lane: RelayLane
    let grant: Int
    var sequence: UInt32 = 0
    var index = 0
    var count = 0
    var total = 0
    var bytes = Data()

    func seal(_ session: RelaySession, id: RelayID) throws -> Data {
        guard let grant = UInt32(exactly: grant), let index = UInt16(exactly: index),
              let count = UInt16(exactly: count), let total = UInt32(exactly: total) else { throw RelayError.invalid }
        let header = id.header(kind.rawValue, lane, grant)
        let padding = try lane.cost(bytes.count) - 78 - bytes.count
        var plain = header
        plain += bigEndian(sequence)
        plain += bigEndian(index)
        plain += bigEndian(count)
        plain += bigEndian(total)
        plain += bigEndian(UInt16(padding))
        plain += bytes
        plain += Data(count: padding)
        return try header + session.seal(plain)
    }

    static func open(_ packet: Data, session: RelaySession, id: RelayID) throws -> Self {
        try requireRelay((296...65_559).contains(packet.count))
        let plain = try session.open(packet.dropFirst(24))
        guard let kind = Kind(rawValue: plain[1]), let lane = RelayLane(rawValue: plain[2]) else {
            throw RelayError.invalid
        }
        let grant = plain.number(16, UInt32.self)
        let header = id.header(kind.rawValue, lane, grant)
        try requireRelay(header == plain.prefix(24) && header == packet.prefix(24))
        let end = plain.count - Int(plain.number(36, UInt16.self))
        try requireRelay(end >= 38 && plain[end...].allSatisfy { $0 == 0 })
        let bytes = Data(plain[38..<end])
        try requireRelay(packet.count == lane.cost(bytes.count))
        let sequence = plain.number(24, UInt32.self)
        let index = Int(plain.number(28, UInt16.self)), count = Int(plain.number(30, UInt16.self))
        let total = Int(plain.number(32, UInt32.self))
        if kind == .data {
            try requireRelay(total > 4 && count == (total + lane.body - 1) / lane.body && index < count)
            try requireRelay(bytes.count == min(total - index * lane.body, lane.body))
            if index == 0 { try requireRelay(bytes.number(0, UInt32.self) == total - 4) }
        } else {
            try requireRelay(sequence == 0 && index == 0 && count == 0 && total == 0 && bytes.isEmpty)
            try requireRelay(kind == .credit ? grant > 0 : lane == .control && grant == 0)
        }
        return Self(kind: kind, lane: lane, grant: Int(grant), sequence: sequence,
                    index: index, count: count, total: total, bytes: bytes)
    }
}
