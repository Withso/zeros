#if DEBUG
import Foundation
import ZerosCore

/// A made-up chat for the tests and pictures of the session screens: `-session-sample <name>` opens the app in it. Each
/// part keeps its own samples beside its code; a sample says only what differs from a quiet, finished chat.
nonisolated struct SessionSample: Sendable {
    struct Message: Sendable {
        let id: String
        let kind: String
        /// The JSON of the message, as the server sends it.
        let payload: String
        let createdAt: Int
    }

    /// A read or request that never answers, or that fails, for a frame that shows just that.
    enum Read: Sendable { case messages, earlier, news, send, stop, agents }

    var messages: [Message] = []
    /// What comes after the chat was read once: the next read brings it, such as the one on coming back to the app.
    var later: [Message] = []
    var title = "Working rows"
    /// Changes the chat's summary, such as its model or when it began.
    var chat: [String: CloudJSONValue] = [:]
    /// The other chats of the workspace, each with at least `id` and `title`.
    var otherChats: [[String: CloudJSONValue]] = []
    /// Changes the workspace's row, such as `state`, `github`, `readOnly` or `archivedAt`.
    var workspace: [String: CloudJSONValue] = [:]
    /// What the chat's agent is doing, as the account stream says it.
    var live = AccountStreamLiveState.idle
    /// The same for the other chats, by their ids. One in `unseen` was at work until a moment ago.
    var lives: [String: AccountStreamLiveState] = [:]
    var unseen: Set<String> = []
    /// What Apple's alert asks as the chat opens, for a frame of just that.
    var question: WorkspaceQuestion?
    /// The changed file that opens with the chat, as a tap on its row there does.
    var file: String?
    var online = true
    var reconnecting = false
    /// Frames the workspace sends once the chat listens: questions, approvals, background tasks.
    var frames: [[String: CloudJSONValue]] = []
    /// Answers to requests over the live connection, by the request's name, or by name and path such as
    /// `file.read App/Row.swift`. A frame that isn't an operation goes by its type, such as `AGENT_LOAD_SESSION`, and by
    /// type and task, such as `AGENT_BACKGROUND_TASK_OUTPUT task-tests`. Without an answer it gets none.
    var answers: [String: CloudJSONValue] = [:]
    var uploads: FixtureAttachments?
    /// Messages you send as the chat opens. They wait while its agent works.
    var queued: [String] = []
    /// What each send in turn ends in; one past the last is accepted.
    var sends: [CloudSendOutcome] = []
    var slow: Set<Read> = []
    var failing: Set<Read> = []
    /// The chat was deleted somewhere else after this iPhone listed it.
    var isDeleted = false
    /// The teammates' names over the messages that aren't yours, by the message's id.
    var senders: [String: String] = [:]
    /// Words that already stand in the message field.
    var draft = ""

    /// The sample this launch asked for.
    static let chosen: SessionSample? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(of: "-session-sample"), arguments.indices.contains(flag + 1) else { return nil }
        let name = arguments[flag + 1]
        return shared(name) ?? chat(name) ?? asks(name) ?? composer(name) ?? chats(name)
    }()

    static let chatID = "session-sample"

    /// What the account stream says of the chats, one after another.
    var stream: [[String: AccountStreamLiveState]] {
        let now = lives.merging([Self.chatID: live]) { $1 }
        return unseen.isEmpty ? [now] : [now.merging(unseen.map { ($0, .working) }) { $1 }, now]
    }

    private static func shared(_ name: String) -> SessionSample? {
        switch name {
        case "finished": SessionSample(messages: finished)
        default: nil
        }
    }

    /// The chat of the approved frames: a question, one group of steps and the answer.
    static let finished: [Message] = [
        .user("how does the run stream loader work on iOS?"),
        .tool("Read", kind: "read", input: ["file_path": "App/Design/RunStream.swift"], output: "struct RunStream: View {}"),
        .tool("Read", kind: "read", input: ["file_path": "App/Design/PuzzleGlyph.swift"], output: "struct PuzzleGlyph: View {}"),
        .tool("Read", kind: "read", input: ["file_path": "App/Design/ActivityLead.swift"], output: "struct ActivityLead: View {}"),
        .tool("Grep", kind: "search", input: ["pattern": "RunStream"], output: "App/Design/RunStream.swift"),
        .agent("""
            ## Run stream on iOS

            `PuzzleGlyph` already draws it, with the same pattern and timing as the Mac:

            - **Beat:** a new row starts every 95 ms
            - **Slide:** a row moves one tile in 140 ms
            - **Round:** 1,520 ms from start to start

            The source is [run-stream.tsx](https://example.invalid/run-stream.tsx).
            """),
    ]
}

nonisolated extension SessionSample.Message {
    /// Any message, from the fields of its payload. `ago`: seconds before now; messages in one list are put in order.
    static func raw(_ kind: String, _ fields: [String: CloudJSONValue], id: String? = nil, ago: Double? = nil) -> Self {
        let text = (try? JSONEncoder().encode(CloudJSONValue.object(fields))).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        return Self(id: id ?? "", kind: kind, payload: text, createdAt: ago.map { SessionSample.time(ago: $0) } ?? 0)
    }

    var isYours: Bool { kind == "text" && payload.contains(#""role":"user""#) }

    static func user(_ text: String, id: String? = nil, ago: Double? = nil, _ more: [String: CloudJSONValue] = [:]) -> Self {
        raw("text", more.merging(["role": "user", "text": .string(text)]) { $1 }, id: id, ago: ago)
    }

    static func agent(_ text: String, id: String? = nil, ago: Double? = nil, _ more: [String: CloudJSONValue] = [:]) -> Self {
        raw("text", more.merging(["role": "agent", "text": .string(text)]) { $1 }, id: id, ago: ago)
    }

    static func thought(_ text: String, id: String? = nil, ago: Double? = nil) -> Self {
        raw("text", ["role": "thought", "text": .string(text)], id: id, ago: ago)
    }

    /// A step of the agent. `status`: `in_progress`, `completed` or `failed`.
    static func tool(_ title: String, kind: String, input: [String: CloudJSONValue] = [:], output: CloudJSONValue = "",
                     status: String = "completed", id: String = UUID().uuidString.lowercased(), ago: Double? = nil,
                     _ more: [String: CloudJSONValue] = [:]) -> Self {
        raw("tool", more.merging(["toolCallId": .string(id), "toolKind": .string(kind), "title": .string(title),
                                  "rawInput": .object(input), "rawOutput": output, "status": .string(status)]) { $1 },
            id: id, ago: ago)
    }
}

nonisolated extension SessionSample {
    /// Milliseconds since 1970, as the server counts.
    static func time(ago seconds: Double = 0) -> Int { Int((Date().timeIntervalSince1970 - seconds) * 1000) }

    /// The worker records the outcome on the opening message, keeping its id and creation time.
    static func cancelled(_ payload: String, at time: Int) throws -> String {
        var fields = try JSONDecoder().decode([String: CloudJSONValue].self, from: Data(payload.utf8))
        let ended = CloudJSONValue.integer(Int64(time))
        fields["updatedAt"] = ended
        fields["turnSummary"] = ["agentId": "claude", "status": "cancelled", "stopReason": "cancelled", "endedAt": ended]
        return String(decoding: try JSONEncoder().encode(fields), as: UTF8.self)
    }

    /// The messages as the server lists them: each with its place, an id and a time after the one before.
    var rows: [[String: CloudJSONValue]] {
        let start = Self.time(ago: 3_600)
        return (messages + later).enumerated().map { index, message in
            ["index": .integer(Int64(index)), "msgId": .string(message.id.isEmpty ? "message-\(index)" : message.id),
             "kind": .string(message.kind), "payload": .string(message.payload),
             "createdAt": .integer(Int64(message.createdAt == 0 ? start + index * 2_000 : message.createdAt))]
        }
    }
}

/// The example account with one workspace, "iOS native redesign", that holds a `SessionSample`. Everything the sample
/// doesn't speak of comes from the example account.
actor SessionSampleTransport: ShellTransport {
    let sample: SessionSample
    private let base: FixtureTransport
    private var sent: [CloudPromptReceipt] = []
    private(set) var promptReads: [String] = []
    private(set) var stopCount = 0
    private(set) var lastSentText: String?
    private var sends = 0
    private var disconnected: CloudAgentID?
    private var epoch = 0
    private lazy var rows = sample.rows
    private var cancelled: (chat: ChatCacheKey, index: Int, row: [String: CloudJSONValue])?
    nonisolated let stopEvents = AsyncStream<AccountStreamEffect>.makeStream()
    /// What was done to the workspace and its chats since the app opened.
    var changes: [String: CloudJSONValue] = [:]
    var edits: [String: [CloudChatEdit]] = [:]
    private var listed = false

    init(_ sample: SessionSample, base: FixtureTransport) {
        self.sample = sample
        self.base = base
    }

    static let workspaceID = FixtureTransport.writableID

    private func row(_ owner: OrganizationKey) async throws -> [String: CloudJSONValue] {
        let detail = try await base.detail(owner.workspace(Self.workspaceID))
        let encoded = try JSONEncoder().encode(detail.workspace)
        guard case .object(var row) = try JSONDecoder().decode(CloudJSONValue.self, from: encoded) else {
            throw ShellError.missingFixture
        }
        row["name"] = "iOS native redesign"
        row["repository"] = "example/zeros"
        row["branch"] = "zeros/ios-native-redesign"
        return row.merging(sample.workspace) { $1 }.merging(changes) { $1 }
    }

    private func isSample(_ key: ChatCacheKey.Workspace) -> Bool { key.workspaceID == Self.workspaceID }

    /// The other chats hold the same messages, so that going to one shows something.
    private func isSample(_ key: ChatCacheKey) -> Bool {
        key.chatID == SessionSample.chatID || sample.otherChats.contains { $0["id"] == .string(key.chatID) }
    }

    /// Waits for good, or fails, where the sample says so.
    private func hold(_ read: SessionSample.Read) async throws {
        if sample.slow.contains(read) { while true { try await Task.sleep(for: .seconds(3_600)) } }
        if sample.failing.contains(read) { throw URLError(.timedOut) }
    }

    private func answer<T: Decodable>(_ object: [String: CloudJSONValue]) throws -> T {
        try JSONDecoder().decode(T.self, from: TourWords.change(FixtureLongNames.put(JSONEncoder().encode(CloudJSONValue.object(object)))))
    }

    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse { try await base.identity(for: account) }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        let row = try await row(owner)
        let archived = row["archivedAt"].map { $0 != .null } ?? false
        let listed = query.archived == .include || archived == (query.archived == .only)
        return try answer(["teamSharing": 1, "workspaces": .array(listed ? [.object(row)] : []), "nextCursor": nil])
    }

    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        guard isSample(key) else { return try await base.detail(key) }
        return try await answer(["workspace": .object(row(OrganizationKey(account: key.account, organizationID: key.organizationID)))])
    }

    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        guard isSample(workspace) else { return try await base.sessions(workspace) }
        let summary: [String: CloudJSONValue] = [
            "id": .string(SessionSample.chatID), "title": .string(sample.title), "agentId": "claude",
            "agentName": "Claude Code", "model": "claude-opus-5-5", "createdAt": .integer(Int64(SessionSample.time(ago: 3_600))),
            "historyCache": ["revision": 1, "messageCount": .integer(Int64(sample.messages.count))],
        ]
        let gone = sample.isDeleted && listed
        listed = true
        let extra: [[String: CloudJSONValue]] = !TourWords.many ? [] : (1...150).map { index in
            ["id": .string("many-\(index)"), "title": .string("Look at screen number \(index)"), "agentId": "claude",
             "agentName": "Claude Code", "model": "claude-opus-5-5", "createdAt": .integer(Int64(SessionSample.time(ago: Double(index) * 4_000)))]
        }
        let chats = ((gone ? [] : [summary.merging(sample.chat) { $1 }]) + sample.otherChats + extra).map { chat -> [String: CloudJSONValue] in
            guard case .string(let id)? = chat["id"] else { return chat }
            return edits[id, default: []].reduce(into: chat) { chat, edit in
                switch edit {
                case .rename(let title), .suggestTitle(let title): chat["title"] = .string(title)
                case .closed(let closed):
                    chat["archived"] = .bool(closed)
                    chat["updatedAt"] = .integer(Int64(SessionSample.time()))
                }
            }
        }
        return try answer(["result": ["chats": .array(chats.map { .object($0) }),
                                      "chatDeletions": gone ? [.string(SessionSample.chatID)] : []]])
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        guard isSample(key) else { return try await base.range(key, request: request) }
        guard case let .range(_, from, to) = request else { throw ShellError.missingFixture }
        var rows = Array(self.rows.prefix(sample.messages.count))
        if let cancelled, cancelled.chat == key { rows[cancelled.index] = cancelled.row }
        try await hold(to < rows.count ? .earlier : .messages)
        let bounds = min(from, rows.count)..<min(to, rows.count)
        var result: [String: CloudJSONValue] = [
            "revision": cancelled?.chat == key ? 2 : 1, "messageCount": .integer(Int64(rows.count)),
            "fromIndex": .integer(Int64(bounds.lowerBound)),
            "toIndex": .integer(Int64(bounds.upperBound)), "rows": .array(rows[bounds].map { .object($0) }),
        ]
        // Your message that the first of these answers, when it stands further up.
        if !bounds.isEmpty, !sample.messages[bounds.lowerBound].isYours,
           let opening = sample.messages[..<bounds.lowerBound].lastIndex(where: \.isYours) {
            result["turnOpening"] = .object(rows[opening])
        }
        return try answer(["result": .object(result)])
    }

    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        guard isSample(key) else { return try await base.since(key, revision: revision) }
        try await hold(.news)
        let latest = !sample.later.isEmpty || cancelled?.chat == key ? 2 : 1
        var news = revision < latest ? rows.dropFirst(sample.messages.count).map(CloudJSONValue.object) : []
        if revision < latest, let cancelled, cancelled.chat == key { news.insert(.object(cancelled.row), at: 0) }
        return try answer(["result": ["resync": .bool(revision < 1 || revision > latest), "revision": .integer(Int64(latest)),
                                      "fromRevision": .integer(Int64(revision)), "messageCount": .integer(Int64(rows.count)),
                                      "rows": .array(news)]])
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        guard isSample(key) else { return try await base.prompts(key, query: query) }
        promptReads.append(query.after)
        if case .object(let page) = sample.answers["prompts.list"], query.after == "0" { return try answer(page) }
        let after = Int(query.after) ?? 0
        let items = try sent.filter { (Int($0.sequence) ?? 0) > after }.map { receipt -> CloudJSONValue in
            let receipt = try JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(receipt))
            return ["receipt": receipt, "state": sample.answers["prompts.state"] ?? "queued", "payload": nil, "cancelRequested": false]
        }
        return try answer(["epoch": .string(String(epoch)), "items": .array(items), "nextAfter": nil,
                           "queueRevision": .integer(Int64(sent.count))])
    }

    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        guard isSample(key) else { return await base.send(key, body: body) }
        guard let prompt = try? JSONDecoder().decode(CloudPromptRequest.self, from: body) else { return .refused("invalid") }
        do { try await hold(.send) } catch { return .lost }
        defer { sends += 1 }
        if sample.sends.indices.contains(sends) {
            let outcome = sample.sends[sends]
            if outcome == .refused(CloudSendOutcome.creatorLoginRequired) { disconnected = prompt.agentId }
            return outcome
        }
        guard let receipt: CloudPromptReceipt = try? answer([
            "workspaceId": .string(key.workspace.workspaceID), "chatId": .string(key.chatID),
            "userMessageId": .string(prompt.userMessageId), "sequence": .string(String(sent.count + 1)),
            "epoch": .string(String(epoch)), "acceptedAt": sample.answers["acceptedAt"] ?? "2026-01-01T00:00:00.000Z",
            "workspaceState": "running",
        ]) else { return .lost }
        lastSentText = PromptAttachment.recover(prompt).text
        sent.append(receipt)
        return .accepted(receipt)
    }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        guard isSample(key) else { return try await base.stop(key, stop) }
        stopCount += 1
        try await hold(.stop)
        if let reply = sample.answers["prompts.stop"] {
            let decoded = try JSONDecoder().decode(CloudPromptStopReply.self, from: JSONEncoder().encode(reply))
            return stop.outcome(for: decoded)
        }
        epoch = max(epoch, (Int(stop.throughEpoch) ?? 0) + 1)
        if key.chatID == SessionSample.chatID, sample.live == .working, sample.later.isEmpty, sent.isEmpty, cancelled == nil,
           let index = sample.messages.lastIndex(where: \.isYours) {
            var row = rows[index]
            row["payload"] = .string(try SessionSample.cancelled(sample.messages[index].payload, at: SessionSample.time()))
            cancelled = (key, index, row)
            let target = AccountStreamTarget(organizationId: key.workspace.organizationID, workspaceId: key.workspace.workspaceID)
            stopEvents.continuation.yield(.messages(target, chatId: key.chatID, revision: 2))
            stopEvents.continuation.yield(.live([key.workspace.workspaceID: sample.lives]))
        }
        return .epochAdvanced
    }

    func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions? {
        try await hold(.agents)
        return try await base.agentOptions(key, disconnected: isSample(key) ? disconnected : nil)
    }

    /// In a sample a person's id is the name.
    func senders(_ key: ChatCacheKey, of messages: [String]) async throws -> [String: String] {
        sample.senders.filter { messages.contains($0.key) }
    }

    func memberNames(_ owner: OrganizationKey) async throws -> [String: String] {
        Dictionary(sample.senders.values.map { ($0, $0) }, uniquingKeysWith: { first, _ in first })
    }

    func openBridge(_ key: ChatCacheKey.Workspace) async throws -> any BridgeSocket {
        guard isSample(key) else { return try await base.openBridge(key) }
        if (changes["state"] ?? sample.workspace["state"]) == "stopped" { throw CloudRefusal(status: 409, code: LiveAskConnection.notRunning) }
        return SessionSampleBridge(sample)
    }

    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing { try await base.repositories(owner) }
    func repositoryIcons(_ owner: OrganizationKey) async throws -> RepositoryIconList { try await base.repositoryIcons(owner) }
    func accountPicture(_ account: String) async throws -> RepositoryPicture? { try await base.accountPicture(account) }
    func branches(_ owner: OrganizationKey, repository: String) async throws -> [CloudSourceBranches.Branch] {
        try await base.branches(owner, repository: repository)
    }
    func createWorkspace(_ owner: OrganizationKey, _ request: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply {
        try await base.createWorkspace(owner, request, key: key)
    }
}

/// The sample workspace's live connection: ready at once, then the sample's frames, and an answer to each request.
nonisolated final class SessionSampleBridge: BridgeSocket, @unchecked Sendable {
    let sample: SessionSample
    private let feed: AsyncStream<Data>.Continuation
    private var incoming: AsyncStream<Data>.Iterator
    private var toolsRead = false

    init(_ sample: SessionSample) {
        self.sample = sample
        let (stream, feed) = AsyncStream<Data>.makeStream()
        self.feed = feed
        incoming = stream.makeAsyncIterator()
        push(["type": "ENGINE_READY", "capabilities": []])
    }

    private func push(_ frame: [String: CloudJSONValue]) {
        var whole = frame
        whole["id"] = .string(UUID().uuidString.lowercased())
        whole["source"] = "engine"
        whole["timestamp"] = 1
        if let data = try? JSONEncoder().encode(CloudJSONValue.object(whole)) { feed.yield(data) }
    }

    func receive() async throws -> Data {
        guard let data = await incoming.next() else { throw URLError(.networkConnectionLost) }
        return data
    }

    func send(_ text: String) async throws {
        guard case .object(let frame) = try JSONDecoder().decode(CloudJSONValue.self, from: Data(text.utf8)),
              case .string(let type) = frame["type"] else { return }
        let id = frame["id"] ?? ""
        switch type {
        case "AGENT_LOAD_SESSION":
            if case .object(let answer)? = sample.answers[type] {
                push(["type": "AGENT_SESSION_LOADED", "requestId": id].merging(answer) { $1 })
            }
            for frame in sample.frames { push(frame) }
        case "AGENT_BACKGROUND_TASK_OUTPUT", "AGENT_STOP_BACKGROUND_TASK":
            guard case .string(let task)? = frame["taskId"],
                  let result = sample.answers[type + " " + task] ?? sample.answers[type] else { return }
            push(["type": "WORKSPACE_RESPONSE", "requestId": id, "op": .string(type), "result": result])
            if type == "AGENT_STOP_BACKGROUND_TASK" { leave(task) }
        case "AGENT_QUESTION_RESPONSE", "AGENT_PERMISSION_RESPONSE":
            let question = type == "AGENT_QUESTION_RESPONSE", name = question ? "questionId" : "permissionId"
            push(["type": "WORKSPACE_RESPONSE", "requestId": id, "op": .string(type), "result": ["accepted": true]])
            push(["type": question ? "AGENT_QUESTION_SETTLED" : "AGENT_PERMISSION_SETTLED", "chatId": frame["chatId"] ?? "",
                  name: frame[name] ?? "", "outcome": question ? "answered" : "selected"])
        case "WORKSPACE_REQUEST":
            guard case .string(let op) = frame["op"] else { return }
            if op == "attachment.write", let uploads = sample.uploads {
                feed.yield(try await uploads.reply(frame))
                return
            }
            var path = ""
            if case .object(let params) = frame["params"], case .string(let value) = params["path"] ?? params["filePath"] { path = " " + value }
            if op == "messages.windowOlder", case .object(let params) = frame["params"],
               case .string(let before) = params["beforeMsgId"] { path = " " + before }
            if op == "messages.window", sample.answers[op] == nil {
                push(["type": "WORKSPACE_RESPONSE", "requestId": id, "op": .string(op), "result": ["messages": []]])
                return
            }
            if op == "turns.reset", let expected = sample.answers["expectedHistory"] {
                guard case .object(let params) = frame["params"], params["expectedHistory"] == expected else {
                    push(["type": "WORKSPACE_ERROR", "requestId": id, "op": "turns.reset", "code": "VALIDATION_FAILED"])
                    return
                }
                if sample.answers["changed"] == true {
                    push(["type": "WORKSPACE_ERROR", "requestId": id, "op": "turns.reset", "code": "CHAT_HISTORY_CHANGED"])
                    return
                }
            }
            if op == "tools.session.repositoryInventory", FixtureTransport.toolsExample == "connecting", !toolsRead {
                toolsRead = true
                let entries: CloudJSONValue = [
                    ["id": "Calendar_aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa", "name": "Calendar", "status": "connecting"]
                ]
                push(["type": "WORKSPACE_RESPONSE", "requestId": id, "op": .string(op),
                      "result": ["state": "ready", "entries": entries, "groups": [["kind": "mcp", "state": "ready", "entries": entries]]]])
            } else if case .object(let params) = frame["params"], case .string(let repo) = params["repository"],
                      let result = sample.answers[op + " " + repo + path] {
                push(["type": "WORKSPACE_RESPONSE", "requestId": id, "op": .string(op), "result": result])
            } else if let result = sample.answers[op + path] ?? sample.answers[op] {
                push(["type": "WORKSPACE_RESPONSE", "requestId": id, "op": .string(op), "result": result])
            } else {
                let code = op == "workspace.rerunSetup" ? "CLOUD_V2_UNSUPPORTED" : "NOT_FOUND"
                push(["type": "WORKSPACE_ERROR", "requestId": id, "op": .string(op), "code": .string(code),
                      "message": "The sample has no answer"])
            }
        default: break
        }
    }

    /// A stopped task leaves the list, as the workspace then says.
    private func leave(_ task: String) {
        guard case .object(let loaded)? = sample.answers["AGENT_LOAD_SESSION"], case .object(let response)? = loaded["response"],
              case .object(var update)? = response["backgroundTasks"], case .array(let tasks)? = update["tasks"] else { return }
        update["sessionUpdate"] = "background_tasks_update"
        update["tasks"] = .array(tasks.filter { if case .object(let fields) = $0 { fields["taskId"] != .string(task) } else { true } })
        push(["type": "AGENT_SESSION_UPDATE", "chatId": .string(SessionSample.chatID),
              "notification": ["sessionId": "run", "update": .object(update)]])
    }

    func close() { feed.finish() }
}
#endif
