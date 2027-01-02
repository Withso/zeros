import Foundation

typealias RemoteFields = [String: CloudJSONValue]
let remoteMaxInt = 9_007_199_254_740_991

extension CloudJSONValue {
    func fields(_ allowed: String) throws -> RemoteFields {
        guard case .object(let fields) = self else { throw RemoteError.invalid }
        let names = allowed.split(separator: " ")
        guard fields.keys.allSatisfy({ names.contains(Substring($0)) }) else { throw RemoteError.invalid }
        return fields
    }

    func encodedSize() throws -> Int {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        guard let bytes = try? encoder.encode(self) else { throw RemoteError.invalid }
        return bytes.count
    }

    func fits(_ limit: Int) throws {
        guard try encodedSize() <= limit else { throw RemoteError.invalid }
    }
}

extension Dictionary where Key == String, Value == CloudJSONValue {
    func text(_ key: String, min: Int = 1, max: Int = 1024) throws -> String {
        guard let value = self[key]?.string, (min...max).contains(value.utf16.count) else { throw RemoteError.invalid }
        return value
    }

    func int(_ key: String, in range: ClosedRange<Int> = 0...remoteMaxInt) throws -> Int {
        guard case .integer(let value) = self[key], range.contains(Int(value)) else { throw RemoteError.invalid }
        return Int(value)
    }

    func one(_ key: String, _ options: String) throws {
        let value = try text(key)
        guard options.split(separator: " ").contains(Substring(value)) else { throw RemoteError.invalid }
    }

    func list(_ key: String, max: Int) throws -> [CloudJSONValue] {
        guard let values = self[key]?.array, values.count <= max else { throw RemoteError.invalid }
        return values
    }

    func cursor(_ key: String) throws -> String {
        let value = try text(key, min: 32, max: 32)
        guard value.wholeMatch(of: #/[a-zA-Z0-9_-]{32}/#) != nil else { throw RemoteError.invalid }
        return value
    }

    func id(_ key: String) throws -> String {
        let value = try text(key)
        guard RemoteScope.validID(value) else { throw RemoteError.invalid }
        return value
    }

    func validateSender() throws {
        guard let sender = self["sender"], sender != .null else { return }
        let fields = try sender.fields("accountId controllerId operationId name")
        _ = try fields.id("operationId")
        _ = try fields.id("controllerId")
        if fields["accountId"] != .null { _ = try fields.id("accountId") }
        if fields["name"] != .null { _ = try fields.text("name", max: 200) }
    }

    func row(id: String, at: Int) throws -> CloudMessageRow {
        var message = self
        message["id"] = .string(id)
        message["createdAt"] = .integer(Int64(at))
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let bytes = try? encoder.encode(message) else { throw RemoteError.invalid }
        return try CloudMessageRow(msgId: id, kind: text("kind"), payload: String(decoding: bytes, as: UTF8.self), createdAt: at)
    }
}

extension Dictionary where Key == String, Value == CloudJSONValue {
    var availability: TranscriptSnapshot.Availability {
        if self["remoteOmitted"] == true || self["remoteGap"] == true { return .unavailable }
        if self["kind"] == "tool", self["content"] == nil { return .missingContent }
        if self["content"]?.array?.contains(where: { $0["type"] == "diff" && $0["oldText"] == nil }) == true {
            return .missingOriginal
        }
        return .available
    }
}
