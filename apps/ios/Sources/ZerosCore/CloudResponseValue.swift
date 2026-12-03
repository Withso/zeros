/// Servers and stored prompts can outlive a particular client release.
/// Only response models use these wrappers; outgoing prompts use closed enums.
public enum CloudResponseValue<Known>: Codable, Sendable, Equatable
where Known: RawRepresentable & Sendable & Equatable, Known.RawValue == String {
    case known(Known)
    case unknown(String)

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Known(rawValue: raw).map(Self.known) ?? .unknown(raw)
    }

    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .known(let kind): try value.encode(kind.rawValue)
        case .unknown(let raw): try value.encode(raw)
        }
    }
}

public protocol CloudPromptVariant: Codable, Sendable {
    static func recognizes(type: String) -> Bool
}

public enum CloudResponseVariant<Known: CloudPromptVariant>: Codable, Sendable {
    case known(Known)
    case unknown(type: String, fields: [String: CloudJSONValue])

    private enum Keys: CodingKey { case type }

    public init(from decoder: Decoder) throws {
        let type = try decoder.container(keyedBy: Keys.self).decode(String.self, forKey: .type)
        if Known.recognizes(type: type) {
            self = try .known(Known(from: decoder))
        } else {
            self = try .unknown(type: type, fields: [String: CloudJSONValue](from: decoder))
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .known(let value): try value.encode(to: encoder)
        case let .unknown(type, fields):
            var object = fields
            object["type"] = .string(type)
            try object.encode(to: encoder)
        }
    }
}
