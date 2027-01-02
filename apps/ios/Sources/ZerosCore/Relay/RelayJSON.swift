import CryptoKit
import Foundation

extension Data {
    var relayEncoded: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

func relayDomain(_ name: String) -> Data { Data("zeros.remote.v4/\(name)\0".utf8) }

func relaySigned(_ name: String, _ body: Any, transcript: Data? = nil) throws -> Data {
    var data = relayDomain(name)
    if let transcript { data += Data(SHA256.hash(data: transcript)) }
    return try data + relayJSON(body)
}

private func integer(_ value: Any?) throws -> Int64 {
    guard let number = value as? NSNumber, String(cString: number.objCType) != "c",
          let result = number as? Int64, (0...9_007_199_254_740_991).contains(result) else {
        throw RelayError.invalid
    }
    return result
}

// JSON.stringify enumerates array indices first, even on a sorted object.
private func index(_ name: String) -> UInt32 {
    guard let value = UInt32(name), String(value) == name else { return .max }
    return value
}

func relayJSON(_ value: Any) throws -> Data {
    if let object = value as? [String: Any] {
        let names = object.keys.sorted {
            let a = index($0), b = index($1)
            return a == b ? $0.utf16.lexicographicallyPrecedes($1.utf16) : a < b
        }
        let pairs = try names.map { try relayJSON($0) + Data([58]) + relayJSON(object[$0]!) }
        return Data([123]) + Data(pairs.joined(separator: Data([44]))) + Data([125])
    }
    if let array = value as? [Any] {
        let items = try array.map(relayJSON)
        return Data([91]) + Data(items.joined(separator: Data([44]))) + Data([93])
    }
    if let text = value as? String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        guard let bytes = try? encoder.encode(text) else { throw RelayError.invalid }
        return bytes
    }
    if value is NSNull { return Data("null".utf8) }
    return Data(String(try integer(value)).utf8)
}

struct RelayObject: RelayPrivate {
    let fields: [String: Any]

    init(_ data: Data, limit: Int = 32_726) throws {
        guard data.count <= limit, String(data: data, encoding: .utf8) != nil,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw RelayError.invalid
        }
        fields = object
    }

    init(field object: Any?) throws {
        guard let fields = object as? [String: Any] else { throw RelayError.invalid }
        self.fields = fields
    }

    func check(_ names: Set<String>) throws { try requireRelay(Set(fields.keys) == names) }

    func text(_ name: String) throws -> String {
        guard let text = fields[name] as? String else { throw RelayError.invalid }
        return text
    }

    func bytes(_ name: String, _ count: Int) throws -> Data {
        let value = try text(name)
        let padded = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
            + String(repeating: "=", count: (3 - count % 3) % 3)
        guard let data = Data(base64Encoded: padded), data.count == count,
              data.relayEncoded == value else { throw RelayError.invalid }
        return data
    }

    func number(_ name: String) throws -> Int64 { try integer(fields[name]) }

    func verify(_ name: String, host: Data, body: [String: Any], transcript: Data? = nil) throws {
        let message = try relaySigned(name, body, transcript: transcript)
        guard let key = try? Curve25519.Signing.PublicKey(rawRepresentation: host),
              try key.isValidSignature(bytes("signature", 64), for: message) else { throw RelayError.invalid }
    }
}

func checkRelayID(_ id: String) throws {
    guard let uuid = UUID(uuidString: id), uuid.uuidString.lowercased() == id else { throw RelayError.invalid }
    let bytes = uuid.uuid
    try requireRelay(((1...8).contains(bytes.6 >> 4) && bytes.8 >> 6 == 2)
                     || id == "00000000-0000-0000-0000-000000000000"
                     || id == "ffffffff-ffff-ffff-ffff-ffffffffffff")
}
