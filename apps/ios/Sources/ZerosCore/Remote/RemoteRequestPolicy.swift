import Foundation

enum RemoteError: Error { case invalid, stale, unavailable }
enum RemoteHostKind: Sendable { case linux, windows, mac }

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
    let kind: RemoteHostKind
    private let revisions: [String: Int]

    init(kind: RemoteHostKind, catalog: CloudJSONValue) throws {
        self.kind = kind
        let rows = try catalog.fields("operations").list("operations", max: 256)
        let supported = kind == .mac ? ["chats.history", "chats.historyChanges"] : ["messages.window"]
        var seen = Set<String>(), available = [String: Int]()
        for row in rows {
            let offered = row["state"] == "available"
            let item = try row.fields(offered ? "operation revision state receipt" : "operation revision state reason detail")
            let name = try item.text("operation", max: 64)
            let revision = try item.int("revision", in: 1...1000)
            guard seen.insert(name).inserted else { throw RemoteError.invalid }
            if offered {
                guard item["receipt"] == nil || item["receipt"] == "none" else { throw RemoteError.invalid }
                if supported.contains(name) { available[name] = revision }
            } else {
                guard item["state"] == "unavailable" else { throw RemoteError.invalid }
                try item.one("reason", "not-in-this-version not-set-up not-on-this-placement")
            }
        }
        revisions = available
    }

    func offers(_ name: String, revision: Int = 1) -> Bool { (revisions[name] ?? 0) >= revision }
}

enum RemoteRequest: Sendable {
    case window(before: Int?)
    case history(beforeMsgID: String?)
    case changes(since: String)
}

struct RemoteCall: Sendable {
    let scope: RemoteScope
    let operation: String
    let params: RemoteFields

    fileprivate init(_ request: RemoteRequest, scope: RemoteScope) throws {
        self.scope = scope
        var params: RemoteFields = ["chatId": .string(scope.chatID)]
        switch request {
        case .window(let before):
            operation = "messages.window"
            params["limit"] = 200
            if let before {
                guard (1...remoteMaxInt).contains(before) else { throw RemoteError.invalid }
                params["before"] = .integer(Int64(before))
            }
        case .history(let before):
            operation = "chats.history"
            params["limit"] = 200
            if let before {
                guard (1...1024).contains(before.utf16.count) else { throw RemoteError.invalid }
                params["beforeMsgId"] = .string(before)
            }
        case .changes(let since):
            operation = "chats.historyChanges"
            params["since"] = .string(since)
            _ = try params.cursor("since")
        }
        self.params = params
    }
}

struct RemoteReply: Sendable {
    let scope: RemoteScope
    let result: CloudJSONValue

    init(_ call: RemoteCall, result: CloudJSONValue) {
        scope = call.scope
        self.result = result
    }
}

actor RemoteRequestPolicy {
    let scope: RemoteScope
    let capabilities: RemoteCapabilities
    private let current: @Sendable () -> Bool
    private let send: @Sendable (RemoteCall) async throws -> RemoteReply

    init(scope: RemoteScope, capabilities: RemoteCapabilities, current: @escaping @Sendable () -> Bool,
         send: @escaping @Sendable (RemoteCall) async throws -> RemoteReply) {
        self.scope = scope
        self.capabilities = capabilities
        self.current = current
        self.send = send
    }

    nonisolated func check() throws {
        guard !Task.isCancelled, current() else { throw RemoteError.stale }
    }

    func request(_ request: RemoteRequest) async throws -> CloudJSONValue {
        let call = try RemoteCall(request, scope: scope)
        guard capabilities.offers(call.operation) else { throw RemoteError.unavailable }
        try check()
        let reply = try await send(call)
        try check()
        guard reply.scope == scope else { throw RemoteError.stale }
        return reply.result
    }
}
