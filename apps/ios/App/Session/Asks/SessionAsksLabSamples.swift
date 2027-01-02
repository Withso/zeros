#if DEBUG
import Foundation
import Observation
import ZerosCore

/// One frame of the Session or Composer board, as the chat, the workspace and the queue have to be for its cards to stand
/// there. `SessionAsksRoom` makes real stores out of it, so its cards are worked out and not only drawn.
nonisolated struct SessionAsksSample: Sendable {
    /// A line of the chat behind the cards.
    enum Line: Equatable, Sendable {
        case yours(String), theirs(String), step(String), agent(String)
        /// What the agent does now, and for how many seconds.
        case working(String, for: Double)
        case plan(String, approved: Bool)
        case answered([SessionAnsweredQuestion])
        case stopped(SessionStopMarks.Words)
    }

    /// A row of the chat's history that no line stands for, `age` seconds old.
    struct Row: Sendable {
        let kind: String
        let payload: String
        var age: Double = 0
    }

    /// What happens by itself once the page is there.
    enum Start: Sendable {
        case nothing
        /// Goes to this page of the question.
        case page(Int)
        /// Allows the approval once.
        case allow
        case send(String)
        case stop
        /// Opens this message of the queue in the field.
        case edit(Int)
    }

    var title = "iOS native redesign"
    var lines: [Line] = []
    var rows: [Row] = []
    /// How the turn of your newest message ended, as JSON. Empty while it runs.
    var summary = ""
    var asks: [SessionSampleAsk] = []
    var queue = SessionSampleQueue()
    /// The turn as the account stream tells it, and as it last told it.
    var live: AccountStreamLiveState?
    var lastLive: AccountStreamLiveState?
    var agent = "claude"
    var mode = "bypass"
    var workspace = CloudWorkspaceState.running
    /// You made the workspace.
    var isYours = true
    var lostWork = false
    var posts = SessionSampleServer.Post.taken
    var stops = SessionSampleServer.Stop.taken
    /// The phone has no room to keep a message.
    var isFull = false
    var start = Start.nothing
    /// The words in the field, and whether the keyboard is up.
    var words = ""
    var writes = false
    var hasPicture = false
    /// What the real screen says at the top for as long as it lasts.
    var pill: String?
    /// The workspace is being set up: one quiet line instead of a card.
    var isSettingUp = false
    /// Nothing can be written here.
    var isClosed = false

    /// The ids of your newest message in the chat and of the first one that waits.
    static let turn = "0d6b1f5e-54a3-4d0c-9f43-6a6e2a1c0001"
    static let waiting = "0d6b1f5e-54a3-4d0c-9f43-6a6e2a1c0002"

    /// The history that the server has of these lines. The steps are only drawn: no card reads them.
    var history: [Row] {
        let newest = lines.lastIndex { if case .yours = $0 { true } else { false } }
        let said = lines.enumerated().compactMap { index, line -> Row? in
            switch line {
            case .yours(let text):
                Self.said(text, by: "user", more: index == newest && !summary.isEmpty ? #","turnSummary":\#(summary)"# : "")
            case .theirs(let text): Self.said(text, by: "user")
            case .agent(let text): Self.said(text, by: "agent")
            case .step, .working, .plan, .answered, .stopped: nil
            }
        }
        return said + rows
    }

    private static func said(_ text: String, by role: String, more: String = "") -> Row {
        Row(kind: "text", payload: #"{"kind":"text","role":"\#(role)","text":\#(quoted(text))\#(more)}"#)
    }

    /// A text as JSON writes it.
    static func quoted(_ text: String) -> String {
        (try? JSONEncoder().encode(text)).map { String(decoding: $0, as: UTF8.self) } ?? #""""#
    }

    static func milliseconds(_ date: Date) -> Int { Int((date.timeIntervalSince1970 * 1000).rounded(.down)) }
}

// MARK: - What the agent asks

/// A question or an approval as the workspace sends it, and what becomes of your answer.
nonisolated struct SessionSampleAsk: Sendable {
    enum Fate: Sendable {
        /// Settled about a second after you answered.
        case taken
        /// It stays on its way.
        case underWay
        /// The connection breaks under it, and the ask comes again.
        case lost
        /// Someone else was faster, or its turn had ended.
        case elsewhere, tooLate
    }

    struct Option: Encodable, Sendable {
        struct Page: Encodable, Sendable {
            var kind = "open-url"
            let url: String
        }

        let id: String
        let label: String
        var description: String?
        var externalAction: Page?

        init(_ label: String, _ description: String? = nil, id: String? = nil, page: String? = nil) {
            self.id = id ?? label
            self.label = label
            self.description = description
            externalAction = page.map { Page(url: $0) }
        }
    }

    struct Item: Encodable, Sendable {
        struct Field: Encodable, Sendable { let label: String }

        var id = "item"
        let prompt: String
        var multiSelect = false
        var allowOther = true
        var secret = false
        var options: [Option] = []
        var defaultOptionIds: [String] = []
        var defaultFreeText: String?
        /// "one_click_approval" makes each option answer at once.
        var presentation: String?
        var mcpField: Field?
    }

    struct Form: Encodable, Sendable {
        let server: String
        var message: String?
    }

    private struct Question: Encodable {
        let questionId: String
        let questions: [Item]
        let allowDecline: Bool
        let expiresAt: Double?
        let mcpForm: Form?
        let sessionId = "run", executionId = "run", nativeRequestId = "native", source = "native_rpc", blocking = true
    }

    let id: String
    let isQuestion: Bool
    let request: String
    var fate = Fate.taken

    static func question(_ items: Item..., seconds: Double? = nil, form: Form? = nil, declines: Bool = false,
                         fate: Fate = .taken) -> Self {
        let end = seconds.map { Double(SessionAsksSample.milliseconds(Date().addingTimeInterval($0))) }
        let question = Question(questionId: "question", questions: items, allowDecline: declines, expiresAt: end, mcpForm: form)
        let request = (try? JSONEncoder().encode(question)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        return Self(id: "question", isQuestion: true, request: request, fate: fate)
    }

    /// `call`: the tool call with its input, `more`: what else the request holds, both as JSON.
    static func approval(_ call: String, id: String = "approval", options: [String] = [deny, once, chat, project],
                         more: String = "", fate: Fate = .taken) -> Self {
        let choices = options.joined(separator: ",")
        let request = #"{"sessionId":"run","executionId":"run","toolCall":\#(call),"options":[\#(choices)]\#(more)}"#
        return Self(id: id, isQuestion: false, request: request, fate: fate)
    }

    static func plan(_ markdown: String) -> Self {
        approval(#"{"toolCallId":"plan","title":"ExitPlanMode","rawInput":{"plan":\#(SessionAsksSample.quoted(markdown))}}"#,
                 options: [deny, once])
    }

    static let deny = #"{"optionId":"deny","name":"Deny","kind":"reject_once"}"#
    static let once = #"{"optionId":"once","name":"Allow once","kind":"allow_once"}"#
    static let chat = #"{"optionId":"chat","name":"Allow for this chat","kind":"allow_always"}"#
    static let project = #"{"optionId":"project","name":"Allow for this project","kind":"allow_always_project"}"#

    var frame: String {
        let name = isQuestion ? "question" : "permission"
        return #"""
        {"type":"AGENT_\#(name.uppercased())_REQUEST","agentId":"claude","chatId":"chat","\#(name)Id":"\#(id)",
         "request":\#(request)}
        """#
    }

    /// Its end. An approval's says nothing about how it ended.
    fileprivate func settled(_ outcome: String) -> String {
        let name = isQuestion ? "question" : "permission"
        return #"{"type":"AGENT_\#(name.uppercased())_SETTLED","chatId":"chat","\#(name)Id":"\#(id)","outcome":"\#(outcome)"}"#
    }
}

// MARK: - What waits on the phone

/// The phone's queue as an earlier launch left it.
nonisolated struct SessionSampleQueue: Sendable {
    /// What became of its first message.
    enum First: Sendable {
        case waits, unanswered
        case refused(String)
        /// The server has it, and this ended its turn: the server's own word.
        case ended(String)
    }

    var messages: [String] = []
    var first = First.waits
    var agent = CloudAgentID.claude
    /// You stopped the turn before them.
    var isStopped = false

    /// The server knows it. A turn that ended belongs to the message in the chat.
    var firstID: String { if case .ended = first { SessionAsksSample.turn } else { SessionAsksSample.waiting } }

    func made(for key: ChatCacheKey, at now: Date) throws -> ChatSendQueue {
        var queue = ChatSendQueue()
        for (index, text) in messages.enumerated() {
            let content = SendContent(text: text)
            let id = index == 0 ? firstID : UUID().uuidString.lowercased()
            let request = CloudPromptRequest(chatId: key.chatID, userMessageId: id, agentId: agent, prompt: content.prompt,
                                             startedAt: SessionAsksSample.milliseconds(now), bubble: content.bubble)
            queue.enqueue(QueuedSend(try CloudPendingSend(request), id: id, text: text, createdAt: now))
        }
        if isStopped {
            queue.requestStop(through: "0", at: now)
            queue.stopped(through: "0")
        }
        guard let head = queue.entries.first?.id else { return queue }
        switch first {
        case .waits: break
        case .unanswered: queue.begin(head)
        case .refused(let reason):
            queue.begin(head)
            queue.settle(head, .refused(reason), at: now)
        case .ended:
            queue.begin(head)
            queue.settle(head, .accepted(try SessionSampleServer.receipt(head, 1, in: key, state: .running)), at: now)
        }
        return queue
    }
}

// MARK: - The server and the workspace

/// Everything outside the phone for one sample: it takes messages, answers and Stops as the frame needs it.
actor SessionSampleServer: ShellTransport {
    /// What becomes of a message.
    enum Post: Sendable {
        case taken, unreachable, updating
    }

    /// What becomes of a Stop.
    enum Stop: Sendable {
        case taken
        /// It never comes to an end.
        case underWay
        /// It took, and the answer was lost.
        case unanswered
        /// The turn was over before, or a newer one runs.
        case finished, newer
    }

    nonisolated static let key = ChatCacheKey(
        workspace: .init(account: .init(environment: "lab", accountID: "11111111-1111-4111-8111-111111111111"),
                         organizationID: "22222222-2222-4222-8222-222222222222",
                         workspaceID: "44444444-4444-4444-8444-444444444444"),
        chatID: "chat")

    /// The account stream's news that the chat's turn is over.
    nonisolated let ends: AsyncStream<Void>
    private let end: AsyncStream<Void>.Continuation
    private let sample: SessionAsksSample
    private var asks: [SessionSampleAsk]
    private var workspace: CloudWorkspaceState
    private var epoch = 0
    private let opened = Date()
    private var cancelledAt: Int?
    private var reads = 0
    private var taken = 1

    init(_ sample: SessionAsksSample) {
        self.sample = sample
        asks = sample.asks
        workspace = sample.workspace
        (ends, end) = AsyncStream<Void>.makeStream()
    }

    private static func read<T: Decodable>(_ json: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }

    // MARK: The workspace and its chat

    func detail(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse {
        let creator = sample.isYours ? key.account.accountID : "99999999-9999-4999-8999-999999999999"
        let lost = sample.lostWork ? #","lostWork":{"restored":"backup","stoppedAt":"2026-12-24T10:00:00.000Z"}"# : ""
        return try Self.read(#"""
        {"workspace":{"id":"\#(key.workspaceID)","organizationId":"\#(key.organizationID)","creatorUserId":"\#(creator)",
         "name":"iOS native redesign","repository":"zeros-labs/zeros","branch":"zeros/working-rows","baseBranch":"main",
         "state":"\#(workspace.rawValue)","createdAt":"2026-12-24T09:00:00.000Z","updatedAt":"2026-12-24T09:00:00.000Z",
         "placement":"cloud","version":2,"viewerRole":"member","readOnly":false,"canManage":true,"canExecute":true,
         "capabilities":{"design":false,"browser":false,"simulators":false,"terminal":true,"files":true,"git":true,
         "agents":["claude","codex"]}\#(lost)}}
        """#)
    }

    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        // A chat without an agent hasn't run yet.
        let ran = sample.agent.isEmpty ? "" : #"""
        "agentId":"\#(sample.agent)","model":"claude-opus-5-6","permissionMode":"\#(sample.mode)",
        """#
        return try Self.read(#"""
        {"result":{"chats":[{"id":"chat","title":"Working rows",\#(ran)
         "historyCache":{"revision":1,"messageCount":\#(sample.history.count)}}],"chatDeletions":[]}}
        """#)
    }

    private func rows(_ bounds: Range<Int>, changesOnly: Bool = false) throws -> String {
        let history = sample.history, newest = history.lastIndex { $0.payload.contains(#""role":"user""#) }
        return try bounds.compactMap { index -> String? in
            if changesOnly, index != newest { return nil }
            let row = history[index], age = row.age + Double(history.count - 1 - index) * 20
            let time = SessionAsksSample.milliseconds(opened.addingTimeInterval(-age))
            var payload = row.payload
            if index == newest, let cancelledAt { payload = try SessionSample.cancelled(payload, at: cancelledAt) }
            return #"""
            {"index":\#(index),"msgId":"\#(index == newest ? SessionAsksSample.turn : "row-\(index)")","kind":"\#(row.kind)",
             "payload":\#(SessionAsksSample.quoted(payload)),"createdAt":\#(time)}
            """#
        }.joined(separator: ",")
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) throws -> CloudHistoryReply<TranscriptRange> {
        guard case let .range(_, from, to) = request else { throw ShellError.missingFixture }
        let count = sample.history.count, range = min(from, count)..<min(to, count)
        return try Self.read(#"""
        {"result":{"revision":\#(cancelledAt == nil ? 1 : 2),"messageCount":\#(count),"fromIndex":\#(range.lowerBound),
         "toIndex":\#(range.upperBound),"rows":[\#(try rows(range))]}}
        """#)
    }

    func since(_ key: ChatCacheKey, revision: Int) throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        let latest = cancelledAt == nil ? 1 : 2
        let changes = revision < latest ? try rows(sample.history.indices, changesOnly: true) : ""
        return try Self.read(#"""
        {"result":{"resync":false,"revision":\#(latest),"fromRevision":\#(revision),"messageCount":\#(sample.history.count),
         "rows":[\#(changes)]}}
        """#)
    }

    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? {
        let claude: String
        if case .refused(CloudSendOutcome.creatorLoginRequired) = sample.queue.first, sample.queue.agent == .claude {
            claude = #""available":false,"defaultModel":null,"models":[]"#
        } else {
            claude = #"""
            "available":true,"defaultModel":"claude-opus-5-6",
            "models":[{"id":"claude-opus-5-6","label":"Opus 5.6","effortLevels":["medium","high"],"defaultEffort":"high"}]
            """#
        }
        let options: CloudAgentOptions = try Self.read(#"""
        {"workspaceId":"\#(key.workspaceID)","defaultPermissionMode":"bypass",
         "permissionModes":[{"id":"bypass","label":"Full access"},{"id":"plan","label":"Plan"}],
         "agents":[{"id":"claude","name":"Claude",\#(claude)},
                   {"id":"cursor","name":"Cursor","available":false,"defaultModel":null,"models":[]}]}
        """#)
        return options
    }

    /// The page has one chat of one workspace, so no list is ever read.
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse {
        throw ShellError.missingFixture
    }

    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing { throw ShellError.missingFixture }

    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse { throw ShellError.missingFixture }

    // MARK: Messages and Stop

    static func receipt(_ id: String, _ sequence: Int, epoch: Int = 0, in key: ChatCacheKey,
                        state: CloudWorkspaceState) throws -> CloudPromptReceipt {
        try read(#"""
        {"workspaceId":"\#(key.workspace.workspaceID)","chatId":"\#(key.chatID)","userMessageId":"\#(id)",
         "sequence":"\#(sequence)","epoch":"\#(epoch)","acceptedAt":"2026-12-24T09:00:00.000Z",
         "workspaceState":"\#(state.rawValue)"}
        """#)
    }

    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        try? await Task.sleep(for: .seconds(1))
        switch sample.posts {
        case .unreachable: return .neverLeft
        case .updating: return .maintenance
        case .taken: break
        }
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: body),
              let receipt = try? Self.receipt(request.userMessageId, taken + 1, epoch: epoch, in: key, state: workspace)
        else { return .lost }
        taken += 1
        return .accepted(receipt)
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        reads += 1
        var state: String?
        switch sample.queue.first {
        case .waits, .refused: break
        // The phone asks by itself first and hears nothing. Asked again, the server has the message.
        case .unanswered:
            guard reads > 1 else { throw URLError(.timedOut) }
            state = #""state":"accepted","cancelRequested":false"#
        case .ended(let cause): state = #""state":"cancelled","cancelRequested":true,"cancelCause":"\#(cause)""#
        }
        switch sample.stops {
        case .underWay: try await Task.sleep(for: .seconds(3600))
        // Whoever reads learns that nothing runs any more.
        case .finished: end.yield()
        case .unanswered where epoch > 0: end.yield()
        case .taken, .unanswered, .newer: break
        }
        var item = ""
        if let state, query.after == "0" {
            let receipt = try JSONEncoder().encode(Self.receipt(sample.queue.firstID, 1, in: key, state: .running))
            item = #"{"receipt":\#(String(decoding: receipt, as: UTF8.self)),"payload":null,\#(state)}"#
        }
        return try Self.read(#"{"epoch":"\#(epoch)","items":[\#(item)],"nextAfter":null,"queueRevision":1}"#)
    }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        try await Task.sleep(for: .seconds(1))
        if case .newer = sample.stops { return .readEpochAndOfferStop }
        epoch += 1
        cancelledAt = SessionSample.time()
        if case .unanswered = sample.stops { throw URLError(.timedOut) }
        end.yield()
        return .epochAdvanced
    }

    // MARK: What the cards' buttons ask for

    func startWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        try await Task.sleep(for: .seconds(1))
        workspace = .running
        return try detail(key)
    }

    func dismissLostWork(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        try await Task.sleep(for: .seconds(1))
        return try detail(key)
    }

    func toolSignIn(_ owner: OrganizationKey, server: String, repositories: [String]) async throws -> URL {
        try await Task.sleep(for: .seconds(1))
        guard let page = URL(string: "https://linear.app/oauth/authorize") else { throw ShellError.missingFixture }
        return page
    }

    // MARK: The socket

    func openBridge(_ key: ChatCacheKey.Workspace) throws -> any BridgeSocket {
        let socket = SessionSampleSocket(self)
        socket.push(#"{"type":"ENGINE_READY","capabilities":[]}"#)
        return socket
    }

    fileprivate func read(_ text: String, from socket: SessionSampleSocket) throws {
        let frame: [String: CloudJSONValue] = try Self.read(text)
        guard let type = frame["type"]?.text, let request = frame["id"]?.text else { return }
        switch type {
        case "AGENT_LOAD_SESSION":
            socket.push(#"{"type":"AGENT_SESSION_LOADED","executionId":"run"}"#)
            for ask in asks { socket.push(ask.frame) }
        case "AGENT_QUESTION_RESPONSE", "AGENT_PERMISSION_RESPONSE":
            let id = (frame["questionId"] ?? frame["permissionId"])?.text
            guard let index = asks.firstIndex(where: { $0.id == id }) else { return }
            let outcome = frame["response"]?.objectValue?["outcome"]?.objectValue?["outcome"]?.text ?? ""
            answered(index, outcome, request: request, on: socket)
        default: break
        }
    }

    private func answered(_ index: Int, _ outcome: String, request: String, on socket: SessionSampleSocket) {
        let ask = asks[index]
        let ended = #"{"type":"AGENT_ERROR","requestId":"\#(request)","code":"session-expired","message":"This has ended."}"#
        switch ask.fate {
        case .taken, .underWay:
            socket.push(#"{"type":"WORKSPACE_RESPONSE","requestId":"\#(request)","result":{"accepted":true}}"#)
            guard case .taken = ask.fate else { return }
            Task {
                try? await Task.sleep(for: .seconds(1))
                asks.removeAll { $0.id == ask.id }
                socket.push(ask.settled(outcome))
            }
        case .lost:
            asks[index].fate = .taken
            socket.close()
        case .elsewhere:
            asks.remove(at: index)
            socket.push(ask.settled("answered"))
            socket.push(ended)
        case .tooLate:
            asks.remove(at: index)
            socket.push(ended)
        }
    }
}

/// The phone's end of the workspace's socket. The server reads what the phone sends and decides what comes back.
nonisolated final class SessionSampleSocket: BridgeSocket {
    private let server: SessionSampleServer
    private let frames: AsyncStream<Data>
    private let feed: AsyncStream<Data>.Continuation

    init(_ server: SessionSampleServer) {
        self.server = server
        (frames, feed) = AsyncStream<Data>.makeStream()
    }

    func push(_ frame: String) { feed.yield(Data(frame.utf8)) }

    func send(_ text: String) async throws { try await server.read(text, from: self) }

    func receive() async throws -> Data {
        for await frame in frames { return frame }
        throw URLError(.networkConnectionLost)
    }

    func close() { feed.finish() }
}

// MARK: - The phone

/// A sample brought to life: the app's own stores and desk over the scripted server, and what the page around the cards
/// keeps, which is the message field and the short notice at the top.
@MainActor @Observable
final class SessionAsksRoom {
    struct Notice: Equatable {
        let id = UUID()
        let text: String
    }

    let sample: SessionAsksSample
    let desk: SessionDesk
    /// When the page opened: the times of its lines count from here.
    let opened = Date()
    /// The words in the field, as the desk reads them.
    var text: String {
        get { desk.words }
        set { desk.store.composer.text = ComposerText(newValue) }
    }
    /// The field has the keyboard.
    var isFocused = false {
        didSet { if isFocused { isFolded = false } }
    }
    /// A small card's button asked for the whole card: your words stay in the field, and the cards are large until you
    /// go on writing.
    private var isFolded = false
    private(set) var files: [PromptAttachment] = []
    private(set) var notice: Notice?
    @ObservationIgnored private var hasBegun = false
    @ObservationIgnored private let server: SessionSampleServer
    @ObservationIgnored private let cache = GRDBChatCache.inMemory()

    init(_ sample: SessionAsksSample) {
        self.sample = sample
        let server = SessionSampleServer(sample), key = SessionSampleServer.key
        self.server = server
        let owner = OrganizationKey(account: key.workspace.account, organizationID: key.workspace.organizationID)
        let workspaces = WorkspaceStore(owner: owner, transport: server, now: Date.init)
        let store = ChatStore(key: key, cache: cache, transport: server, metadata: { workspaces.session($0) })
        // Settings of its own, so that nothing put away here is put away in the app.
        let settings = UserDefaults(suiteName: "asks-lab") ?? .standard
        settings.removePersistentDomain(forName: "asks-lab")
        desk = SessionDesk(store: store, workspaces: workspaces, requests: server, settings: settings)
        desk.hooks.say = { [weak self] in self?.say($0) }
        desk.hooks.restore = { [weak self] in self?.fill($0, $1) }
        desk.hooks.clear = { [weak self] in self?.fill("") }
        desk.hooks.edit = { [weak self] request in
            self?.fill(request.prompt.lazy.compactMap { if case .text(let words, _) = $0 { words } else { nil } }.first ?? "")
            self?.isFocused = true
        }
        desk.hooks.newChat = { [weak self] content, _, done in self?.say(content.text); done() }
        desk.hooks.open = { [weak self] in self?.say($0.absoluteString) }
        desk.hooks.fold = { [weak self] in
            self?.isFolded = true
            self?.isFocused = false
        }
    }

    private var sender: ChatSender { desk.sender }

    // MARK: The chat

    /// The chat's lines as they are now. What the agent does stands there only while it does it.
    var lines: [SessionAsksSample.Line] {
        var lines = sample.lines.filter { line in
            if case .working = line { desk.front == nil && sender.atWork } else { true }
        }
        if let since = desk.reconnecting {
            lines.append(.working("Reconnecting the agent…", for: opened.timeIntervalSince(since)))
        }
        if sender.queue.stops?.isEmpty == false { lines.append(.stopped(.byYou)) }
        return lines
    }

    var isStopping: Bool { sender.stop == .stopping }

    // MARK: The field

    var isEditing: Bool { sender.editing != nil }
    var hasContent: Bool { !text.isEmpty || !files.isEmpty }
    /// A full queue takes no further message, but still a change of one and an answer to the card.
    var canSend: Bool { hasContent && (isEditing || desk.takesWords || !sender.queue.isFull) }

    /// The cards are small then.
    var isWriting: Bool { isFocused || (hasContent && !isFolded) }

    private func fill(_ words: String, _ attachments: [PromptAttachment] = []) {
        text = words
        files = attachments
    }

    func send() {
        let content = SendContent(text: text, attachments: files)
        if let id = sender.editing {
            Task {
                try? await sender.change(id, to: content)
                fill("")
            }
        } else if desk.take(text, files: files.isEmpty ? nil : SendContent(text: "", attachments: files)) {
            fill("")
        } else {
            post(content)
        }
    }

    private func post(_ content: SendContent) {
        Task {
            do {
                try await sender.send(content, options: SendOptions(continuing: desk.store.metadata))
                fill("")
            } catch SendError.notSaved {
                // The phone has room again as soon as you try once more.
                desk.couldNotSave { [weak self] in
                    guard let self else { return }
                    Task {
                        try? await self.cache.activate(self.desk.key.account)
                        self.post(content)
                    }
                }
            } catch {
                // A second tap while the first one is still being saved.
            }
        }
    }

    func stopEditing() {
        fill("")
        Task { await sender.stopEditing() }
    }

    func say(_ text: String) {
        let said = Notice(text: text)
        notice = said
        Task {
            try? await Task.sleep(for: SessionNotice.duration(.seconds(6)))
            if notice == said { notice = nil }
        }
    }

    // MARK: Its start

    /// Reads the workspace and the chat as the app does, brings about what the frame shows, and follows the turn until the
    /// page goes.
    func begin() async throws {
        guard !hasBegun else { return }
        hasBegun = true
        let store = desk.store, key = store.key
        await desk.workspaces.openWorkspace(key.workspace)
        await desk.workspaces.loadAgentOptions(key.workspace)
        try await cache.save(sample.queue.made(for: key, at: Date()), for: key)
        await store.open()
        // Before the queue is read: with a turn at work nothing of it goes out.
        sender.live = sample.live
        sender.lastLive = sample.live ?? sample.lastLive
        await sender.load()
        if sample.isFull { try await cache.purge(key.workspace.account) }
        fill(sample.words, sample.hasPicture ? [Self.picture] : [])
        isFocused = sample.writes
        try await start()
        for await _ in server.ends {
            sender.live = nil
            sender.lastLive = nil
            await store.open()
        }
    }

    private func start() async throws {
        switch sample.start {
        case .nothing: break
        case .page(let page):
            guard case .question(let question) = try await asked() else { return }
            var draft = desk.draft(for: question)
            draft.page = page
            desk.keep(draft, for: question)
        case .allow:
            guard case .approval(let approval) = try await asked(), let once = approval.allowOnce else { return }
            desk.choose(.option(once), for: approval)
        case .send(let words):
            // Only a message that can't be saved stays in the field.
            if sample.isFull { text = words }
            post(SendContent(text: words))
        case .stop: desk.stop()
        case .edit(let index):
            desk.act(.edit(desk.messages[index].id))
            text = sample.words
        }
    }

    /// The first ask, once it has come over the socket.
    private func asked() async throws -> SessionDesk.Front {
        while true {
            if let front = desk.front { return front }
            try await Task.sleep(for: .milliseconds(50))
        }
    }

    /// The smallest picture there is.
    static let picture = PromptAttachment(id: "picture", name: "Loader.png", content: .image(Data(base64Encoded: """
        iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==
        """) ?? Data(), mimeType: "image/png"))
}

// MARK: - The frames

nonisolated extension SessionAsksSample {
    /// The sample for the word behind `-asks-lab`: "45" is Session 45 of the board, "composer-82" is Composer 82.
    static func named(_ name: String) -> SessionAsksSample? {
        questions(name) ?? approvals(name) ?? plans(name) ?? sending(name) ?? stopping(name) ?? errors(name) ?? writing(name)
    }

    // MARK: Chats that several frames share

    private static let ask = "use the run stream loader for working rows, and match the timing of the Mac"
    private static let moved = "The rows are moved. I’m checking them with the iPhone tests now."
    private static let choice: [Line] = [
        .yours(ask), .step("Explored 4 files"),
        .agent("Two loaders exist on iPhone. Before I change every row, one choice is yours."),
    ]
    private static let merge: [Line] = [
        .yours("merge it when the dry run is clean"), .step("Ran 2 commands"),
        .agent("Both dry runs are clean. The pull request is ready and locked to its newest commit."),
        .working("Merging the pull request", for: 3),
    ]
    private static let planning: [Line] = [
        .yours("plan the change before you touch the code"), .step("Switched to Plan"), .step("Explored 6 files"),
        .agent("Here is how I would do it. Nothing changes until you approve."),
    ]
    private static let done: [Line] = [
        .yours("how does the run stream loader work on iOS?"), .step("Explored 4 files"),
        .agent("It draws the same pattern as the Mac, with the same timing. The rows on Home still use the agent mark."),
    ]
    private static let working: [Line] = [
        .yours(ask), .step("Edited 2 files"), .agent(moved), .working("Running the iPhone tests", for: 62),
    ]
    private static let worked: [Line] = [.yours(ask), .step("Edited 2 files, ran 1 command"), .agent(moved)]
    private static let queued = ["also update the gallery", "then open a pull request",
                                 "and write one line for the release notes"]

    // MARK: Questions

    private static let loader = SessionSampleAsk.Item(
        id: "loader", prompt: "Which loader should a working row show?",
        options: [.init("Run stream (Recommended)", "The same as on the Mac"), .init("Agent mark", "As it is today"),
                  .init("No mark, only the word", "The quietest one")],
        defaultOptionIds: ["Run stream (Recommended)"])
    private static let motion = SessionSampleAsk.Item(
        id: "motion", prompt: "What happens with Reduce Motion?",
        options: [.init("The mark rests (Recommended)", "As on the Mac"), .init("Show no mark at all")],
        defaultOptionIds: ["The mark rests (Recommended)"])
    private static let pictures = SessionSampleAsk.Item(
        id: "pictures", prompt: "Should I also update the test pictures?",
        options: [.init("Yes, record them again (Recommended)", "Takes about 4 minutes"), .init("No, leave them")])

    private static func asking(_ lines: [Line], _ asks: SessionSampleAsk..., start: Start = .nothing) -> SessionAsksSample {
        SessionAsksSample(lines: lines, asks: asks, live: .waiting, start: start)
    }

    private static func questions(_ name: String) -> SessionAsksSample? {
        switch name {
        case "45": return asking(choice, .question(loader))
        case "46":
            let places = SessionSampleAsk.Item(
                prompt: "Where should I change it?", multiSelect: true,
                options: ["Row on Home", "Row in Search", "Chat title", "Pull to refresh", "First load"].map { .init($0) },
                defaultOptionIds: ["Row on Home", "Row in Search", "Pull to refresh"])
            return asking([.yours(ask), .step("Explored 9 files"), .agent("The loader is used in five places.")],
                          .question(places))
        case "47":
            var sample = asking(choice, .question(loader))
            sample.words = "Run stream, but keep the agent mark in the chat title"
            sample.writes = true
            return sample
        case "48": return asking(choice, .question(loader, motion, pictures), start: .page(1))
        case "49":
            return asking([.yours("publish the test build"), .step("Ran 1 command"),
                           .agent("The upload needs a key that isn’t in this workspace.")],
                          .question(.init(prompt: "Enter the key for the test server", secret: true)))
        case "50":
            let title = SessionSampleAsk.Item(id: "title", prompt: "Title", defaultFreeText: "Old loader in Search",
                                              mcpField: .init(label: "Title"))
            let team = SessionSampleAsk.Item(id: "team", prompt: "Team", allowOther: false,
                                             options: [.init("iPhone"), .init("Mac"), .init("Cloud")],
                                             defaultOptionIds: ["iPhone"], mcpField: .init(label: "Team"))
            let note = SessionSampleAsk.Item(id: "note", prompt: "Note", options: [.init("Skip", id: "__zeros_omit__")],
                                             mcpField: .init(label: "Note"))
            return asking(issue + [.agent("One place is left. I’ll open an issue for it.")],
                          .question(title, team, note, form: .init(
                              server: "Linear", message: "Linear asks for the details of the issue"), declines: true))
        case "51": return asking(choice, .question(pictures, seconds: 42))
        // An approval that comes as a question: only a question's end says that someone else answered it.
        case "65":
            let faster = SessionSampleAsk.Item(prompt: "Merge pull request #1598 into main?", allowOther: false,
                                               options: [.init("Allow once")], presentation: "one_click_approval")
            return asking(merge, .question(faster, declines: true, fate: .elsewhere))
        case "67":
            return SessionAsksSample(lines: [
                .yours(ask), .step("Explored 4 files"), .agent("Before I change every row, two choices are yours."),
                .answered(answers),
                .agent("Then I’ll use the Run stream everywhere and let it rest with Reduce Motion."),
                .working("Editing ActivityLead.swift", for: 14),
            ], live: .working)
        default: return nil
        }
    }

    private static let issue: [Line] = [.yours("write an issue for the rest")]

    /// Read out of the row that the history keeps of a question.
    private static let answers = SessionAnsweredQuestion.all(
        in: (try? JSONDecoder().decode([String: CloudJSONValue].self, from: Data(#"""
    {"rawInput":{"questions":[{"question":"Which loader should a working row show?"},
                              {"question":"What happens with Reduce Motion?"}]},
     "rawOutput":{"zerosQuestion":{"outcome":"answered","answers":[
      {"prompt":"Which loader should a working row show?","value":"Run stream (Recommended)"},
      {"prompt":"What happens with Reduce Motion?","value":"The mark rests (Recommended)"}]}}}
    """#.utf8))) ?? [:])

    // MARK: Approvals

    private static let merging = #"""
    {"toolCallId":"merge","title":"Bash","kind":"execute","rawInput":{"command":"pnpm agent:merge 1598",
     "description":"It merges pull request #1598 into main."}}
    """#
    private static let testing = #"""
    {"toolCallId":"test","title":"Bash","kind":"execute","rawInput":{"command":"pnpm test:ios","availableDecisions":["accept",
     {"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["pnpm","test:ios"]}}]}}
    """#

    private static let rebasing = #"""
    {"toolCallId":"rebase","title":"Bash","kind":"execute","rawInput":{
     "command":"git fetch origin main && git rebase origin/main && pnpm install --frozen-lockfile && pnpm test:ios",
     "description":"It puts the change on the newest main and tests it again."}}
    """#

    private static func approvals(_ name: String) -> SessionAsksSample? {
        switch name {
        case "52": return asking(merge, .approval(merging))
        case "53":
            let project = #"{"optionId":"project","name":"Allow for this workspace: pnpm test:ios *","kind":"allow_always_project"}"#
            let rule = #"{"optionId":"acceptWithExecpolicyAmendment:1","name":"Always allow this command","kind":"allow_always"}"#
            return asking([.yours(ask), .step("Edited 2 files"),
                           .agent("The change is in. I’ll check it with the iPhone tests.")],
                          .approval(testing, options: [SessionSampleAsk.deny, SessionSampleAsk.once, SessionSampleAsk.chat,
                                                       project, rule]))
        case "54":
            var sample = asking([.yours(ask), .step("Explored 4 files"), .agent("This is what I would change:")],
                                .approval(#"{"toolCallId":"edit","title":"Apply patch","kind":"edit","rawInput":{}}"#))
            sample.rows = [Row(kind: "tool", payload: changes)]
            return sample
        case "55":
            let call = #"""
            {"toolCallId":"issue","title":"create_issue","kind":"other","rawInput":{
             "title":"Old loader in Search","team":"iPhone",
             "text":"The row in Search still uses the old loader. Use the same view as Home."}}
            """#
            return asking(issue + [.agent("One place is left. I’ll open an issue for it.")],
                          .approval(call, more: #","mcpTool":{"server":"Linear","tool":"create_issue"}"#))
        case "56":
            let page = SessionSampleAsk.Item(prompt: "Linear needs you to sign in", allowOther: false,
                                             options: [.init("Open", page: "https://linear.app/oauth/authorize")])
            return asking(issue + [.agent("Linear isn’t connected in this workspace yet.")],
                          .question(page, form: .init(server: "Linear"), declines: true))
        case "57":
            let call = #"""
            {"toolCallId":"folder","title":"Bash","kind":"execute","rawInput":{"cwd":"/home/user/zeros-labs/zeros",
             "codexWriteAccessPath":"/home/user/Library/Developer/Xcode","reason":"The tests keep their result there."}}
            """#
            return asking([.yours(ask), .step("Edited 2 files"),
                           .agent("The tests need a folder outside this workspace for their results.")],
                          .approval(call, options: [SessionSampleAsk.deny, SessionSampleAsk.once]))
        case "62": return asking(merge, .approval(merging), .approval(testing, id: "second"))
        case "62-long": return asking(merge, .approval(merging), .approval(rebasing, id: "second"))
        case "63": return asking(merge, .approval(merging, fate: .underWay), start: .allow)
        case "64": return asking(merge, .approval(merging, fate: .lost), start: .allow)
        case "65-late": return asking(merge, .approval(merging, fate: .tooLate))
        case "66":
            let more = #","title":"Do you want to open this app?","text":"Simulator","requiresExplicitApproval":true"#
            return asking([.yours("show it in the simulator"), .agent("The agent asks for an app on your computer.")],
                          .approval(#"{"toolCallId":"app","title":"computer_use","rawInput":{}}"#,
                                    options: [SessionSampleAsk.chat], more: more))
        default: return nil
        }
    }

    /// The row of the call that changes three files: Codex puts the lines only there.
    private static var changes: String {
        let lead = ["@@ -58,5 +58,9 @@", " seed: seed, working: on,", "-style: waiting ? .stream : .agent,", "+style: on ? .stream : .agent,",
                    " since: since,", "-side: 20", "+side: side,", "+pace: pace", " )", "+.accessibilityHidden(true)",
                    "+.padding(.trailing, 2)", "+.animation(nil, value: on)"].joined(separator: "\n")
        let glyph = patch((1...4).map { "case .agent\($0): 0" }, (1...9).map { "case .stream\($0): \($0 * 120)" },
                          after: "switch frame {", at: 112)
        let vectors = patch((1...96).map { #"{"at": \#($0 * 125), "tiles": [0, 2]},"# },
                            (1...120).map { #"{"at": \#($0 * 100), "tiles": [0, 1, 3]},"# },
                            after: #""frames": ["#, at: 4)
        let files = [("App/Design/ActivityLead.swift", lead), ("App/Design/PuzzleGlyph.swift", glyph),
                     ("AppTests/puzzle-vectors.json", vectors)]
        let list = files.map { #"{"path":\#(quoted($0.0)),"kind":{"type":"update"},"diff":\#(quoted($0.1))}"# }
        return #"""
        {"kind":"tool","toolCallId":"edit","title":"Apply patch","toolKind":"edit","status":"pending",
         "rawInput":{"changes":[\#(list.joined(separator: ","))]}}
        """#
    }

    private static func patch(_ gone: [String], _ new: [String], after context: String, at line: Int) -> String {
        let head = ["@@ -\(line),\(gone.count + 1) +\(line),\(new.count + 1) @@", " " + context]
        return (head + gone.map { "-" + $0 } + new.map { "+" + $0 }).joined(separator: "\n")
    }

    // MARK: Plans

    /// The plan with its steps in short for the card, and as its page writes them. The two frames differ in the words.
    private static let short = markdown(["Use the Run stream for working rows", "Take the timing from the Mac’s list",
                                         "Record the test pictures again", "Update the gallery and its test"])
    private static let long = markdown(["Change `ActivityLead.swift` so that a working row asks for the Run stream.",
                                        "Take the timing from the Mac’s list in `PuzzleGlyph.swift`",
                                        "Record the test pictures again.",
                                        "Update the gallery and its test."])

    private static func markdown(_ steps: [String], title: String = "One loader for working rows") -> String {
        """
        # \(title)

        Working rows use the agent mark today. The Mac uses the Run stream. After this change both look and move the same.

        ## Steps

        \(steps.enumerated().map { "\($0 + 1). \($1)" }.joined(separator: "\n"))

        ## What I won’t touch

        The chat title and the pull to refresh keep their own sizes.

        ## How I check it

        The iPhone tests on both sizes, and one film of a working row.
        """
    }

    private static func plans(_ name: String) -> SessionAsksSample? {
        var sample = asking(planning, .plan(name == "59" ? long : short))
        sample.mode = "plan"
        switch name {
        case "58", "59": return sample
        case "60":
            sample.words = "good, but do the pull to refresh in the same go"
            sample.writes = true
            return sample
        case "61":
            let pull = markdown(["Change the pull to refresh as well."], title: "One loader for working rows and the pull")
            return SessionAsksSample(lines: [
                .yours("plan the change before you touch the code"), .step("Explored 6 files"), .plan(long, approved: false),
                .yours("do the pull to refresh in the same go"), .step("Explored 2 files"),
                .plan(pull, approved: true),
                .step("Switched to Full access"), .working("Editing ActivityLead.swift", for: 18),
            ], live: .working)
        default: return nil
        }
    }

    // MARK: Sending and the queue

    private static func waiting(_ messages: [String], first: SessionSampleQueue.First = .waits) -> SessionAsksSample {
        SessionAsksSample(lines: done, queue: SessionSampleQueue(messages: messages, first: first))
    }

    private static func behindTurn(_ messages: [String]) -> SessionAsksSample {
        SessionAsksSample(lines: working, queue: SessionSampleQueue(messages: messages), live: .working)
    }

    private static func sending(_ name: String) -> SessionAsksSample? {
        switch name {
        case "86": return SessionAsksSample(lines: done, start: .send(ask))
        case "87": return SessionAsksSample(lines: done, workspace: .starting, start: .send(ask))
        case "88": return SessionAsksSample(title: "New workspace", workspace: .creating, start: .send(ask))
        case "89": return SessionAsksSample(lines: done, posts: .unreachable, start: .send(ask), pill: "Offline")
        case "90": return behindTurn(Array(queued.prefix(1)))
        case "91", "92", "94": return behindTurn(queued)
        case "93":
            var sample = behindTurn(queued)
            sample.start = .edit(1)
            sample.words = "then open a pull request as a draft"
            return sample
        case "95": return waiting([ask], first: .unanswered)
        case "96": return waiting([ask], first: .refused("http_400"))
        case "97":
            var sample = waiting([ask], first: .refused("agent_credentials_unavailable"))
            sample.agent = ""
            sample.queue.agent = .cursor
            return sample
        case "98":
            var sample = behindTurn((0..<ChatSendQueue.limit).map { queued[$0 % queued.count] })
            sample.words = "and check the dark icons"
            sample.writes = true
            return sample
        case "99": return SessionAsksSample(lines: done, posts: .updating, start: .send(ask), pill: "Zeros is being updated")
        case "125":
            var sample = waiting([ask], first: .refused(ChatSendQueue.startFailed))
            sample.workspace = .stopped
            return sample
        case "147":
            return SessionAsksSample(lines: done, isFull: true,
                                     start: .send("use the run stream for working rows, and match the timing"), writes: true)
        case "148":
            var sample = waiting([ask], first: .refused(CloudSendOutcome.creatorLoginRequired))
            sample.isYours = false
            return sample
        default: return nil
        }
    }

    // MARK: Stopping

    private static func stopping(_ name: String) -> SessionAsksSample? {
        switch name {
        case "100": return SessionAsksSample(lines: working, live: .working, words: "also update the gallery", writes: true)
        case "101": return SessionAsksSample(lines: working, live: .working, stops: .underWay, start: .stop)
        case "102": return SessionAsksSample(lines: worked + [.stopped(.byYou)])
        case "103":
            return SessionAsksSample(lines: worked + [.stopped(.byYou)],
                                     queue: SessionSampleQueue(messages: Array(queued.prefix(2)), isStopped: true))
        case "104": return SessionAsksSample(lines: worked + [.stopped(.elsewhere)])
        case "105":
            return SessionAsksSample(lines: [
                .yours(ask), .step("Edited 2 files, ran 1 command"),
                .agent("Working rows now use the Run stream, with the timing of the Mac. The tests pass on both sizes."),
            ], lastLive: .working, stops: .finished)
        case "106": return SessionAsksSample(lines: worked, live: .working, stops: .unanswered, start: .stop)
        case "107":
            return SessionAsksSample(
                lines: worked + [.stopped(.byYou), .theirs("go on with search"), .working("Thinking", for: 3)],
                live: .working, stops: .newer)
        default: return nil
        }
    }

    // MARK: What went wrong

    private static func failed(_ reason: String = "error", status: String = "failed", kind: String? = nil, more: String = "",
                               lines: [Line] = worked) -> SessionAsksSample {
        let notice = kind.map { kind in
            Row(kind: "error_notice", payload: #"""
            {"kind":"error_notice","severity":"error","message":"The turn failed.","recoverable":false,
             "turnFailure":{"turnId":"\#(turn)","kind":"\#(kind)"}\#(more)}
            """#)
        }
        let summary = #"""
        {"agentId":"claude","status":"\#(status)","stopReason":"\#(reason)","run":{"model":"claude-opus-5-6","effort":"high"}}
        """#
        return SessionAsksSample(lines: lines, rows: notice.map { [$0] } ?? [], summary: summary)
    }

    /// The next time that a clock shows 4:00 PM.
    private static var fourOClock: Int {
        let now = Date()
        let time = Calendar.current.nextDate(after: now, matching: DateComponents(hour: 16, minute: 0), matchingPolicy: .nextTime)
        return milliseconds(time ?? now.addingTimeInterval(3600))
    }

    private static func errors(_ name: String) -> SessionAsksSample? {
        switch name {
        case "116": return failed(kind: "protocol-error")
        case "117": return failed(kind: "rate-limited", more: #","retryAt":\#(fourOClock)"#)
        case "119": return failed(kind: "auth-required")
        case "120": return failed(kind: "model-unavailable")
        case "121": return failed("prompt_too_long")
        case "122":
            return failed("max_tokens", status: "completed", lines: [
                .yours(ask), .step("Edited 2 files, ran 1 command"), .agent("The rows are moved and the tests pass."),
                .agent("The three places that are left are the pull to refresh, the first load and the row in"),
            ])
        case "123", "124":
            let cause = name == "123" ? "idle_stop" : "worker_silent"
            return SessionAsksSample(lines: worked, summary: #"{"agentId":"claude","status":"cancelled"}"#,
                                     queue: SessionSampleQueue(messages: [ask], first: .ended(cause)))
        case "126":
            let note = Row(kind: "error_notice", payload: #"""
            {"kind":"error_notice","severity":"warning","code":"mcp-tool-call",
             "message":"Linear needs sign-in. Connect the server to continue.","recoverable":true,
             "cloud":{"source":"mcp","reason":"sign-in-required","serverId":"33333333-3333-4333-8333-333333333333"}}
            """#)
            return SessionAsksSample(lines: issue + [
                .step("Explored 3 files"), .agent("One place is left. I’ll write the text of the issue while you sign in."),
                .working("Writing", for: 14),
            ], rows: [note], live: .working)
        case "127": return SessionAsksSample(lines: done, pill: SessionTrouble.cloudOff, isClosed: true)
        case "128": return SessionAsksSample(lines: worked, lostWork: true)
        case "149":
            let note = Row(kind: "error_notice", payload: #"""
            {"kind":"error_notice","severity":"warning","code":"api_retry","message":"The connection broke.","recoverable":true}
            """#, age: 6)
            return SessionAsksSample(lines: worked, rows: [note], live: .working)
        default: return nil
        }
    }

    // MARK: While you write

    private static func writing(_ name: String) -> SessionAsksSample? {
        let shorter = "use the run stream loader for working rows"
        switch name {
        case "composer-82":
            return SessionAsksSample(lines: [.yours(shorter)] + working.dropFirst(),
                                     queue: SessionSampleQueue(messages: Array(queued.prefix(2))),
                                     live: .working, words: "and check the dark icons", writes: true)
        case "composer-83": return questions("47")
        case "composer-84":
            var sample = asking([.yours("open a pull request when the tests pass"), .step("Ran 2 commands"),
                                 .agent("The tests pass. I would merge it now.")], .approval(merging))
            sample.words = "and tell me what changed"
            sample.writes = true
            return sample
        case "composer-85":
            return SessionAsksSample(lines: [.yours(shorter), .working("Thinking", for: 4)], live: .working, isSettingUp: true)
        case "composer-86":
            var sample = asking(choice, .question(loader))
            sample.queue.messages = Array(queued.prefix(2))
            sample.writes = true
            return sample
        case "composer-87":
            var sample = asking(choice, .question(loader))
            sample.words = "like here"
            sample.writes = true
            sample.hasPicture = true
            return sample
        default: return nil
        }
    }
}
#endif
