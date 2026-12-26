import Foundation

/// The workspace or the server answered with something this app can't read as the list it asked for.
struct UnreadableList: Error {}

extension CloudJSONValue {
    subscript(key: String) -> CloudJSONValue? { if case .object(let fields) = self { fields[key] } else { nil } }

    var string: String? { if case .string(let text) = self { text } else { nil } }
    var array: [CloudJSONValue]? { if case .array(let items) = self { items } else { nil } }
    var bool: Bool? { if case .bool(let value) = self { value } else { nil } }

    /// A whole number, also when the sender wrote it as 12.0.
    var count: Int? {
        switch self {
        case .integer(let value): Int(exactly: value)
        case .number(let value): Int(exactly: value.rounded())
        default: nil
        }
    }
}
