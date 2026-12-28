import Foundation

/// A change to a chat's name, or its closing. The server makes it without waking the workspace.
public enum CloudChatEdit: Encodable, Equatable, Sendable {
    case rename(String)
    case suggestTitle(String)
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

    private enum Keys: CodingKey { case title, archived, onlyIfUntitled }

    public func encode(to encoder: Encoder) throws {
        var body = encoder.container(keyedBy: Keys.self)
        switch self {
        case .rename(let title): try body.encode(title, forKey: .title)
        case .suggestTitle(let title):
            try body.encode(title, forKey: .title)
            try body.encode(true, forKey: .onlyIfUntitled)
        case .closed(let closed): try body.encode(closed, forKey: .archived)
        }
    }
}

public struct CloudChatEditReply: Decodable, Sendable {
    public struct Chat: Decodable, Sendable {
        public let id: String
        public let title: String?
        public let archived: Bool?
        public let closedAt: Int?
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

/// A chat of a workspace, as its lists show it.
public struct WorkspaceChat: Equatable, Sendable, Identifiable {
    public let id: String
    /// Nil until the server or a person named it.
    public let title: String?
    public let isClosed: Bool
    /// Last activity, independent of when the chat closed.
    public let date: Date?
    public let closedAt: Date?

    public init(id: String, title: String?, isClosed: Bool = false, date: Date? = nil, closedAt: Date? = nil) {
        self.closedAt = closedAt
        (self.id, self.title, self.isClosed, self.date) = (id, title, isClosed, date)
    }
}

extension CloudChatSummary {
    init(id: String, historyCache: CloudChatHistoryCache?, fields: [String: CloudJSONValue]) {
        self.id = id
        self.historyCache = historyCache
        self.fields = fields
    }

    public var isClosed: Bool { fields["archived"] == .bool(true) }

    /// A chat people talk in, not a terminal or a side question.
    public var isChat: Bool {
        guard case .string(let kind)? = fields["kind"] else { return true }
        return kind == "chat"
    }

    public var chat: WorkspaceChat {
        func text(_ key: String) -> String? {
            guard case .string(let value)? = fields[key], !value.allSatisfy(\.isWhitespace) else { return nil }
            return value
        }
        func date(_ key: String) -> Date? {
            switch fields[key] {
            case .integer(let value): Date(timeIntervalSince1970: Double(value) / 1000)
            case .number(let value): Date(timeIntervalSince1970: value / 1000)
            default: nil
            }
        }
        return WorkspaceChat(id: id, title: text("title"), isClosed: isClosed, date: date("updatedAt") ?? date("createdAt"),
                             closedAt: isClosed ? date("closedAt") : nil)
    }

    func applying(_ edit: CloudChatEdit, at date: Date?) -> CloudChatSummary {
        var fields = fields
        switch edit {
        case .suggestTitle: return self
        case .rename(let title): fields["title"] = .string(title)
        case .closed(let closed):
            fields["archived"] = .bool(closed)
            if !closed {
                fields.removeValue(forKey: "closedAt")
            } else if let date, chat.closedAt == nil {
                fields["closedAt"] = .integer(Int64((date.timeIntervalSince1970 * 1000).rounded()))
            }
        }
        return CloudChatSummary(id: id, historyCache: historyCache, fields: fields)
    }
}

extension CloudChatListResult {
    /// The list with a change this phone made, until the server's next list.
    public func applying(_ edit: CloudChatEdit, to chat: String, at date: Date?) -> CloudChatListResult {
        CloudChatListResult(chats: chats.map { $0.id == chat ? $0.applying(edit, at: date) : $0 }, chatDeletions: chatDeletions)
    }

    /// The list with one chat as it stood before.
    public func restoring(_ chat: CloudChatSummary) -> CloudChatListResult {
        CloudChatListResult(chats: chats.map { $0.id == chat.id ? chat : $0 }, chatDeletions: chatDeletions)
    }

    /// The chats people talk in, the one something happened in last first.
    public func chats(closed: Bool) -> [WorkspaceChat] {
        chats.filter { $0.isChat && $0.isClosed == closed }.map(\.chat).sorted {
            if $0.closedAt != $1.closedAt { return ($0.closedAt ?? .distantPast) > ($1.closedAt ?? .distantPast) }
            if $0.closedAt == nil, $0.date != $1.date { return ($0.date ?? .distantPast) > ($1.date ?? .distantPast) }
            return $0.id < $1.id
        }
    }
}
