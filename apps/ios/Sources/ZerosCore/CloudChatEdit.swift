import Foundation

/// A change to a chat's name, or its closing. The server makes it without waking the workspace.
public enum CloudChatEdit: Encodable, Equatable, Sendable {
    case rename(String)
    case closed(Bool)

    /// The longest name the server takes.
    public static let mostLetters = 120

    /// A name as it is saved, or nil where nothing is left of it.
    public static func name(_ typed: String) -> String? {
        let words = typed.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !words.isEmpty else { return nil }
        // The server counts as JavaScript does.
        var name = words
        while name.utf16.count > mostLetters { name.removeLast() }
        return name
    }

    private enum Keys: CodingKey { case title, archived }

    public func encode(to encoder: Encoder) throws {
        var body = encoder.container(keyedBy: Keys.self)
        switch self {
        case .rename(let title): try body.encode(title, forKey: .title)
        case .closed(let closed): try body.encode(closed, forKey: .archived)
        }
    }
}

public struct CloudChatEditReply: Decodable, Sendable {
    public struct Chat: Decodable, Sendable {
        public let id: String
        public let title: String?
        public let archived: Bool?
    }

    public let chat: Chat
}

/// One of the messages people sent in a chat, with its first 200 letters.
public struct CloudSentMessage: Codable, Equatable, Sendable, Identifiable {
    public let msgId: String
    public let text: String
    public let createdAt: Double
    public var id: String { msgId }
    public var date: Date { Date(timeIntervalSince1970: createdAt / 1000) }
}

public struct CloudSentMessages: Codable, Sendable { public let prompts: [CloudSentMessage] }

/// A person of the organization, for the names in a workspace's details.
public struct CloudMember: Decodable, Sendable, Identifiable {
    public let id: String
    public let email: String?
    public let displayName: String?
    private enum CodingKeys: String, CodingKey { case id, email, displayName = "display_name" }
    public var name: String? { [displayName, email].compactMap(\.self).first { !$0.isEmpty } }
}

public struct CloudMembers: Decodable, Sendable { public let members: [CloudMember] }
