import Foundation

/// JSON as it was written: a message's own order of fields and its numbers stay, so a tool's input copies exactly as
/// the Mac copies it.
enum TranscriptJSON: Equatable, Sendable {
    struct Member: Equatable, Sendable {
        let key: String
        let value: TranscriptJSON
    }

    case null
    case bool(Bool)
    /// The number's own text.
    case number(String)
    case string(String)
    case array([TranscriptJSON])
    case object([Member])

    /// Nil when the text isn't JSON, or is nested deeper than anything the agents write.
    init?(_ text: String) {
        var reader = Reader(bytes: Array(text.utf8))
        guard let value = reader.document() else { return nil }
        self = value
    }

    /// The last field of that name, as in JavaScript.
    subscript(_ key: String) -> TranscriptJSON? {
        guard case .object(let members) = self else { return nil }
        guard let value = members.last(where: { $0.key == key })?.value, value != .null else { return nil }
        return value
    }

    var text: String? { if case .string(let text) = self { text } else { nil } }
    var items: [TranscriptJSON] { if case .array(let items) = self { items } else { [] } }
    var members: [Member]? { if case .object(let members) = self { members } else { nil } }
    var isTrue: Bool { self == .bool(true) }

    /// `JSON.stringify(value, null, 2)`.
    var pretty: String {
        var out = ""
        write(into: &out, indent: "")
        return out
    }

    private func write(into out: inout String, indent: String) {
        let inner = indent + "  "
        switch self {
        case .null: out += "null"
        case .bool(let value): out += value ? "true" : "false"
        case .number(let text): out += text
        case .string(let text): Self.quote(text, into: &out)
        case .array(let items):
            if items.isEmpty { out += "[]"; return }
            for (index, item) in items.enumerated() {
                out += index == 0 ? "[\n" + inner : ",\n" + inner
                item.write(into: &out, indent: inner)
            }
            out += "\n" + indent + "]"
        case .object(let members):
            if members.isEmpty { out += "{}"; return }
            for (index, member) in members.enumerated() {
                out += index == 0 ? "{\n" + inner : ",\n" + inner
                Self.quote(member.key, into: &out)
                out += ": "
                member.value.write(into: &out, indent: inner)
            }
            out += "\n" + indent + "}"
        }
    }

    private static func quote(_ text: String, into out: inout String) {
        out += "\""
        for scalar in text.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "\u{8}": out += "\\b"
            case "\u{C}": out += "\\f"
            case _ where scalar.value < 0x20:
                let hex = String(scalar.value, radix: 16)
                out += "\\u" + String(repeating: "0", count: 4 - hex.count) + hex
            default: out.unicodeScalars.append(scalar)
            }
        }
        out += "\""
    }
}

private struct Reader {
    let bytes: [UInt8]
    var at = 0
    static let deepest = 200

    init(bytes: [UInt8]) { self.bytes = bytes }

    mutating func document() -> TranscriptJSON? {
        guard let value = value(depth: 0) else { return nil }
        space()
        return at == bytes.count ? value : nil
    }

    private mutating func space() {
        while at < bytes.count, [0x20, 0x0A, 0x0D, 0x09].contains(bytes[at]) { at += 1 }
    }

    private mutating func take(_ byte: UInt8) -> Bool {
        space()
        guard at < bytes.count, bytes[at] == byte else { return false }
        at += 1
        return true
    }

    private mutating func word(_ text: StaticString, _ value: TranscriptJSON) -> TranscriptJSON? {
        let end = at + text.utf8CodeUnitCount
        guard end <= bytes.count, bytes[at..<end].elementsEqual(String(describing: text).utf8) else { return nil }
        at = end
        return value
    }

    private mutating func value(depth: Int) -> TranscriptJSON? {
        space()
        guard depth < Self.deepest, at < bytes.count else { return nil }
        switch bytes[at] {
        case UInt8(ascii: "{"): return object(depth: depth)
        case UInt8(ascii: "["): return array(depth: depth)
        case UInt8(ascii: "\""): return string().map(TranscriptJSON.string)
        case UInt8(ascii: "t"): return word("true", .bool(true))
        case UInt8(ascii: "f"): return word("false", .bool(false))
        case UInt8(ascii: "n"): return word("null", .null)
        default: return number()
        }
    }

    private mutating func object(depth: Int) -> TranscriptJSON? {
        at += 1
        var members: [TranscriptJSON.Member] = []
        if take(UInt8(ascii: "}")) { return .object(members) }
        repeat {
            space()
            guard at < bytes.count, bytes[at] == UInt8(ascii: "\""), let key = string(), take(UInt8(ascii: ":")),
                  let value = value(depth: depth + 1) else { return nil }
            members.append(.init(key: key, value: value))
        } while take(UInt8(ascii: ","))
        return take(UInt8(ascii: "}")) ? .object(members) : nil
    }

    private mutating func array(depth: Int) -> TranscriptJSON? {
        at += 1
        var items: [TranscriptJSON] = []
        if take(UInt8(ascii: "]")) { return .array(items) }
        repeat {
            guard let value = value(depth: depth + 1) else { return nil }
            items.append(value)
        } while take(UInt8(ascii: ","))
        return take(UInt8(ascii: "]")) ? .array(items) : nil
    }

    private mutating func number() -> TranscriptJSON? {
        let start = at
        while at < bytes.count, "0123456789+-.eE".utf8.contains(bytes[at]) { at += 1 }
        let text = String(decoding: bytes[start..<at], as: UTF8.self)
        return Double(text) == nil ? nil : .number(text)
    }

    private mutating func string() -> String? {
        at += 1
        var out: [UInt8] = []
        while at < bytes.count {
            let byte = bytes[at]
            at += 1
            if byte == UInt8(ascii: "\"") { return String(decoding: out, as: UTF8.self) }
            guard byte == UInt8(ascii: "\\") else { out.append(byte); continue }
            guard at < bytes.count else { return nil }
            let escape = bytes[at]
            at += 1
            switch escape {
            case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"): out.append(escape)
            case UInt8(ascii: "n"): out.append(0x0A)
            case UInt8(ascii: "r"): out.append(0x0D)
            case UInt8(ascii: "t"): out.append(0x09)
            case UInt8(ascii: "b"): out.append(0x08)
            case UInt8(ascii: "f"): out.append(0x0C)
            case UInt8(ascii: "u"):
                guard let scalar = scalar() else { return nil }
                out.append(contentsOf: String(Character(scalar)).utf8)
            default: return nil
            }
        }
        return nil
    }

    /// The character after `\u`, with the second half of a pair when there is one. A half alone becomes U+FFFD.
    private mutating func scalar() -> Unicode.Scalar? {
        guard let first = hex() else { return nil }
        if let scalar = Unicode.Scalar(first) { return scalar }
        guard (0xD800...0xDBFF).contains(first), at + 1 < bytes.count,
              bytes[at] == UInt8(ascii: "\\"), bytes[at + 1] == UInt8(ascii: "u") else { return "\u{FFFD}" }
        let back = at
        at += 2
        guard let second = hex() else { return nil }
        guard (0xDC00...0xDFFF).contains(second) else { at = back; return "\u{FFFD}" }
        return Unicode.Scalar(0x10000 + (first - 0xD800) << 10 + (second - 0xDC00)) ?? "\u{FFFD}"
    }

    private mutating func hex() -> UInt32? {
        guard at + 4 <= bytes.count,
              let value = UInt32(String(decoding: bytes[at..<at + 4], as: UTF8.self), radix: 16) else { return nil }
        at += 4
        return value
    }
}
