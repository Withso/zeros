import Foundation

public enum CloudHistoryRequest: Codable, Equatable, Sendable {
    case chatsList
    case window(chatId: String, limit: Int? = nil, before: Int? = nil)
    case older(chatId: String, beforeMsgId: String, limit: Int? = nil)
    case range(chatId: String, fromIndex: Int, toIndex: Int)
    case since(chatId: String, revision: Int)
    /// What people wrote in a chat, oldest first.
    case prompts(chatId: String)

    public static let rangeLimit = 500

    static func tailIndices(messageCount: Int) -> Range<Int> {
        let end = max(0, messageCount)
        return max(0, end - rangeLimit)..<end
    }

    private enum Keys: CodingKey { case op, params }
    private enum Params: CodingKey { case chatId, limit, before, beforeMsgId, fromIndex, toIndex, revision }
    private enum Op: String, Codable {
        case chatsList = "chats.list", window = "messages.window"
        case older = "messages.windowOlder", range = "messages.range", since = "messages.since"
        case prompts = "messages.prompts"
    }

    public init(from decoder: Decoder) throws {
        let body = try decoder.container(keyedBy: Keys.self)
        let op = try body.decode(Op.self, forKey: .op)
        if op == .chatsList { self = .chatsList; return }
        let params = try body.nestedContainer(keyedBy: Params.self, forKey: .params)
        let chat = try params.decode(String.self, forKey: .chatId)
        switch op {
        case .chatsList: self = .chatsList
        case .window:
            self = try .window(chatId: chat, limit: params.decodeIfPresent(Int.self, forKey: .limit),
                               before: params.decodeIfPresent(Int.self, forKey: .before))
        case .older:
            self = try .older(chatId: chat, beforeMsgId: params.decode(String.self, forKey: .beforeMsgId),
                              limit: params.decodeIfPresent(Int.self, forKey: .limit))
        case .since: self = try .since(chatId: chat, revision: params.decode(Int.self, forKey: .revision))
        case .prompts: self = .prompts(chatId: chat)
        case .range:
            self = try .range(chatId: chat, fromIndex: params.decode(Int.self, forKey: .fromIndex),
                              toIndex: params.decode(Int.self, forKey: .toIndex))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var body = encoder.container(keyedBy: Keys.self)
        var params = body.nestedContainer(keyedBy: Params.self, forKey: .params)
        switch self {
        case .chatsList: try body.encode(Op.chatsList, forKey: .op)
        case let .window(chat, limit, before):
            try body.encode(Op.window, forKey: .op)
            try params.encode(chat, forKey: .chatId)
            try params.encodeIfPresent(limit, forKey: .limit)
            try params.encodeIfPresent(before, forKey: .before)
        case let .older(chat, beforeMsgId, limit):
            try body.encode(Op.older, forKey: .op)
            try params.encode(chat, forKey: .chatId)
            try params.encode(beforeMsgId, forKey: .beforeMsgId)
            try params.encodeIfPresent(limit, forKey: .limit)
        case let .range(chat, from, to):
            guard (1...256).contains(chat.utf16.count), !chat.utf8.contains(0),
                  from >= 0, to >= from, to <= 9_007_199_254_740_991, to - from <= Self.rangeLimit else {
                throw EncodingError.invalidValue(self, .init(codingPath: encoder.codingPath,
                                                            debugDescription: "Invalid history range"))
            }
            try body.encode(Op.range, forKey: .op)
            try params.encode(chat, forKey: .chatId)
            try params.encode(from, forKey: .fromIndex)
            try params.encode(to, forKey: .toIndex)
        case let .since(chat, revision):
            try body.encode(Op.since, forKey: .op)
            try params.encode(chat, forKey: .chatId)
            try params.encode(revision, forKey: .revision)
        case let .prompts(chat):
            try body.encode(Op.prompts, forKey: .op)
            try params.encode(chat, forKey: .chatId)
        }
    }
}

public struct CloudChatHistoryCache: Codable, Sendable {
    public let revision: Int
    public let messageCount: Int
}

public struct CloudHistoryWorkspace: Codable, Sendable {
    public let id: String
    public let organizationId: String
}

public struct CloudHistoryReply<Result: Codable & Sendable>: Codable, Sendable {
    public let result: Result
    public let workspace: CloudHistoryWorkspace?
}

public struct CloudChatListResult: Codable, Sendable {
    public let chats: [CloudChatSummary]
    public let chatDeletions: [String]

    /// A limited list can omit a chat. Only an explicit deletion retires it, even if an older
    /// list still on its way names it again.
    public func following(_ previous: Self?) -> Self {
        let gone = Set(chatDeletions).union(previous?.chatDeletions ?? [])
        let listed = Set(chats.map(\.id))
        let earlier = previous?.chats.filter { !listed.contains($0.id) } ?? []
        return Self(chats: (chats + earlier).filter { !gone.contains($0.id) }, chatDeletions: gone.sorted())
    }

    public func deleting(_ id: String) -> Self {
        Self(chats: chats.filter { $0.id != id }, chatDeletions: chatDeletions + [id])
    }
}

public struct CloudChatSummary: Codable, Sendable {
    public let id: String
    public let historyCache: CloudChatHistoryCache?
    public let fields: [String: CloudJSONValue]

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CloudDynamicCodingKey.self)
        id = try container.decode(String.self, forKey: CloudDynamicCodingKey("id"))
        historyCache = try container.decodeIfPresent(CloudChatHistoryCache.self, forKey: CloudDynamicCodingKey("historyCache"))
        var fields: [String: CloudJSONValue] = [:]
        for key in container.allKeys where key.stringValue != "id" && key.stringValue != "historyCache" {
            fields[key.stringValue] = try container.decode(CloudJSONValue.self, forKey: key)
        }
        self.fields = fields
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CloudDynamicCodingKey.self)
        try container.encode(id, forKey: CloudDynamicCodingKey("id"))
        try container.encodeIfPresent(historyCache, forKey: CloudDynamicCodingKey("historyCache"))
        for key in fields.keys {
            try container.encode(fields[key], forKey: CloudDynamicCodingKey(key))
        }
    }
}

public enum CloudJSONValue: Codable, Sendable, Equatable {
    case string(String)
    case integer(Int64)
    case number(Double)
    case bool(Bool)
    case object([String: CloudJSONValue])
    case array([CloudJSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int64.self) {
            self = .integer(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([String: CloudJSONValue].self) {
            self = .object(value)
        } else if let value = try? container.decode([CloudJSONValue].self) {
            self = .array(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .integer(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }
}

private struct CloudDynamicCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int?

    init(_ string: String) {
        stringValue = string
        intValue = nil
    }

    init?(stringValue: String) {
        self.init(stringValue)
    }

    init?(intValue: Int) {
        stringValue = String(intValue)
        self.intValue = intValue
    }
}

public struct CloudMessageRow: Codable, Equatable, Sendable {
    public private(set) var contextFull: Bool?
    public let msgId: String
    public let kind: String
    public let payload: String
    public let createdAt: Int
}

public struct CloudHistoryState: Codable, Equatable, Sendable {
    public let revision: Int
    public let beforeEpoch: String?
}

public struct CloudMessageWindowResult: Codable, Sendable {
    public let messages: [CloudMessageRow]
    public let turnOpening: CloudMessageRow?
    public let historyState: CloudHistoryState?
}

public struct CloudIndexedMessage: Codable, Equatable, Sendable {
    public struct Permission: Codable, Equatable, Sendable {
        public let state: String
    }
    public private(set) var permission: Permission?
    public private(set) var contextFull: Bool?
    public private(set) var result: InteractionResult?
    public let index: Int
    public let msgId: String
    public let kind: String
    public let payload: String
    public let createdAt: Int
}

public struct TranscriptRange: Codable, Sendable {
    public let revision: Int
    public let messageCount: Int
    public let fromIndex: Int
    public let toIndex: Int
    public let rows: [CloudIndexedMessage]
    public let historyState: CloudHistoryState?
    public let turnOpening: CloudMessageRow?

    public init(revision: Int, messageCount: Int, indices: Range<Int>, rows: [CloudIndexedMessage],
                historyState: CloudHistoryState?, turnOpening: CloudMessageRow? = nil) {
        self.revision = revision
        self.messageCount = messageCount
        fromIndex = indices.lowerBound
        toIndex = indices.upperBound
        self.rows = rows
        self.historyState = historyState
        self.turnOpening = turnOpening
    }
}

public enum CloudMessageDeltaResult: Codable, Sendable {
    case resync(revision: Int, messageCount: Int)
    case changes(fromRevision: Int, revision: Int, messageCount: Int, rows: [CloudIndexedMessage], historyState: CloudHistoryState?)

    private enum Keys: CodingKey { case resync, revision, messageCount, fromRevision, rows, historyState }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let revision = try c.decode(Int.self, forKey: .revision)
        let count = try c.decode(Int.self, forKey: .messageCount)
        if try c.decode(Bool.self, forKey: .resync) {
            self = .resync(revision: revision, messageCount: count)
        } else {
            self = try .changes(fromRevision: c.decode(Int.self, forKey: .fromRevision), revision: revision,
                                messageCount: count, rows: c.decode([CloudIndexedMessage].self, forKey: .rows),
                                historyState: c.decodeIfPresent(CloudHistoryState.self, forKey: .historyState))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .resync(revision, count):
            try c.encode(true, forKey: .resync)
            try c.encode(revision, forKey: .revision)
            try c.encode(count, forKey: .messageCount)
        case let .changes(base, revision, count, rows, state):
            try c.encode(false, forKey: .resync)
            try c.encode(base, forKey: .fromRevision)
            try c.encode(revision, forKey: .revision)
            try c.encode(count, forKey: .messageCount)
            try c.encode(rows, forKey: .rows)
            try c.encodeIfPresent(state, forKey: .historyState)
        }
    }
}
