import Foundation

enum RemoteError: Error { case invalid, stale, unavailable, refused, over, unsent, tooLong, directoryExpired }

struct RemoteScope: Equatable, Sendable {
    let hostID: String
    let workspaceID: String
    let chatID: String
    let generation: Int

    init(hostID: String, workspaceID: String, chatID: String, generation: Int) throws {
        guard [hostID, workspaceID, chatID].allSatisfy(Self.validID), (1...remoteMaxInt).contains(generation) else {
            throw RemoteError.invalid
        }
        self.hostID = hostID
        self.workspaceID = workspaceID
        self.chatID = chatID
        self.generation = generation
    }

    static func validID(_ id: String) -> Bool {
        id.wholeMatch(of: #/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/#) != nil
    }
}

struct RemoteCapabilities: Sendable {
    let authority: Bool
    let questions: Bool
    let questionNotes: Bool
    let permissionOptions: Bool
    fileprivate let withoutReceipts: Set<String>
    var usesStoredHistory: Bool { offers("chats.history") && offers("chats.historyChanges") }
    private let revisions: [String: Int]

    init(catalog: CloudJSONValue, accepted: Set<String> = []) throws {
        authority = accepted.contains("authority")
        questions = accepted.contains("questions")
        questionNotes = questions && accepted.contains("question-notes")
        permissionOptions = accepted.contains("permission-options")
        let rows = try catalog.fields("operations").list("operations", max: 256)
        var seen = Set<String>(), none = Set<String>(), available = [String: Int]()
        for row in rows {
            let offered = row["state"] == "available"
            let item = try row.fields(offered ? "operation revision state receipt" : "operation revision state reason detail")
            let name = try item.text("operation", max: 64)
            let revision = try item.int("revision", in: 1...1000)
            guard seen.insert(name).inserted else { throw RemoteError.invalid }
            if offered {
                guard item["receipt"] == nil || item["receipt"] == "none" else { throw RemoteError.invalid }
                guard accepted.contains("operation-catalog"), let operation = RemoteOperation(rawValue: name),
                      !operation.requiresAuthority || authority else { continue }
                available[name] = revision
                if item["receipt"] == "none" { none.insert(name) }
            } else {
                guard item["state"] == "unavailable" else { throw RemoteError.invalid }
                try item.one("reason", "not-in-this-version not-set-up not-on-this-placement")
            }
        }
        revisions = available
        withoutReceipts = none
    }

    func offers(_ name: String, revision: Int = 1) -> Bool { revision > 0 && (revisions[name] ?? 0) >= revision }
}

enum RemoteLane: String, Sendable { case control, bulk }

struct RemoteCall: Sendable {
    enum Kind: String, Sendable { case read, operate, answer }

    let id: String
    let scope: RemoteScope
    let type: Kind
    let operation: String
    let params: RemoteFields

    var lane: RemoteLane { type == .answer || (type == .operate && operation == "AGENT_CANCEL") ? .control : .bulk }

    fileprivate init(id: String, scope: RemoteScope, request: RemoteRequest) throws {
        self.id = id
        let chat = request.params["chatId"] ?? request.params["chat"]?["chatId"]
        guard chat == nil || chat == .string(scope.chatID) else { throw RemoteError.stale }
        self.scope = scope
        type = request.operation.type
        operation = request.operation.rawValue
        params = request.params
    }

    fileprivate init(id: String, prompt: RemotePrompt, response: CloudJSONValue) {
        self.id = id
        scope = prompt.scope
        type = .answer
        operation = "answer"
        params = ["answer": prompt.target, "response": response]
    }
}

struct RemoteReply: Sendable {
    let scope: RemoteScope
    let lane: RemoteLane
    let frame: CloudJSONValue

    init(scope: RemoteScope, lane: RemoteLane, frame: CloudJSONValue) {
        self.scope = scope
        self.lane = lane
        self.frame = frame
    }

    init(_ call: RemoteCall, result: CloudJSONValue) {
        self.init(scope: call.scope, lane: call.lane, frame: [
            "type": "result", "id": .string(call.id), "result": ["ok": true, "result": result]
        ])
    }
}

actor RemoteRequestPolicy {
    /// An urgent message travels whole, in one encrypted record: 32730 bytes with the length in front of it.
    private static let urgentBytes = 32_726
    let scope: RemoteScope
    nonisolated let capabilities: RemoteCapabilities
    private let current: @Sendable () -> Bool
    /// Throws `unsent` only when nothing of the message left this iPhone. After any other failure the computer may have it.
    private let send: @Sendable (RemoteCall) async throws -> RemoteReply
    private let identity: RemoteIdentity?
    private let nextID: @Sendable () -> String
    private var urgent = Set<String>()
    private var prompts = [String: RemotePrompt]()
    private var epochs = [String: Int]()
    private var answered = [String: Int]()
    private var sequence = -1

    init(scope: RemoteScope, capabilities: RemoteCapabilities, current: @escaping @Sendable () -> Bool,
         identity: RemoteIdentity? = nil,
         nextID: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() },
         send: @escaping @Sendable (RemoteCall) async throws -> RemoteReply) {
        self.scope = scope
        self.capabilities = capabilities
        self.current = current
        self.identity = identity
        self.nextID = nextID
        self.send = send
    }

    nonisolated func check() throws {
        guard !Task.isCancelled, current() else { throw RemoteError.stale }
    }

    func request(_ request: RemoteRequest) async throws -> CloudJSONValue {
        let call = try RemoteCall(id: nextID(), scope: scope, request: request)
        guard capabilities.offers(call.operation, revision: request.revision),
              capabilities.authority || !request.hasOwnSettings,
              request.params["attachments"] == nil || capabilities.offers("chats.attach") else { throw RemoteError.unavailable }
        try admit(call)
        let result = try await exchange(call)
        if request.operation == .window || request.operation == .history,
           case .integer(let limit) = request.params["limit"],
           let rows = result[request.operation == .window ? "entries" : "rows"]?.array, rows.count > limit {
            throw RemoteError.invalid
        }
        return result
    }

    // The last checks before a message leaves. Control has a separate bound across answers and cancellations.
    private func admit(_ call: RemoteCall) throws {
        try check()
        if call.lane == .control {
            guard urgent.count < 256, urgent.insert(call.id).inserted else { throw RemoteError.unavailable }
        }
    }

    // Each awaiting call owns one result.
    private func exchange(_ call: RemoteCall) async throws -> CloudJSONValue {
        defer { urgent.remove(call.id) }
        let reply: RemoteReply
        do { reply = try await send(call) }
        catch RemoteError.unsent { throw RemoteError.unsent }
        catch { throw RemoteError.unavailable }
        try check()
        let frame = try reply.frame.fields("type id result")
        guard reply.scope == scope, reply.lane == call.lane, frame["type"] == "result", frame["id"] == .string(call.id),
              let body = frame["result"] else { throw RemoteError.invalid }
        if body["ok"] == false {
            let reason = try body.fields("ok reason error started").text("reason", max: 128)
            switch reason {
            case "directory-expired": throw RemoteError.directoryExpired
            // Answered elsewhere, run out, or its turn ended.
            case "wrong-request", "expired": throw call.type == .answer ? RemoteError.over : .refused
            default: throw RemoteError.refused
            }
        }
        let answer = try body.fields("ok result replayed")
        guard answer["ok"] == true, answer["replayed"] == nil || answer["replayed"] == true else { throw RemoteError.invalid }
        if answer["replayed"] == true, capabilities.withoutReceipts.contains(call.operation) { throw RemoteError.invalid }
        return answer["result"] ?? .null
    }

    func receive(_ reply: RemoteReply) throws -> RemotePush {
        try check()
        guard reply.scope == scope else { throw RemoteError.stale }
        if reply.frame["type"] == "result" {
            let frame = try reply.frame.fields("type id result")
            guard try !frame.text("id").isEmpty, frame["result"] != nil else { throw RemoteError.invalid }
            return .late
        }
        if reply.lane == .control {
            guard reply.frame == ["type": "prompt-pending"] else { throw RemoteError.invalid }
            return .promptPending
        }
        guard let identity, let type = reply.frame["type"]?.string else { throw RemoteError.invalid }
        if let pushed = RemotePush.Other(rawValue: type) { return .other(pushed) }
        guard type == "event" else { throw RemoteError.invalid }
        let frame = try reply.frame.fields("type cursor event")
        guard let cursor = frame["cursor"], let event = frame["event"],
              event["workspaceId"] == .string(scope.workspaceID), event["chatId"] == .string(scope.chatID) else {
            throw RemoteError.stale
        }
        let next = try identity.sequence(cursor, hostID: scope.hostID)
        guard next > sequence else { throw RemoteError.stale }
        let pushed: RemotePush
        switch event["kind"] {
        case "permission", "question":
            guard capabilities.offers("AGENT_PROMPT"), event["questions"] == nil || capabilities.questions,
                  event["options"] == nil || capabilities.permissionOptions else { throw RemoteError.unavailable }
            let prompt = try RemotePrompt(scope: scope, identity: identity, event: event)
            guard prompt.resolverEpoch > (epochs[prompt.id] ?? 0) else { throw RemoteError.stale }
            epochs[prompt.id] = prompt.resolverEpoch
            prompts[prompt.id] = prompt
            pushed = .prompt(prompt)
        case "done":
            let turn = try event.fields("kind workspaceId chatId turnId stopReason interruption").id("turnId")
            prompts = prompts.filter { $0.value.turnID != turn }
            pushed = .event(event, sequence: next)
        case "queue", "message":
            guard capabilities.authority else { throw RemoteError.unavailable }
            pushed = .event(event, sequence: next)
        case "history", "text", "update", "refused", "deferred", "rewound":
            pushed = .event(event, sequence: next)
        default: throw RemoteError.invalid
        }
        sequence = next
        return pushed
    }

    func answer(_ shown: RemotePrompt, _ response: RemoteAnswer) async throws -> Bool {
        try check()
        guard capabilities.offers("AGENT_PROMPT"), let pending = prompts[shown.id], pending == shown,
              answered[pending.id] != pending.resolverEpoch else { throw RemoteError.stale }
        let id = nextID(), response = try pending.validate(response, capabilities: capabilities)
        guard try pending.message(id, response).encodedSize() <= Self.urgentBytes else { throw RemoteError.tooLong }
        let call = RemoteCall(id: id, prompt: pending, response: response)
        try admit(call)
        // A second tap or an uncertain completion cannot issue a second answer.
        answered[pending.id] = pending.resolverEpoch
        do {
            let fields = try await exchange(call).fields("answered")
            guard let done = fields["answered"]?.bool else { throw RemoteError.invalid }
            return done
        } catch let error as RemoteError where [.refused, .directoryExpired, .unsent].contains(error) {
            // The computer said no or never heard of it, so the question still waits there.
            if answered[pending.id] == pending.resolverEpoch { answered[pending.id] = nil }
            throw error
        }
    }
}
