import Foundation

/// Asks a running workspace for something over its live connection, as the Mac does: files, diffs, skills, turns.
/// Works without an open chat, and never wakes a workspace that sleeps.
public protocol WorkspaceRequests: Sendable {
    /// Sends one operation and waits for its result. Throws `WorkspaceRequestFailure`, or `CancellationError`.
    func request(_ op: String, _ params: [String: CloudJSONValue], timeout: Duration) async throws -> CloudJSONValue
}

/// Why a workspace gave no result.
public enum WorkspaceRequestFailure: Error, Equatable, Sendable {
    /// The workspace isn't running. Nothing here starts it.
    case asleep
    /// The workspace refused it, with its own code and message.
    case refused(code: String, message: String)
    /// No answer came: the connection or the time ran out. `mayHaveRun` says that the workspace may have done it all the
    /// same, so something that changes the workspace must not be sent again without looking.
    case noAnswer(mayHaveRun: Bool)
    /// This iPhone can't connect to the workspace: it has no access, or it signed out.
    case unavailable
}

/// What a running workspace says by itself, to anyone who listens.
public enum WorkspaceNews: Sendable, Equatable {
    /// A connection is open. Whatever changed before it is not told: read it now.
    case connected
    /// The connection is gone; the next one is on its way, unless the workspace sleeps.
    case disconnected(asleep: Bool)
    /// An agent's session changed: a piece of an answer, a step, or its background tasks. `chatID` is the chat it is for.
    case session(chatID: String?, update: [String: CloudJSONValue], agentID: String? = nil, executionID: String? = nil)
    /// Rows changed. `chatIDs` names the chats whose messages changed; nil means that it could be any of them.
    case changed(kinds: Set<String>, chatIDs: Set<String>?)
}

/// One frame to the workspace. Each needs an id of its own: the answer names it.
public struct WorkspaceCall: Sendable, Equatable {
    public let type: String
    public let fields: [String: CloudJSONValue]
    /// Only looks, so it can be asked again on a new connection when the first one broke before its answer.
    public let reads: Bool

    public init(_ type: String, _ fields: [String: CloudJSONValue] = [:], reads: Bool) {
        self.type = type
        self.fields = fields
        self.reads = reads
    }

    /// `WORKSPACE_REQUEST` for one operation.
    public static func operation(_ op: String, _ params: [String: CloudJSONValue]) -> Self {
        Self("WORKSPACE_REQUEST", ["op": .string(op), "params": .object(params)], reads: readingOperations.contains(op))
    }

    /// The first frame on a new connection.
    public static let connected = Self("CONNECTED", ["protocolVersion": .integer(Int64(CloudBridge.protocolVersion)),
                                                     "capabilities": .array([])], reads: true)

    /// Operations that change nothing. One that isn't named here counts as a change.
    static let readingOperations: Set<String> = [
        "artifact.get", "artifact.list", "chats.changes", "chats.list", "chats.summariesForFolder", "file.ignored",
        "file.read", "file.readRange", "file.tree", "fs.listDir", "git.blame", "git.branches", "git.changeCounts",
        "git.changeLineCounts", "git.changeTarget", "git.diff", "git.hasChanges", "git.listAllBranches", "git.log",
        "git.remoteBranches", "git.repoBranchCatalog", "git.show", "git.stashList", "git.status", "git.tagList",
        "messages.changes", "messages.rowPart", "messages.search", "messages.window", "messages.windowOlder",
        "messages.windowPart", "model.list", "repository.list", "settings.read", "settings.resolve", "skills.list",
        "turns.commits", "turns.diff", "turns.get", "turns.list", "workspace.get", "workspace.list",
        "workspace.resources", "workspace.setupInfo",
    ]

    public func encoded(id: String, at date: Date) throws -> String {
        var frame = fields
        frame["id"] = .string(id)
        frame["type"] = .string(type)
        frame["source"] = .string("browser")
        frame["timestamp"] = .integer(Int64((date.timeIntervalSince1970 * 1000).rounded(.down)))
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return String(decoding: try encoder.encode(CloudJSONValue.object(frame)), as: UTF8.self)
    }
}

/// What the workspace sends that a request or a listener is waiting for. Every other frame is ignored.
public enum WorkspaceFrame: Sendable, Equatable {
    case ready
    case rejected
    /// The answer to one frame: an operation's result, or the whole frame for everything else.
    case answer(id: String, CloudJSONValue)
    case refusal(id: String, code: String, message: String)
    case news(WorkspaceNews)
    case ignored

    private struct Envelope: Decodable { let type: String; let requestId: String? }
    private struct Response: Decodable { let result: CloudJSONValue? }
    private struct Refusal: Decodable { let code: String; let message: String? }
    private struct SessionUpdate: Decodable {
        struct Notification: Decodable { let update: [String: CloudJSONValue] }
        let chatId: String?
        let agentId: String?
        let executionId: String?
        let notification: Notification
    }
    private struct Changed: Decodable { let kinds: [String]; let chatIds: [String]? }

    /// Throws for a known frame that doesn't match its shape.
    public static func parse(_ data: Data) throws -> Self {
        let decoder = JSONDecoder(), envelope = try decoder.decode(Envelope.self, from: data)
        switch envelope.type {
        case "ENGINE_READY": return .ready
        case "CONNECTION_REJECTED": return .rejected
        case "WORKSPACE_RESPONSE":
            guard let id = envelope.requestId else { return .ignored }
            return .answer(id: id, try decoder.decode(Response.self, from: data).result ?? .null)
        case "WORKSPACE_ERROR", "AGENT_ERROR":
            guard let id = envelope.requestId else { return .ignored }
            let refusal = try decoder.decode(Refusal.self, from: data)
            return .refusal(id: id, code: refusal.code, message: refusal.message ?? "")
        case "AGENT_SESSION_LOADED":
            guard let id = envelope.requestId else { return .ignored }
            return .answer(id: id, try decoder.decode(CloudJSONValue.self, from: data))
        case "AGENT_SESSION_UPDATE":
            let update = try decoder.decode(SessionUpdate.self, from: data)
            return .news(.session(chatID: update.chatId, update: update.notification.update,
                                  agentID: update.agentId, executionID: update.executionId))
        case "DB_CHANGED":
            let changed = try decoder.decode(Changed.self, from: data)
            return .news(.changed(kinds: Set(changed.kinds), chatIDs: changed.chatIds.map(Set.init)))
        default: return .ignored
        }
    }
}
