import Foundation

// `["path": "App/Row.swift", "lines": 40]` where a request to the workspace needs JSON.
extension CloudJSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral,
    ExpressibleByBooleanLiteral, ExpressibleByNilLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int64) { self = .integer(value) }
    public init(floatLiteral value: Double) { self = .number(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(nilLiteral: ()) { self = .null }
    public init(arrayLiteral elements: CloudJSONValue...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, CloudJSONValue)...) {
        self = .object(Dictionary(elements) { $1 })
    }
}
