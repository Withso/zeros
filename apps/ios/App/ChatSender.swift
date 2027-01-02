import Foundation
import Network
import Observation
import ZerosCore

/// What a new message runs with. Without the workspace's agent list it continues the chat's own agent and model.
nonisolated struct SendOptions: Equatable, Sendable {
    var agent: CloudAgentID
    var model: String?
    var effort: String?
    var speed: CloudPromptSpeed?
    var permissionMode: CloudPromptPermissionMode?
    /// An answer to a plan the workspace set aside; such a message names no model, effort or mode.
    var planReview: CloudPromptPlanReview?
    /// A tap can fix the absence of context too. Other callers take the next preamble as before.
    enum Preamble: Equatable, Sendable { case current, fixed(SessionSideChat.Preamble?) }
    var preamble: Preamble = .current

    func carried(_ current: SessionSideChat.Preamble?) -> SessionSideChat.Preamble? {
        if case .fixed(let words) = preamble { return words }
        return current
    }

    init(agent: CloudAgentID = .claude, model: String? = nil, effort: String? = nil, speed: CloudPromptSpeed? = nil,
         permissionMode: CloudPromptPermissionMode? = nil, planReview: CloudPromptPlanReview? = nil) {
        self.agent = agent
        self.model = model
        self.effort = effort
        self.speed = speed
        self.permissionMode = permissionMode
        self.planReview = planReview
    }

    /// The answer to a parked plan, as the Mac sends it: Claude, one text part, nothing else chosen.
    static func plan(_ id: String, _ decision: CloudPromptPlanDecision) -> SendOptions {
        SendOptions(agent: .claude, planReview: CloudPromptPlanReview(id: id, decision: decision))
    }

    /// A choice from the workspace's agent options. Nil for an agent this version can't send; an unknown mode is left out.
    init?(_ choice: AgentChoice) {
        guard let agent = CloudAgentID(rawValue: choice.agent) else { return nil }
        self.init(agent: agent, model: choice.model.isEmpty ? nil : choice.model, effort: choice.effort, speed: choice.speed,
                  permissionMode: CloudPromptPermissionMode(rawValue: choice.permissionMode))
    }

    /// The agent, model and effort the chat last ran with, from its saved summary.
    init(continuing chat: CloudChatSummary?) {
        func text(_ key: String) -> String? {
            guard case .string(let value) = chat?.fields[key], !value.isEmpty else { return nil }
            return value
        }
        self.init(agent: text("agentId").flatMap(CloudAgentID.init(rawValue:)) ?? .claude, model: text("model"),
                  effort: text("effort"))
    }
}

/// A message as it is sent: the parts the agent reads, what the chat shows for them, and the words and names the queue
/// shows while it waits.
nonisolated struct SendContent: Sendable {
    var text: String
    var prompt: [CloudPromptContent]
    var bubble: CloudPromptBubble?
    var names: [String]
    private var sideChatBreaks: [Int]?

    init(text: String, prompt: [CloudPromptContent], bubble: CloudPromptBubble?, names: [String] = []) {
        self.text = text
        self.prompt = prompt
        self.bubble = bubble
        self.names = names
    }

    init(text: String, attachments: [PromptAttachment] = []) {
        self.init(sent: text.trimmingCharacters(in: .whitespacesAndNewlines), attachments: attachments)
    }

    /// Keep sent words intact. For a photo without a caption the last newline belongs to the continuation itself.
    init(sent words: String, attachments: [PromptAttachment]) {
        self.init(text: words, prompt: PromptAttachment.prompt(text: words, attachments: attachments),
                  bubble: PromptAttachment.bubble(text: words, attachments: attachments), names: attachments.map(\.name))
    }

    var isEmpty: Bool { prompt.isEmpty || (names.isEmpty && prompt.count == 1 && text.isEmpty) }

    /// The agent gets the same parts. Keep the words for later retries, but leave the segments that draw them
    /// on the original bubble.
    func retried(shown: String) -> SendContent {
        let label = CloudPromptBubble(retryText: bubble?.retryText ?? text, displayText: shown,
                                      autoAction: bubble?.autoAction, attachments: bubble?.attachments)
        var next = self
        next.text = shown
        next.bubble = label
        return next
    }

    /// The same message with `preamble` before its words, and only `shown` in the chat.
    func continued(_ preamble: String, shown: String) -> SendContent {
        var parts = prompt, words = preamble + (bubble?.retryText ?? text)
        if parts.count > names.count, case let .text(first, annotations)? = parts.first {
            words = first.hasPrefix(preamble) ? first : preamble + first
            parts[0] = .text(text: words, annotations: annotations)
        } else {
            parts.insert(.text(text: words, annotations: nil), at: 0)
        }
        var next = self
        next.text = shown
        next.prompt = parts
        next.bubble = CloudPromptBubble(retryText: words, displayText: shown, attachments: bubble?.attachments)
        return next
    }

    func carryingHistory(from turn: ChatSendQueue.TurnEnd) -> Self {
        var next = self
        next.sideChatBreaks = turn.sideChatBreaks
        return next
    }

    /// A new turn can already contain the history, with Continue in front of it. Replace only that history.
    func fitting(_ side: SessionSideChat.Preamble?, encode: (SendContent) throws -> CloudPendingSend)
        throws -> (CloudPendingSend, [Int]?) {
        do {
            if let side {
                return try side.fitting { prefix in
                    try encode(prefix.map { continued($0, shown: text) } ?? self)
                }
            }
            guard let breaks = sideChatBreaks, case .text(let first, let annotations)? = prompt.first else {
                return (try encode(self), nil)
            }
            let lead = first.hasPrefix(ChatSender.continuation) ? ChatSender.continuation : ""
            let original = String(first.dropFirst(lead.count))
            guard let prefix = SessionSideChat.prefix(of: original, breaks: breaks) else { return (try encode(self), nil) }
            let words = original.dropFirst(prefix.count)
            return try SessionSideChat.Preamble.saved(prefix, breaks: breaks).fitting { shorter in
                let retry = lead + (shorter ?? "") + words
                var message = self
                message.prompt[0] = .text(text: retry, annotations: annotations)
                message.bubble = CloudPromptBubble(retryText: retry, displayText: bubble?.displayText ?? text,
                                                   attachments: bubble?.attachments)
                return try encode(message)
            }
        } catch CloudPromptValidationError.tooLarge { throw SendError.tooLarge }
    }
}

nonisolated extension CloudPromptRequest {
    /// What goes unseen before the words of a side chat's first message.
    func preamble(_ breaks: [Int]?) -> String? {
        guard case .text(let text, _)? = prompt.first else { return nil }
        return SessionSideChat.prefix(of: text, breaks: breaks)
    }

    /// The message as the field shows it.
    func withoutPreamble(_ breaks: [Int]?) -> CloudPromptRequest {
        guard let preamble = preamble(breaks), case .text(let text, let annotations)? = prompt.first else { return self }
        let words = String(text.dropFirst(preamble.count))
        let parts = (words.isEmpty ? [] : [CloudPromptContent.text(text: words, annotations: annotations)]) + prompt.dropFirst()
        return CloudPromptRequest(chatId: chatId, userMessageId: userMessageId, agentId: agentId, model: model, effort: effort, speed: speed,
                                  mode: mode, permissionMode: permissionMode, planReview: planReview, prompt: parts,
                                  startedAt: startedAt,
                                  bubble: CloudPromptBubble(retryText: words, displayText: words, attachments: bubble?.attachments))
    }
}

nonisolated enum SendError: Error, Equatable {
    case empty, notSaved, missingAttachment, diskFull
    /// The message and its attachments are over the server's request limit.
    case tooLarge
    /// The message left the queue, or was sent, while it was being changed.
    case gone
    /// A message is still being saved; a second tap meanwhile would queue it twice.
    case inProgress
}

/// One chat's messages on their way from this phone. Every change is saved before anything is posted, so a relaunch
/// or a lost signal never loses a message or sends it twice.
@MainActor @Observable
final class ChatSender {
    enum StopState: Equatable {
        case idle, stopping
        /// The Stop never left: tapping Stop again is safe.
        case failed
        /// Neither history nor receipts could identify the turn. Check only reads again.
        case lookupFailed
        /// The Stop got no answer. Check reads; it never stops again by itself.
        case unconfirmed(throughEpoch: String)
    }

    /// One quiet line under the chat after a Stop that ended nothing here, as on the Send board.
    enum StopNote: Equatable {
        /// The turn ended by itself before the Stop: nothing was cancelled.
        case alreadyFinished
        case notSent
        /// Another device stopped the chat first, and a turn that started after that is running: this Stop doesn't
        /// reach forward to it.
        case newerTurn
    }

    let key: ChatCacheKey
    private(set) var queue = ChatSendQueue()
    /// The chat summary can lag behind a delivered message. Keep just the settings
    /// so reading them does not decode attachments on every field or usage update.
    struct DeliveredChoice: Decodable {
        let userMessageId: String
        let agentId: String
        let model: String?
        let speed: CloudPromptSpeed?
    }
    @ObservationIgnored private var cachedChoice: DeliveredChoice?
    var deliveredChoice: DeliveredChoice? {
        guard let sent = queue.delivered, let body = sent.body else { return nil }
        if cachedChoice?.userMessageId != sent.id {
            cachedChoice = try? JSONDecoder().decode(DeliveredChoice.self, from: body)
        }
        return cachedChoice
    }

    @ObservationIgnored var editHistory: SessionEditHistory?
    @ObservationIgnored private(set) var lastSequence: Int64?

    func sawSequence(_ value: String?) {
        guard let value, let sequence = Int64(value), sequence > (lastSequence ?? -1) else { return }
        lastSequence = sequence
    }

    /// Before the first server summary arrives, the first queued message already has the chat's agent.
    private(set) var firstAgent: CloudAgentID?
    @ObservationIgnored var resumeUpload: @MainActor (WaitingUpload) async -> Void = { _ in }
    private(set) var loaded = false
    private(set) var stop = StopState.idle
    private(set) var stopGeneration = 0
    private(set) var sendTaps = 0
    private(set) var receiptChanges = 0
    @ObservationIgnored var mayDispatch: @MainActor () -> Bool = { true }
    @ObservationIgnored var finishFirstUpload: @MainActor (WaitingUpload) async -> Bool = { _ in false }
    @ObservationIgnored private var awaitingAccess = false
    @ObservationIgnored weak var retryScope: OrganizationStores?
    @ObservationIgnored private(set) var loginWatch: Task<Void, Never>?
    var keepsStore: Bool {
        awaitingAccess || loginWatch?.isCancelled == false || queue.entries.contains(where: \.needsFiles) ||
            queue.entries.contains { $0.scheduledTurn != nil && ($0.state == .waiting || $0.state == .sending) }
    }

    func submittedMessage() {
        sendTaps += 1
        if queue.cancelScheduled() { Task { try? await persist() } }
    }

    func loginWatchEnded() { loginWatch = nil }
    var loginRights: CreatorLoginRetry.Rights? {
        guard let scope = retryScope, scope.authorizes(.chat(key)), scope.mayWrite(in: key.workspace),
              scope.workspaces.hasConfirmedSession(key), !scope.workspaces.isClosed(key) else { return nil }
        return CreatorLoginRetry.Rights(scope.workspaces.document(key.workspace), in: key.workspace)
    }
    private(set) var stopNote: StopNote? {
        didSet { if let stopNote, stopNote != oldValue, stop != .lookupFailed { sayStop(stopNote) } }
    }
    @ObservationIgnored var sayStop: (StopNote) -> Void = { _ in }
    enum StopHistory { case current, unavailable, newer }
    @ObservationIgnored var refreshStopOpening: (Int) async -> StopHistory = { _ in .current }
    @ObservationIgnored var confirmScheduled: (String, Bool) async -> Bool? = { _, _ in nil }
    @ObservationIgnored var stopSteer: (String) -> String? = { _ in nil }
    @ObservationIgnored var stopOpening: () -> (id: String, result: CloudPromptState?)? = { nil }
    /// A local send can still be missing from the chat at the tap. Its predecessor is not a later turn.
    private var previousOpening: String?
    private var waitingForIdle = false
    private var sendsAtStop = 0
    /// When you tapped Stop, for the "Stopped by you" line once the server confirms it.
    private var stopTappedAt: Date?
    /// The chat's turn from the account stream; nil when idle or unknown.
    var live: AccountStreamLiveState? {
        didSet { if live != oldValue { liveChanged(from: oldValue) } }
    }
    /// The turn as the account stream last knew it, for the screen while the stream is away: an agent at work doesn't
    /// look idle for it. Only `live` decides what may be sent.
    var lastLive: AccountStreamLiveState?
    var shownLive: AccountStreamLiveState? { live ?? (machineStopped() ? nil : lastLive) }
    /// The last post never reached the server.
    private(set) var unreachable = false
    /// The server is being updated and takes no messages for a moment.
    private(set) var maintenance = false
    /// The waiting message you are changing: nothing is sent meanwhile, and the message keeps its place.
    private(set) var editing: String?
    /// What waits behind a turn that ended with an error waits for Resume, as on the Mac. Off for the earlier screen,
    /// whose card has no words for it.
    @ObservationIgnored var pausesAfterError = false
    /// What the first message takes along unseen, such as the chat a side chat was started from. It goes with the next
    /// message, once.
    @ObservationIgnored var preamble: SessionSideChat.Preamble?
    /// A queued side chat can have no history left. Every edit is checked against its exact request in change.
    var usesExactRequestSize: Bool { preamble != nil || editing != nil }
    /// The phone has a network path.
    var pathOnline = true
    private(set) var checking = false
    /// The phone is reading what became of a Stop without an answer.
    private(set) var checkingStop = false
    /// An answer was lost and the read that settles it hasn't started yet.
    private var awaitingCheck = false
    /// The phone is finding out whether an unconfirmed message arrived. Until that read fails, it still shows as sending:
    /// backgrounding mid-send loses the answer often, and nearly always the message arrived.
    var confirming: Bool { awaitingCheck || checking }
    /// A message is being saved. Set before the first suspension, so a second tap can't queue the same text again.
    private(set) var submitting = false {
        didSet {
            guard !submitting else { return }
            let next = inLine
            inLine = []
            for one in next { one.resume() }
        }
    }
    /// Words that wait until the message before them is saved.
    @ObservationIgnored private var inLine: [CheckedContinuation<Void, Never>] = []
    /// How many messages were saved in this launch.
    private(set) var sends = 0
    /// The newest message the server took in this launch.
    private(set) var newest: String?
    private let transport: any ShellTransport
    private let journal: any SendJournal
    private let now: () -> Date
    private let uuid: () -> UUID
    @ObservationIgnored weak var composer: ComposerModel?
    @ObservationIgnored var chatAgent: () -> String? = { nil }
    private var closing = false
    private var savingID: String?
    @ObservationIgnored private(set) var lastStopCount: String?
    private var waking: String?
    private var drainAgain = false
    private var sleeping = false
    private(set) var draining = false
    /// The stream showed a turn start after the last Stop.
    private var turnSinceStop = false
    private var refreshing = false
    /// Messages whose turn is over, though the chat was last read before it had them. They stand in it until it is read
    /// again.
    private(set) var unread: [ChatSendQueue.Delivered] = []
    /// The next try for a message that never left, while nothing else brings one.
    private var again: Task<Void, Never>?
    /// The moment the first message waits for.
    private var wake: Task<Void, Never>?
    private var tries = 0
    private let retryDelay: Duration
    private var lastSave: Task<Void, any Error>?
    private var valid = true
    private let settleDelay: Duration
    /// Whether the chat, as last read, shows this message; nil when it hasn't been read.
    @ObservationIgnored var inChat: @MainActor (String) -> Bool? = { _ in true }
    /// Called when the server accepts one of this chat's messages.
    @ObservationIgnored var accepted: @MainActor (ChatSendQueue.Delivered?) -> Void = { _ in }
    @ObservationIgnored var edited: @MainActor (String, [CloudPromptContent], [CloudPromptContent]) -> Void = { _, _, _ in }
    /// Whether the account stream proves this chat's live state now. While it is away an idle chat and one at work
    /// look the same, so only a proven idle turn counts as already finished.
    @ObservationIgnored var liveProven: @MainActor () -> Bool = { true }
    /// Whether the machine was seen stopped after `lastLive`, which ends the turn it tells of.
    @ObservationIgnored var machineStopped: @MainActor () -> Bool = { false }
    /// The post a send started, which a later send's may replace.
    @ObservationIgnored private(set) var posting: Task<Void, Never>?

    init(key: ChatCacheKey, transport: any ShellTransport, journal: any SendJournal, now: @escaping () -> Date,
         uuid: @escaping () -> UUID, settleDelay: Duration = .seconds(3), retryDelay: Duration = .seconds(5)) {
        self.settleDelay = settleDelay
        self.retryDelay = retryDelay
        self.key = key
        self.transport = transport
        self.journal = journal
        self.now = now
        self.uuid = uuid
    }

    /// The agent is busy with a turn this phone must not run ahead of.
    var busy: Bool { Self.busy(live) }

    /// The agent is at work, as far as this phone knows.
    var atWork: Bool { Self.busy(shownLive) }

    private static func busy(_ state: AccountStreamLiveState?) -> Bool {
        switch state {
        case .queued, .working, .waiting, .stopping: true
        case .idle, .failed, nil: false
        }
    }

    /// The request can finish well before the worker. A later turn has its own Stop.
    var isStopping: Bool {
        if case .unconfirmed = stop { return false }
        if stop == .stopping || shownLive == .stopping { return true }
        return waitingForIdle && !turnSinceStop && queue.delivered == nil
    }

    var visibleStops: [Date] {
        var times = queue.stops ?? []
        if isStopping, let tapped = stopTappedAt, times.last == tapped { times.removeLast() }
        return times
    }

    var canStop: Bool { isStopping || atWork || queue.delivered != nil }

    /// While a Stop is on its way or unanswered, nothing new may start.
    private var holdsQueue: Bool {
        switch stop {
        case .stopping, .unconfirmed: true
        case .idle, .failed, .lookupFailed: false
        }
    }

    func card(inChat: Bool) -> SendCardStatus? {
        // That card has no words for an update of the server: it waits as it does without a connection.
        SendCardStatus(queue, online: pathOnline && !unreachable && !maintenance, live: live, inChat: inChat, held: held,
                       confirming: confirming)
    }

    /// Whether the next message must wait: a turn is running, this phone's last message hasn't finished, or a Stop
    /// or pause holds the queue.
    var held: Bool { busy || queue.delivered != nil || holdsQueue || queue.pause != nil || editing != nil }

    /// What the Session screen's queue card and its messages on their way depend on. `running`: the workspace's machine.
    func surroundings(inChat: Bool, running: Bool = true, canChooseAgent: Bool = false) -> SendQueueFace.Surroundings {
        var now = SendQueueFace.Surroundings()
        now.online = pathOnline && !unreachable
        now.maintenance = maintenance
        now.live = live
        now.inChat = inChat
        now.held = held
        now.confirming = confirming
        now.running = running
        now.canChooseAgent = canChooseAgent
        now.at = self.now()
        return now
    }

    func load() async {
        guard !loaded else { return }
        guard var saved = try? await journal.sendQueue(key), valid, !loaded else { return }
        saved.restored()
        queue = saved
        sawSequence(saved.unsettled.last?.sequence)
        sawSequence(saved.delivered?.latestJoin?.sequence)
        if let body = saved.delivered?.body ?? saved.entries.first?.plainBody {
            firstAgent = (try? JSONDecoder().decode(CloudPromptRequest.self, from: body).agentId)
                ?? saved.entries.first?.upload?.agent
        }
        // Hold the original before any suspension can let the queue drain.
        if case .queued(let id, _) = saved.upload?.target { editing = id }
        loaded = true
        waitingForIdle = queue.stopTarget != nil && (queue.pendingStop != nil || queue.delivered == nil)
            && (busy || !liveProven())
        awaitingCheck = queue.entries.contains { $0.state == .unconfirmed }
        // The saved Stop is the one to check, taken before the save: a receipt read while that runs can settle it, and
        // it still needs its check to land "Stopped by you" where you tapped it.
        if let pending = queue.pendingStop {
            stopTappedAt = queue.pendingStopAt
            stop = .unconfirmed(throughEpoch: pending)
        }
        if let upload = saved.upload { await resumeUpload(upload) }
        if let composer, saved.entries.contains(where: \.needsFiles) {
            await composer.load()
            for entry in saved.entries where entry.needsFiles {
                guard let upload = entry.upload, let restored = try? await composer.files.restored(upload.items, in: key) else { continue }
                for item in restored { _ = fileChanged(item.id, state: item.state, wait: nil) }
                await composer.resumeFiles(restored)
            }
        }
        try? await persist()
        await checkStop()
        awaitingCheck = false
        if queue.entries.contains(where: { $0.state == .unconfirmed }) { await check() }
        await refreshDelivered()
        await drain()
    }

    func keepUpload(_ upload: WaitingUpload?) async throws {
        if !loaded { await load() }
        guard loaded, valid else { throw SendError.notSaved }
        guard queue.upload != upload else { return }
        queue.upload = upload
        if queue.uploadingMessage != nil { queue.cancelScheduled() }
        do { try await persist() } catch { throw saveFailure(error) }
    }

    /// Saves the message on the phone, then sends it when the chat is free.
    func send(_ text: String, attachments: [PromptAttachment] = [], options: SendOptions) async throws {
        try await send(SendContent(text: text, attachments: attachments), options: options)
    }

    /// `at`: it waits in the queue until then. It goes when the app is open, or as soon as it is opened after that.
    /// `joins`: it goes to the agent at work, as Send now does. `first`: before what waits. `id`: one that has its id
    /// already never stands in the queue twice, and the server takes it once. `replaced`: what it took the place of, kept
    /// with it. Returns the message's id.
    @discardableResult
    func send(_ content: SendContent, options: SendOptions, at time: Date? = nil, joins: Bool = false,
              first: Bool = false, waits: Bool = false, id known: String? = nil,
              replaced: QueuedSend.Replaced? = nil, scheduledTurn: String? = nil,
              files: WaitingUpload? = nil, waitedForFiles: Bool = false, initialStopCount: String? = nil) async throws -> String {
        let countAtTap = initialStopCount ?? (files == nil ? lastStopCount : files?.stopCountAtTap)
        while waits, submitting { await withCheckedContinuation { inLine.append($0) } }
        guard !content.isEmpty else { throw SendError.empty }
        guard !submitting else { throw SendError.inProgress }
        submitting = true
        defer { submitting = false }
        if !loaded { await load() }
        guard loaded, valid else { throw SendError.notSaved }
        let id = known ?? uuid().uuidString.lowercased()
        guard !queue.entries.contains(where: { $0.id == id }) else { return id }
        let created = now(), carried = options.carried(preamble)
        let (pending, breaks) = try self.pending(content, id: id, options: options, at: created)
        let wasPaused = queue.pausedAfterStop, afterError = queue.pause == .error
        stopNote = nil
        if stop == .lookupFailed { stop = .idle }
        var entry = QueuedSend(pending, id: id, text: content.text, attachments: content.names, createdAt: created,
                               notBefore: time, scheduledTurn: scheduledTurn, replaced: replaced, sideChatBreaks: breaks)
        if let files, !files.items.isEmpty { entry.upload = files }
        if initialStopCount != nil || waitedForFiles || held || time != nil || !pathOnline || unreachable || !queue.entries.isEmpty || machineStopped() {
            entry.needsStopCount = true
            entry.expectedStopCount = countAtTap
        }
        savingID = id
        defer { savingID = nil }
        queue.enqueue(entry, first: first)
        do { try await persist() } catch {
            // Only this message comes back out: what changed while it saved stays. A later save may already hold it,
            // so the queue is saved again without it.
            if queue.withdraw(id, wasPaused: wasPaused, afterError: afterError) {
                try? await persist()
                throw saveFailure(error)
            }
            // Something began posting it since, so it is on its way after all.
            posting = Task { await drain() }
            return id
        }
        rememberFirstAgent(options.agent, for: id)
        sends += 1
        if preamble == carried { preamble = nil }
        // Saved: the composer can clear now, while posting goes on without it.
        posting = Task {
            if joins, canSteer { await sendNow(id) } else { await drain() }
        }
        return id
    }

    /// A refused first request can be replaced under the same id before the server creates the chat.
    private func rememberFirstAgent(_ agent: CloudAgentID, for id: String) {
        if newest == nil, queue.delivered == nil, queue.entries.first?.id == id { firstAgent = agent }
    }

    /// Throws what `send` would before it saves the message, for something that is done first and can't stay without it.
    func check(_ content: SendContent, options: SendOptions) async throws {
        guard !content.isEmpty else { throw SendError.empty }
        guard !submitting else { throw SendError.inProgress }
        if !loaded { await load() }
        guard loaded, valid else { throw SendError.notSaved }
        _ = try pending(content, id: uuid().uuidString.lowercased(), options: options, at: now())
        do { try await persist() } catch { throw SendError.notSaved }
    }

    /// What a changed message took the place of is back, or can't come back.
    func dropReplaced() async {
        if queue.dropReplaced() { try? await persist() }
    }

    /// The message as it is posted, behind what the chat before it hands on.
    private func pending(_ content: SendContent, id: String, options: SendOptions, at created: Date)
        throws -> (CloudPendingSend, [Int]?) {
        try content.fitting(options.carried(preamble)) { content in
            // A plan answer is a prompt the worker only admits in prompt mode; ordinary sends leave the mode to the server.
            let request = CloudPromptRequest(chatId: key.chatID, userMessageId: id, agentId: options.agent, model: options.model,
                                             effort: options.effort, speed: options.speed, mode: options.planReview == nil ? nil : .prompt,
                                             permissionMode: options.permissionMode,
                                             planReview: options.planReview,
                                             prompt: content.prompt,
                                             startedAt: Self.milliseconds(created),
                                             bubble: content.bubble)
            return try CloudPendingSend(request)
        }
    }

    @ObservationIgnored var savedQueue: (ChatSender) -> Void = { _ in }
    var choices: CloudAgentOptions?

    /// A queued message can outlive the list the composer used. An unread list proves nothing about availability.
    private func missingChoice(_ message: QueuedSend) async -> String? {
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: message.plainBody),
              request.planReview == nil else { return nil }
        guard let options = await readChoices() else { return nil }
        if options.agents.contains(where: { $0.id == request.agentId.rawValue && !$0.available }) {
            return CloudSendOutcome.creatorLoginRequired
        }
        return options.missing(agent: request.agentId.rawValue, model: request.model)
    }

    /// A normal post can go as chosen if the read fails. Resetting a chat needs a positive answer.
    func readChoices() async -> CloudAgentOptions? {
        guard let options = try? await transport.agentOptions(key.workspace),
              options.workspaceId == key.workspace.workspaceID else { return nil }
        choices = options
        return options
    }

    func writeAccessReturned() {
        if awaitingAccess, mayDispatch() { posting = Task { await drain() } }
    }

    private func canDispatch(_ head: QueuedSend) -> Bool {
        awaitingAccess = head.scheduledTurn == nil && head.notBefore == nil && !mayDispatch()
        return !awaitingAccess
    }

    /// Sends what can go now, one message at a time.
    func drain(afterLogin retry: CreatorLoginRetry? = nil) async {
        guard loaded, valid, pathOnline, !closing, composer?.uploadsPaused != true else { return }
        guard !draining else { drainAgain = true; return }
        if let retry {
            guard retry.stillWaiting(self) else { return }
            queue.retry(retry.message.id)
        }
        draining = true
        defer {
            draining = false
            wakeLater()
            if drainAgain {
                drainAgain = false
                posting = Task { await drain() }
            }
        }
        // A creator retry already has its saved request. Preparing later files can suspend or fail after
        // the refusal was cleared, leaving a normal drain free to post without checking the creator again.
        if retry == nil {
            if let head = queue.next(busy: busy, at: now()), !canDispatch(head) { return }
            guard await prepareWaiting() else { return }
        }
        while valid, pathOnline, !closing, !holdsQueue, editing == nil, let head = queue.next(busy: busy, at: now()) {
            guard head.id != savingID, head.needsStopCount != true, canDispatch(head) else { return }
            let stopped = stopGeneration, sent = sends, taps = sendTaps
            let reconnect = retry?.message.id == head.id
            if let turn = head.scheduledTurn {
                guard let current = await confirmScheduled(turn, head.notBefore != nil) else {
                    if reconnect {
                        queue.settle(head.id, .refused(CloudSendOutcome.creatorLoginRequired), at: now())
                    } else {
                        unreachable = true
                        tryLater()
                    }
                    return
                }
                guard valid, queue.next(busy: busy, at: now()) == head else { continue }
                if !current {
                    queue.cancelScheduled()
                    try? await persist()
                    continue
                }
            }
            if let upload = head.upload, upload.fromNewSession == true {
                guard await finishFirstUpload(upload), valid, canDispatch(head) else { return }
                guard queue.next(busy: busy, at: now()) == head else { continue }
            }
            let missing = reconnect ? nil : await missingChoice(head)
            guard valid, !closing, !holdsQueue, editing == nil else { return }
            guard queue.next(busy: busy, at: now()) == head else { continue }
            guard canDispatch(head) else { return }
            let rights = loginRights
            if let missing {
                queue.settle(head.id, .refused(missing), at: now())
                try? await persist()
                if missing == CloudSendOutcome.creatorLoginRequired { watchLogin(head, stopped, rights) }
                return
            }
            queue.begin(head.id)
            do { try await persist() } catch {
                queue.settle(head.id, reconnect ? .refused(CloudSendOutcome.creatorLoginRequired) : .neverLeft, at: now())
                return
            }
            // A Stop seen while that was saved ended the turn a Send now was for. It hasn't left: it goes back to the
            // queue as it was and waits for Resume.
            if head.steer, queue.entries.first(where: { $0.id == head.id })?.steer == false {
                queue.settle(head.id, .neverLeft, at: now())
                try? await persist()
                return
            }
            if reconnect, stopped != stopGeneration || retry?.rights != loginRights || held || Task.isCancelled {
                queue.settle(head.id, .refused(CloudSendOutcome.creatorLoginRequired), at: now())
                try? await persist()
                return
            }
            if let turn = head.scheduledTurn, stopped != stopGeneration || sends != sent || taps != sendTaps ||
                stopOpening()?.id != turn || held || queue.uploadingMessage != nil {
                queue.settle(head.id, .neverLeft, at: now())
                queue.cancelScheduled()
                try? await persist()
                return
            }
            // The queue write suspended. An edit, a pause or lost access keeps the original waiting.
            if editing != nil || closing || queue.needsResume == true || composer?.uploadsPaused == true || !canDispatch(head) {
                queue.settle(head.id, .neverLeft, at: now())
                if closing || queue.needsResume == true { queue.workspaceStopped() }
                try? await persist()
                return
            }
            guard valid else { return }
            guard let body = try? head.guardedBody() else {
                queue.settle(head.id, .refused("invalid_request"), at: now())
                try? await persist()
                return
            }
            editHistory?.local.insert(head.id)
            var outcome = await transport.send(key, body: body)
            guard valid else { return }
            if case .accepted(let receipt) = outcome { sawSequence(receipt.sequence) }
            if outcome == .refused("workspace_stopped") {
                queue.settle(head.id, .neverLeft, at: now())
                queue.workspaceStopped()
                try? await persist()
                return
            }
            if outcome == .refused("agent_login_required"), rights?.creator == key.workspace.account.accountID {
                outcome = .refused(CloudSendOutcome.creatorLoginRequired)
            }
            if outcome == .refused("prompt_conflict") {
                if let turn = head.scheduledTurn, head.id == ContinuationID.make(chat: key.chatID, turn: turn) {
                    // Another phone won. Never post this continuation again or show a refusal.
                    queue.settle(head.id, outcome, at: now())
                    _ = queue.remove(head.id)
                    newest = head.id
                    try? await persist()
                    if valid { accepted(nil) }
                    return
                }
                // An ordinary edited message still needs a receipt read to determine which words arrived.
                outcome = .lost
            }
            if reconnect, outcome == .neverLeft || outcome == .maintenance {
                outcome = .refused(CloudSendOutcome.creatorLoginRequired)
            }
            queue.settle(head.id, outcome, at: now())
            if outcome == .neverLeft || outcome == .maintenance, head.expectedStopCount == nil,
               var waiting = queue.entries.first(where: { $0.id == head.id }) {
                waiting.needsStopCount = true
                queue.restore(waiting, at: head.id)
            }
            let delivery = queue.delivered
            unreachable = outcome == .neverLeft
            maintenance = outcome == .maintenance
            // A lost answer still shows as sending from the moment it is known, also while it is saved: only the read
            // that settles it failing shows it as unconfirmed.
            if outcome == .lost { awaitingCheck = true }
            try? await persist()
            switch outcome {
            case .accepted:
                tries = 0
                waitingForIdle = false
                newest = head.id
                if let upload = head.upload { await composer?.releaseFiles(upload.items) }
                accepted(delivery)
                continue
            case .lost:
                // Let a request that is still on its way land before asking whether it did.
                try? await Task.sleep(for: settleDelay)
                awaitingCheck = false
                await check()
                return
            case .neverLeft, .maintenance:
                tryLater()
                return
            case .refused(let code):
                if code == CloudSendOutcome.creatorLoginRequired, !reconnect { watchLogin(head, stopped, rights) }
                return
            }
        }
    }

    private func watchLogin(_ message: QueuedSend, _ stopped: Int, _ rights: CreatorLoginRetry.Rights?) {
        guard valid, let rights, stopped == stopGeneration, editing == nil else { return }
        loginWatch?.cancel()
        loginWatch = CreatorLoginRetry(message: message, stop: stopped, rights: rights).watch(self, transport: transport)
    }

    /// Nothing was saved on the server, so the same message may go again: soon, then less and less often. Without this
    /// it would wait until the network changes or the app comes back.
    private func tryLater() {
        again?.cancel()
        let delay = min(retryDelay * Double(1 << min(tries, 4)), .seconds(60))
        tries += 1
        again = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self, valid, unreachable || maintenance else { return }
            await drain()
        }
    }

    /// Comes back when the first message may go, if it waits for a time.
    private func wakeLater() {
        wake?.cancel()
        wake = nil
        guard valid, let time = queue.wakes(after: now()) else { return }
        let left = Duration.seconds(max(time.timeIntervalSince(now()), 0))
        wake = Task { [weak self] in
            // Its clock also runs while the app sleeps, so it is on time as soon as the app is back.
            try? await Task.sleep(for: left, clock: .continuous)
            guard !Task.isCancelled else { return }
            await self?.drain()
        }
    }

    /// Asks the server whether an unconfirmed message arrived. It only reads; it never posts again.
    func check() async {
        guard valid, !checking, let entry = queue.entries.first(where: { $0.state == .unconfirmed }) else { return }
        checking = true
        defer { checking = false }
        // For one that was changed the words tell which of the two arrived.
        let payload: CloudPromptListQuery.PayloadFlag = entry.mayHaveEarlierWords ? .included : .omitted
        var after = "0"
        for _ in 0..<100 {
            guard let page = try? await prompts(.init(chatId: key.chatID, after: after,
                                                       includePayload: payload)), valid else { return }
            sawSequence(page.items.last?.receipt.sequence)
            if let found = page.items.first(where: { $0.receipt.userMessageId == entry.id }) {
                queue.confirm(entry.id, receipt: found.receipt, held: found.payload, at: now())
                let delivery = queue.delivered
                queue.observe(found, at: now(), pausing: pausesAfterError, inChat: inChat(entry.id))
                if let upload = entry.upload, !queue.entries.contains(where: { $0.id == entry.id }) {
                    await composer?.releaseFiles(upload.items)
                }
                waitingForIdle = false
                newest = entry.id
                accepted(delivery)
                break
            }
            guard let next = page.nextAfter else {
                queue.confirm(entry.id, receipt: nil, at: now())
                break
            }
            after = next
        }
        try? await persist()
        await drain()
    }

    /// Reads what became of the messages the server took. Only asked while one is outstanding.
    func refreshDelivered() async {
        let asked = queue.unsettled
        guard valid, !refreshing, let first = asked.first else { return }
        refreshing = true
        defer { refreshing = false }
        var after = String(max(0, first.place - 1)), left = Set(asked.map(\.id)), epoch: String?
        // They went close behind each other, so one page has them all; more is read only for a chat that others wrote in.
        for _ in 0..<5 where !left.isEmpty {
            guard let page = try? await prompts(.init(chatId: key.chatID, after: after,
                                                       limit: asked.count == 1 ? 1 : 100,
                                                       includePayload: .omitted)), valid else { break }
            sawSequence(page.items.last?.receipt.sequence)
            for status in page.items where left.remove(status.receipt.userMessageId) != nil {
                readStopResult(status)
                queue.observe(status, at: now(), pausing: pausesAfterError, inChat: inChat(status.receipt.userMessageId))
            }
            epoch = page.epoch
            guard let next = page.nextAfter else { break }
            after = next
        }
        guard valid, let epoch else { return }
        queue.observe(epoch: epoch)
        finishStopIfKnown()
        let kept = Set(queue.unsettled.map(\.id) + queue.entries.map(\.id))
        unread += asked.filter { !kept.contains($0.id) && inChat($0.id) == false }
        if queue.delivered == nil { lastLive = live }
        try? await persist()
        await drain()
    }

    /// The chat was read again. It may show a message that came back after a Stop, or be the first to say that one never
    /// reached the agent. `toItsEnd`: the read brought the newest messages.
    func chatRead(toItsEnd: Bool = true) async {
        if toItsEnd { unread = [] }
        guard loaded, valid else { return }
        if toItsEnd, queue.entries.contains(where: { $0.scheduledTurn != nil }), let opening = stopOpening(),
           queue.cancelScheduled(unless: opening.id) { try? await persist() }
        if let target = queue.stopTarget, let opening = stopOpening() {
            if opening.id == target.id, let result = opening.result {
                queue.stopTarget?.result = result
                finishStopIfKnown()
                try? await persist()
            } else if toItsEnd, newerOpening(opening.id) {
                turnSinceStop = true
                waitingForIdle = false
                if stop == .idle {
                    queue.stopTarget = nil
                    try? await persist()
                }
            }
        }
        if queue.dropStopped(shown: { inChat($0) == true }) { try? await persist() }
        if queue.stopping != nil { await refreshDelivered() }
    }

    /// Until a local message reaches the transcript, its last opening can still be the previous one.
    private func newerOpening(_ id: String?) -> Bool {
        guard let target = queue.stopTarget, let id, id != target.id, id != previousOpening else { return false }
        return !queue.unsettled.contains { $0.id == target.id } || inChat(target.id) == true
    }

    /// The first snapshot after relaunch can confirm idle without changing the live value from nil.
    func confirmedIdle() {
        waitingForIdle = false
    }

    private func readStopResult(_ status: CloudPromptStatus) {
        guard queue.stopTarget?.id == status.receipt.userMessageId, case .known(let state) = status.state else { return }
        if state == .accepted, queue.delivered?.id == status.receipt.userMessageId { queue.agentBegan() }
        guard state.isTerminal else { return }
        let teammate = status.stoppedByUserId.map { $0 != key.workspace.account.accountID } ?? false
        let other = teammate || status.startFailed || (status.cancelCause != nil && status.cancelCause != .person)
        queue.stopTarget?.result = state == .cancelled && other ? .failed : state
    }

    /// Only a matching cancellation earns a mark. A completion can race the POST in either direction.
    private func finishStopIfKnown() {
        guard stop == .idle, let target = queue.stopTarget, let result = target.result else { return }
        queue.stopTarget = nil
        waitingForIdle = false
        if result == .cancelled {
            queue.markStopped(at: target.tapped)
        } else if result == .completed, !turnSinceStop, sendsAtStop == sends, queue.delivered == nil {
            stopNote = .alreadyFinished
        }
    }

    private func acknowledged(at tapped: Date) {
        lastLive = live
        // Older saved queues and turns with no known opening have only the tap time.
        if queue.stopTarget == nil, !turnSinceStop { queue.markStopped(at: tapped) }
        stop = .idle
        finishStopIfKnown()
    }

    private func stopNotSent(fence: [String], lookupFailed: Bool = false) {
        queue.stopSeen(fence: fence)
        queue.stopTarget = nil
        waitingForIdle = false
        stop = lookupFailed ? .lookupFailed : .failed
        stopNote = .notSent
    }

    /// Ends the running turn at once. Queued messages stay, paused until Resume.
    @discardableResult func stopTurn(matching openingID: String? = nil) async -> StopNote? {
        let tapped = now()
        if !loaded { await load() }
        // Pressed again while the first one has no answer: what became of that one is read first.
        if case .unconfirmed = stop {
            guard await checkStop(), atWork else { return .notSent }
        }
        guard valid, loaded, !isStopping, stop == .idle || stop == .failed || stop == .lookupFailed,
              queue.pendingStop == nil else { return .notSent }
        stop = .stopping
        stopGeneration += 1
        loginWatch?.cancel()
        queue.cancelScheduled()
        stopNote = nil
        let delivered = queue.delivered
        stopTappedAt = tapped
        sendsAtStop = sends
        turnSinceStop = false
        let atTap = stopOpening()
        var opening = atTap
        waitingForIdle = atWork || delivered != nil || opening != nil
        // What is queued at the tap is what the Stop covers: a message sent while it gets under way means "go on". One
        // on its way then that comes back to wait is not a new one.
        let fence = queue.stopIDs
        let needsOpening = delivered == nil && (opening == nil || opening?.result != nil)
        if needsOpening {
            switch await refreshStopOpening(Self.milliseconds(tapped)) {
            case .current: opening = stopOpening()
            case .unavailable: opening = nil
            case .newer: turnSinceStop = true
            }
            guard valid else { return .notSent }
        }
        let target = delivered?.id ?? opening?.id
        if let openingID, target != openingID {
            turnSinceStop = true
            return await endedBeforeStop(fence)
        }
        previousOpening = target == nil ? atTap?.id : delivered.flatMap { inChat($0.id) == true ? nil : opening?.id }
        queue.stopTarget = target.map { .init(id: $0, tapped: tapped) }
        if opening?.id == target { queue.stopTarget?.result = opening?.result }
        let request: CloudPromptStopRequest?
        do {
            if turnSinceStop || queue.stopTarget?.result != nil {
                request = nil
            } else if target == nil {
                request = try await stopWithoutOpening(at: tapped)
            } else {
                request = try await stopRequest(for: delivered, checkedAfterTap: needsOpening)
            }
        } catch {
            guard valid else { return .notSent }
            stopNotSent(fence: fence, lookupFailed: target == nil)
            try? await persist()
            await drain()
            return .notSent
        }
        guard valid else { return .notSent }
        let result: StopNote?
        if let request, !stopEnded {
            let epoch = request.throughEpoch
            queue.requestStop(through: epoch, at: tapped, fence: fence)
            do { try await persist() } catch {
                queue.withdrawStop(through: epoch)
                stopNotSent(fence: fence)
                try? await persist()
                await drain()
                return .notSent
            }
            guard valid else { return .notSent }
            // History or a receipt can change while the journal saves. Check again before the POST.
            if queue.pendingStop == epoch, !stopEnded {
                result = await sendStop(request, fence: fence)
            } else {
                queue.withdrawStop(through: epoch)
                result = await endedBeforeStop(fence)
            }
        } else {
            result = await endedBeforeStop(fence)
        }
        // Stopped before the agent had it: then its words are only here.
        if queue.stopping != nil { await refreshDelivered() }
        // A message sent while the Stop was out means "go on": nothing else may say the turn is over, so it goes now.
        await drain()
        return result
    }

    /// Home may have only a previous turn's summary. Read through the newest receipt before choosing a target.
    private func stopWithoutOpening(at tapped: Date) async throws -> CloudPromptStopRequest? {
        var after = "0", newest: CloudPromptReceipt?, revision: Int?, epoch: String?
        while true {
            let page = try await prompts(.init(chatId: key.chatID, after: after, includePayload: .omitted))
            guard valid, !Task.isCancelled, !stopEnded else { return nil }
            guard epoch == nil || epoch == page.epoch, revision == nil || revision == page.queueRevision else {
                turnSinceStop = true
                return nil
            }
            sawSequence(page.items.last?.receipt.sequence)
            for item in page.items where item.receipt.epoch == page.epoch {
                guard item.receipt.chatId == key.chatID, item.receipt.workspaceId == key.workspace.workspaceID,
                      case .known(let state) = item.state else { throw CloudPromptPagingError.queueChanged }
                if !state.isTerminal, !item.cancelRequested { newest = item.receipt }
            }
            if let next = page.nextAfter {
                guard let position = Int64(next), position > (Int64(after) ?? 0) else { throw CloudPromptPagingError.noContinuation }
                epoch = page.epoch
                revision = page.queueRevision
                after = next
                continue
            }
            if let current = stopOpening()?.id, current != previousOpening, current != newest?.userMessageId {
                turnSinceStop = true
                return nil
            }
            guard let newest else {
                // Older chats can have a live turn but no receipts at all. Only then use the epoch alone.
                guard after == "0", page.items.isEmpty else { return nil }
                return .init(chatId: key.chatID, throughEpoch: page.epoch)
            }
            guard let started = CloudWorkspaceDocument.instant(newest.acceptedAt), started <= tapped else {
                turnSinceStop = true
                return nil
            }
            queue.stopTarget = .init(id: newest.userMessageId, tapped: tapped)
            return .init(chatId: key.chatID, throughEpoch: page.epoch, expectedSequence: newest.sequence,
                         expectedUserMessageId: newest.userMessageId)
        }
    }

    /// A phone receipt already names the epoch. For a turn started elsewhere, look up its opening by id.
    /// Never replace a turn's epoch with the chat's newer one.
    private func stopRequest(for delivered: ChatSendQueue.Delivered?, checkedAfterTap: Bool) async throws -> CloudPromptStopRequest? {
        let id = queue.stopTarget?.id
        var after = String(max(0, (delivered?.place ?? 1) - 1))
        let steer = id.flatMap(stopSteer)
        let lookup = delivered == nil && id != nil || steer != nil
        var status: CloudPromptStatus?, joined = delivered?.latestJoin
        var epoch = delivered?.epoch
        while true {
            let query = CloudPromptListQuery(chatId: key.chatID, after: after, limit: lookup ? 100 : 1, includePayload: .omitted)
            let page = try await prompts(query)
            sawSequence(page.items.last?.receipt.sequence)
            // The opening tells us whether the turn ended. A completed steer does not end it.
            status = status ?? page.items.first { $0.receipt.userMessageId == id }
            let visible = page.items.first { $0.receipt.userMessageId == steer }?.receipt
            if let visible, (Int64(visible.sequence) ?? 0) > (joined.flatMap { Int64($0.sequence) } ?? 0) {
                joined = visible
            }
            if checkedAfterTap, let tapped = stopTappedAt,
               [status?.receipt, joined].compactMap({ $0 }).contains(where: {
                   (CloudWorkspaceDocument.instant($0.acceptedAt) ?? .distantPast) > tapped
               }) {
                turnSinceStop = true
                return nil
            }
            if lookup, status == nil || (steer != nil && visible == nil),
               let next = page.nextAfter, valid, !stopEnded {
                guard let position = Int64(next), position > (Int64(after) ?? 0) else { throw CloudPromptPagingError.noContinuation }
                epoch = epoch ?? page.epoch
                after = next
                continue
            }
            if let status {
                readStopResult(status)
                if queue.stopTarget?.result != nil, let current = queue.delivered, current.id == id {
                    queue.observe(status, at: now(), pausing: pausesAfterError, inChat: inChat(current.id))
                    if inChat(current.id) == false { unread.append(current) }
                }
            }
            // A legacy opening can predate receipts. An unrelated receipt cannot identify this turn.
            if delivered == nil, status == nil, !page.items.isEmpty { throw CloudPromptPagingError.queueChanged }
            let through = epoch ?? status?.receipt.epoch ?? page.epoch
            guard through == page.epoch, status == nil || status?.receipt.epoch == through else {
                queue.observe(epoch: page.epoch)
                turnSinceStop = true
                return nil
            }
            if let joined {
                guard joined.epoch == through else { throw CloudPromptPagingError.queueChanged }
                return CloudPromptStopRequest(chatId: key.chatID, throughEpoch: through, expectedSequence: joined.sequence,
                                              expectedUserMessageId: joined.userMessageId)
            }
            if let id, let sequence = delivered?.sequence ?? status?.receipt.sequence {
                return CloudPromptStopRequest(chatId: key.chatID, throughEpoch: through, expectedSequence: sequence,
                                              expectedUserMessageId: id)
            }
            return CloudPromptStopRequest(chatId: key.chatID, throughEpoch: through)
        }
    }

    private var stopEnded: Bool {
        turnSinceStop || newerOpening(stopOpening()?.id) || queue.stopTarget?.result != nil
            || (!busy && queue.delivered == nil && liveProven())
    }

    private func endedBeforeStop(_ fence: [String]) async -> StopNote? {
        let superseded = turnSinceStop || newerOpening(stopOpening()?.id)
            || (queue.stopTarget?.result != nil && queue.stopTarget?.result != .completed)
        queue.stopTarget = nil
        waitingForIdle = false
        if superseded { stopNote = .newerTurn }
        // Nothing else records this pause, so it shows once saved: until then the Stop reads as stopping and nothing
        // posts, and a phone killed meanwhile never showed a pause its next launch doesn't have.
        var paused = queue
        paused.stopSeen(fence: fence)
        do {
            try await persist(paused)
            // Taken again over what changed while it saved: a message sent since the tap means "go on".
            queue.stopSeen(fence: fence)
            if queue != paused { try? await persist() }
            stop = .idle
            // Said only while the chat is still where the tap found it: a message sent since means "go on", and a
            // turn started since is newer, so the note would outlast either.
            if !superseded, !turnSinceStop, !queue.entries.contains(where: { !fence.contains($0.id) }) { stopNote = .alreadyFinished }
        } catch {
            // The pause holds on this phone until Resume, but unsaved a relaunch would send what waits: the Stop
            // is reported as not taken, not as a turn that had finished.
            stopNotSent(fence: fence)
        }
        return superseded || turnSinceStop ? .newerTurn : stopNote
    }

    /// After an unanswered Stop, reads the epoch instead of stopping again.
    /// Returns true only if a second, explicit tap can still send the Stop.
    @discardableResult
    func checkStop() async -> Bool {
        if valid, stop == .lookupFailed, !checkingStop {
            checkingStop = true
            defer { checkingStop = false }
            guard let page = try? await prompts(.init(chatId: key.chatID, limit: 1, includePayload: .omitted)),
                  valid, stop == .lookupFailed else { return false }
            sawSequence(page.items.last?.receipt.sequence)
            stop = .idle
            stopNote = nil
            return false
        }
        guard valid, case .unconfirmed(let sent) = stop else { return false }
        checkingStop = true
        defer { checkingStop = false }
        stop = .stopping
        // After a relaunch the tap time is the one saved with the Stop, which `load` also keeps here for every check:
        // a receipt read can settle the Stop first, and that clears the saved one.
        let tapped = queue.pendingStopAt ?? stopTappedAt
        guard let page = try? await prompts(.init(chatId: key.chatID, limit: 1, includePayload: .omitted)),
              valid else {
            if valid { stop = .unconfirmed(throughEpoch: sent) }
            return false
        }
        sawSequence(page.items.last?.receipt.sequence)
        queue.settleStop(epoch: page.epoch)
        if let reached = Int64(page.epoch), let asked = Int64(sent), reached > asked {
            acknowledged(at: tapped ?? now())
            if queue.stopping != nil { await refreshDelivered() }
        } else {
            queue.stopTarget = nil
            waitingForIdle = false
            stop = .idle
        }
        try? await persist()
        return page.epoch == sent && !turnSinceStop
    }

    private func postStop(_ request: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        do {
            return try await transport.stop(key, request)
        } catch let refusal as CloudRefusal where refusal.status == 400 && refusal.code == "invalid_request" {
            // The last receipt may be a completed steer. Check both it and the turn it joined.
            guard let sequence = request.expectedSequence.flatMap(Int64.init), sequence > 0,
                  let opening = queue.stopTarget?.id else { throw refusal }
            let joined = opening != request.expectedUserMessageId
            var after = joined ? (queue.delivered?.place ?? 1) - 1 : sequence - 1
            var turn: CloudPromptStatus?
            while true {
                let query = CloudPromptListQuery(chatId: key.chatID, after: String(after), includePayload: .omitted)
                let page = try await prompts(query)
                sawSequence(page.items.last?.receipt.sequence)
                guard valid, !Task.isCancelled, queue.pendingStop == page.epoch, !stopEnded,
                      page.epoch == request.throughEpoch else { return .newerTurn }
                turn = turn ?? page.items.first { $0.receipt.userMessageId == opening }
                if let next = page.nextAfter {
                    guard let position = Int64(next), position > after, position < sequence else { return .newerTurn }
                    after = position
                    continue
                }
                guard let last = page.items.last, let turn,
                      last.receipt.sequence == request.expectedSequence, last.receipt.userMessageId == request.expectedUserMessageId,
                      [turn, last].allSatisfy({ $0.receipt.epoch == page.epoch && $0.receipt.chatId == key.chatID &&
                          $0.receipt.workspaceId == key.workspace.workspaceID }) else { return .newerTurn }
                guard case .known(let state) = turn.state else { return .newerTurn }
                if state.isTerminal || turn.cancelRequested { return .alreadyFinished }
                return try await transport.stop(key, .init(chatId: key.chatID, throughEpoch: page.epoch))
            }
        }
    }

    private func sendStop(_ request: CloudPromptStopRequest, fence: [String]) async -> StopNote? {
        let epoch = request.throughEpoch
        let tapped = queue.pendingStopAt ?? stopTappedAt
        do {
            let outcome = try await postStop(request)
            guard valid else { return .notSent }
            switch outcome {
            case .epochAdvanced:
                queue.stopped(through: epoch)
                acknowledged(at: tapped ?? now())
            case .readEpochAndOfferStop, .newerTurn, .alreadyFinished:
                queue.settleStop(epoch: epoch)
                queue.stopTarget = nil
                waitingForIdle = false
                if outcome == .alreadyFinished { stopNote = .alreadyFinished }
                else { stopNote = .newerTurn }
            }
            stop = .idle
        } catch let error as URLError where CloudSendOutcome(error.code) == .neverLeft {
            guard valid else { return .notSent }
            queue.withdrawStop(through: epoch)
            stopNotSent(fence: fence)
        } catch {
            guard valid else { return .notSent }
            stop = .unconfirmed(throughEpoch: epoch)
        }
        let result = stop == .idle ? stopNote : .notSent
        try? await persist()
        return result
    }

    func resume() async {
        composer?.trackUploads(userInitiated: true)
        // What you stopped before it began goes too, unless the chat has it after all.
        queue.dropStopped { inChat($0) == true }
        for entry in queue.entries where entry.wasStopped { _ = renewed(entry.id) }
        if queue.pausedAfterStop {
            waking = nil
            let count = await readStopCount()
            guard valid, queue.pausedAfterStop else { return }
            for var entry in queue.entries where entry.state == .waiting {
                entry.expectedStopCount = count == "" ? nil : count
                entry.needsStopCount = count == nil ? true : nil
                entry.startedWorkspace = nil
                queue.restore(entry, at: entry.id)
            }
        }
        queue.resume()
        do { try await persist() } catch { queue.stopSeen(); return }
        await drain()
    }

    /// A refused delayed send carries its original guard through the card's start or recover request.
    func wakeForRetry(_ id: String, recover: Bool) async throws -> Bool {
        if composer?.uploadsPaused == true { composer?.trackUploads(userInitiated: true) }
        guard let live = transport as? LiveTransport,
              let count = queue.entries.first(where: { $0.id == id })?.expectedStopCount else { return false }
        do { try await live.wake(key, count: count, recover: recover) }
        catch let refusal as CloudRefusal where refusal.code == "workspace_stopped" {
            queue.retry(id)
            queue.workspaceStopped()
            try? await persist()
            throw refusal
        }
        return true
    }

    func retry(_ id: String) async {
        guard let id = renewed(id) else { return }
        queue.retry(id)
        composer?.trackUploads(userInitiated: true)
        try? await persist()
        await drain()
    }

    /// Gives a message that the server took and never ran an id of its own: under the old one the server would answer
    /// with the old receipt and never run it. Returns the id it has now, or nil when one can't be made and the message
    /// stays as it is.
    private func renewed(_ id: String) -> String? {
        guard let entry = queue.entries.first(where: { $0.id == id }), entry.spent else { return id }
        let fresh = uuid().uuidString.lowercased()
        guard let body = Self.renamed(entry.body, fresh, at: now()), queue.renew(id, as: fresh, body: body) else { return nil }
        return fresh
    }

    private static func renamed(_ body: Data, _ id: String, at date: Date) -> Data? {
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: body) else { return nil }
        return try? CloudPendingSend(request.renamed(id, startedAt: milliseconds(date))).body
    }

    private static func milliseconds(_ date: Date) -> Int { Int((date.timeIntervalSince1970 * 1000).rounded(.down)) }

    /// Starts changing a waiting message in the field, and hands back what it holds. Nothing goes out until `change` or
    /// `stopEditing`. Nil when it can't be changed any more.
    func edit(_ id: String) -> CloudPromptRequest? {
        guard valid, loaded, let entry = queue.entries.first(where: { $0.id == id }), entry.changeable,
              let request = editRequest(entry) else { return nil }
        editing = id
        loginWatch?.cancel()
        return request.withoutPreamble(entry.sideChatBreaks)
    }

    /// Leaves the message as it was.
    func stopEditing() async {
        guard let id = editing else { return }
        editing = nil
        if let upload = queue.entries.first(where: { $0.id == id && $0.needsFiles })?.upload {
            await composer?.resumeFiles(upload.items)
        }
        await drain()
    }

    /// Keeps the change: the same message in the same place, with the new words. `options` only when you chose another
    /// agent or model for it.
    func change(_ id: String, to content: SendContent, options: SendOptions? = nil,
                files: WaitingUpload? = nil) async throws {
        guard !content.isEmpty else { throw SendError.empty }
        guard !submitting else { throw SendError.inProgress }
        guard valid, loaded, let before = queue.entries.first(where: { $0.id == id }), before.changeable,
              let old = editRequest(before) else { throw SendError.gone }
        submitting = true
        defer { submitting = false }
        let side = (before.upload?.preamble ?? old.preamble(before.sideChatBreaks)).map {
            SessionSideChat.Preamble.saved($0, breaks: before.upload?.sideChatBreaks ?? before.sideChatBreaks)
        }
        // Edited words must not compete with another phone's unedited continuation.
        let fresh = before.scheduledTurn == nil ? nil : uuid().uuidString.lowercased()
        var editedPrompt = content.prompt
        let (pending, breaks) = try content.fitting(side) { message in
            let changed = Self.changed(old, to: message, options: options)
            let pending = try CloudPendingSend(fresh.map { changed.renamed($0, startedAt: Self.milliseconds(now())) } ?? changed)
            editedPrompt = message.prompt
            return pending
        }
        guard queue.change(id, body: pending.body, text: content.text, attachments: content.names,
                           sideChatBreaks: breaks, upload: files, newID: fresh) else { throw SendError.gone }
        edited(id, old.prompt, editedPrompt)
        if case .queued(let target, _) = queue.upload?.target, target == id { queue.upload = nil }
        // One the server had taken needs an id of its own before it can go again.
        let current = fresh ?? renewed(id) ?? id
        do { try await persist() } catch {
            // It may have gone out meanwhile under the new words; only one still here gets the old ones back.
            queue.restore(before, at: current)
            try? await persist()
            throw saveFailure(error)
        }
        if let options { rememberFirstAgent(options.agent, for: current) }
        if editing == id { editing = nil }
        posting = Task { await drain() }
    }

    /// The same request with other words, and with another agent or model when one was chosen.
    private static func changed(_ old: CloudPromptRequest, to content: SendContent, options: SendOptions?) -> CloudPromptRequest {
        CloudPromptRequest(chatId: old.chatId, userMessageId: old.userMessageId, agentId: options?.agent ?? old.agentId,
                           model: options == nil ? old.model : options?.model, effort: options == nil ? old.effort : options?.effort,
                           speed: options == nil ? old.speed : options?.speed, mode: old.mode,
                           permissionMode: options == nil ? old.permissionMode : options?.permissionMode,
                           planReview: old.planReview, prompt: content.prompt, startedAt: old.startedAt, bubble: content.bubble)
    }

    /// A message that wasn't taken goes again with another agent or model.
    func retry(_ id: String, with options: SendOptions) async {
        guard let entry = queue.entries.first(where: { $0.id == id }), entry.state == .notSent,
              let old = try? JSONDecoder().decode(CloudPromptRequest.self, from: entry.plainBody) else { return }
        let plain = old.withoutPreamble(entry.sideChatBreaks)
        try? await change(id, to: SendContent(text: entry.text, prompt: plain.prompt, bubble: plain.bubble,
                                              names: entry.attachments), options: options, files: entry.upload)
    }

    /// Moves a waiting message to another place in the queue.
    func move(_ id: String, to place: Int) async {
        queue.move(id, to: place)
        try? await persist()
    }

    /// Sends the last turn's message once more, as a new message: the turn that failed stays in the chat. `continuing`:
    /// the agent had already done something, so it is told to go on and not to repeat it. `original`: the words from the
    /// chat, for a turn whose message this phone doesn't hold. `at`: not before then, for a limit that ends.
    func tryAgain(continuing: Bool, original: String?, attachments: [PromptAttachment] = [], turn: String? = nil,
                  historySpeed: CloudPromptSpeed? = nil, options: SendOptions, at time: Date? = nil,
                  newChat: (@MainActor (SendContent, SendOptions) async -> Bool)? = nil) async throws {
        guard !submitting else { throw SendError.inProgress }
        if turn == nil, time == nil { composer?.trackUploads(userInitiated: true) }
        if !loaded { await load() }
        let end = queue.lastEnd
        var options = options
        // The next message's Fast selection is never a default for the previous turn.
        let normal: CloudPromptSpeed? = options.speed == nil ? nil : .off
        let content: SendContent
        if let end, let body = end.body {
            let old = try JSONDecoder().decode(CloudPromptRequest.self, from: body)
            options.speed = old.speed ?? normal
            content = SendContent(text: end.text, prompt: old.prompt, bubble: old.bubble, names: end.attachments)
                .carryingHistory(from: end)
        } else {
            options.speed = historySpeed ?? normal
            content = SendContent(sent: original ?? end?.text ?? "", attachments: attachments)
        }
        guard !content.isEmpty else { throw SendError.empty }
        let shown = String(localized: "Continue")
        let retry = continuing ? content.continued(Self.continuation, shown: shown) : content.retried(shown: shown)
        let automaticID = turn.map { ContinuationID.make(chat: key.chatID, turn: $0) }
        if let newChat {
            guard await newChat(retry, options) else { throw SendError.inProgress }
            return
        }
        do {
            do {
                try await send(retry, options: options, at: time, first: true, id: automaticID, scheduledTurn: turn)
            } catch SendError.tooLarge where !continuing {
                // Adding retryText can put an otherwise valid message over the wire limit, before it is queued.
                try await send(content, options: options, at: time, first: true, id: automaticID, scheduledTurn: turn)
            }
        } catch {
            if let end { queue.bringBack(end) }
            throw error
        }
    }

    /// What the Mac puts before a request it asks the agent to take up again. The worker and the agent read it, so it is
    /// never translated.
    nonisolated static let continuation = "Continue the interrupted request below. Check the current state and preserve completed work; do not repeat completed actions.\n\nOriginal request:\n"

    /// The card about the last turn is put away.
    func forgetEnd() async {
        queue.forgetEnd()
        try? await persist()
    }

    /// Takes a message off the queue. Returns what it held, so Edit can put it back in the composer.
    func remove(_ id: String) async -> (text: String, attachments: [PromptAttachment])? {
        guard let index = queue.entries.firstIndex(where: { $0.id == id }), let removed = queue.remove(id) else { return nil }
        do { try await persist() } catch {
            queue.putBack(removed, at: index)
            try? await persist()
            return nil
        }
        if editing == id { editing = nil }
        if let upload = removed.upload { await composer?.releaseFiles(upload.items) }
        await drain()
        // The drain can wait on a send; if access ended meanwhile, nothing goes back into the cleared composer.
        guard valid else { return nil }
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: removed.body) else { return (removed.text, []) }
        // Sent again from the field, it takes along what it did.
        if let carried = request.preamble(removed.sideChatBreaks) {
            preamble = .saved(carried, breaks: removed.sideChatBreaks)
        }
        return PromptAttachment.recover(request.withoutPreamble(removed.sideChatBreaks))
    }

    /// A turn is running that a Send now can join.
    var canSteer: Bool {
        // A confirmed Stop wins over a stream that still shows the stopped turn, unless a newer turn has started since.
        guard !holdsQueue, queue.pendingStop == nil, !queue.pausedAfterStop || turnSinceStop else { return false }
        switch live {
        case .queued, .working, .waiting: return true
        case .stopping: return false
        // A message on its way starts a turn too: Send now joins it rather than waiting behind it.
        case .idle, .failed, nil:
            return queue.delivered != nil || queue.entries.contains { $0.state == .sending || $0.state == .unconfirmed }
        }
    }

    /// Sends a queued message now, as on the Mac. While a turn runs it steers that turn: the same saved request, marked as
    /// a steer, goes ahead of the queue (the server runs it as the next turn if it can't join). Otherwise it moves to the top
    /// and the queue goes on, also after Stop.
    func sendNow(_ id: String) async {
        guard loaded, valid, queue.needsResume != true,
              let entry = queue.entries.first(where: { $0.id == id }), !entry.needsFiles,
              entry.state == .waiting else { return }
        let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: entry.body)
        // A plan answer is taken only as a prompt of its own, never as a steer, so it moves to the top instead.
        let steering = canSteer && request?.planReview == nil
        if steering {
            guard let request, let pending = try? CloudPendingSend(request.steering),
                  queue.sendNow(id, body: pending.body) else { return }
        } else {
            queue.forgetTime(id)
            queue.moveToTop(id)
        }
        // As on the Mac, Send now also lifts a pause after Stop, even when the stream still shows the stopped turn.
        queue.resume()
        do { try await persist() } catch {
            // Undo only this change: other messages may have been queued and saved meanwhile, and a later save may have
            // caught the steer, so the undo is saved too. A reorder stays; it changes no message and the next save keeps it.
            if steering {
                queue.undoSendNow(id)
                try? await persist()
            }
            return
        }
        await drain()
    }

    func moveToTop(_ id: String) async {
        queue.moveToTop(id)
        try? await persist()
    }

    /// The account stream says the chat's queue changed.
    func receiptsChanged() async {
        receiptChanges += 1
        if case .unconfirmed = stop { await checkStop() }
        await settleLost()
        await refreshDelivered()
    }

    /// Reading settles a lost answer, so it needs no tap once the server can be reached. While the request may still
    /// land, `drain` asks by itself.
    private func settleLost() async {
        if !awaitingCheck { await check() }
    }

    func connectivityReturned() async {
        receiptChanges += 1
        unreachable = false
        maintenance = false
        tries = 0
        await checkStop()
        await settleLost()
        await composer?.retryFiles()
        await drain()
    }

    private func liveChanged(from old: AccountStreamLiveState?) {
        if live == .working || live == .waiting {
            queue.agentBegan()
            if queue.dropReplaced() { Task { try? await persist() } }
        }
        if live == .stopping {
            stopGeneration += 1
            loginWatch?.cancel()
            turnSinceStop = false
        }
        // A note about the last Stop lasts until the chat moves on: a new turn, or the newer turn ending.
        if busy, live != .stopping, !Self.running(old), stopNote == .alreadyFinished { stopNote = nil }
        if !busy, stopNote == .newerTurn { stopNote = nil }
        // A turn starting after the Stop is one Send now can join; a stream that never left the stopped turn is not.
        if busy, live != .stopping, !Self.running(old), old != nil || !waitingForIdle {
            turnSinceStop = true
            waitingForIdle = false
        }
        if live == .stopping, !queue.pausedAfterStop,
           queue.uploadingMessage != nil || queue.entries.contains(where: { $0.state == .waiting }) {
            queue.stopSeen()
            Task { try? await persist() }
        }
        guard !busy else { return }
        if liveProven() { confirmedIdle() }
        Task {
            await refreshDelivered()
            await drain()
        }
    }

    private static func running(_ state: AccountStreamLiveState?) -> Bool {
        switch state {
        case .queued, .working, .waiting: true
        case .stopping, .idle, .failed, nil: false
        }
    }

    func invalidate() {
        valid = false
        loginWatch?.cancel()
        editing = nil
        again?.cancel()
        wake?.cancel()
    }

    func savesSettled() async { _ = await lastSave?.result }

    /// Saves run in the order they were asked for, and each call returns once its snapshot is durable: `snapshot`, or
    /// the queue as it is now.
    private func persist(_ snapshot: ChatSendQueue? = nil) async throws {
        guard valid else { throw SendError.gone }
        let snapshot = snapshot ?? queue, previous = lastSave, journal = journal, key = key
        let save = Task {
            _ = await previous?.result
            #if DEBUG
            if key.workspace.account == FixtureTransport.account, !snapshot.entries.isEmpty || snapshot.upload != nil,
               FixtureTransport.fullDisk.withLock({ full in defer { full = false }; return full }) {
                throw CocoaError(.fileWriteOutOfSpace)
            }
            #endif
            try await journal.save(snapshot, for: key)
        }
        lastSave = save
        try await save.value
        if valid {
            composer?.trackUploads()
            savedQueue(self)
        }
    }
}

/// Whether the phone has a usable network path, as it changes. Queues wait offline and go when it returns.
func networkPathUpdates() -> AsyncStream<Bool> {
    #if DEBUG
    // No network on the first screen, as on the Access board's Offline.
    if ProcessInfo.processInfo.arguments.contains("-scripted-offline") { return AsyncStream { $0.yield(false) } }
    #endif
    return AsyncStream { continuation in
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { continuation.yield($0.status == .satisfied) }
        continuation.onTermination = { _ in monitor.cancel() }
        monitor.start(queue: DispatchQueue(label: "build.zeros.ios.network-path"))
    }
}

extension QueuedSend {
    /// A legacy post must omit both the feature and the count.
    func guardedBody() throws -> Data {
        guard let expectedStopCount else { return body }
        var fields = try JSONDecoder().decode([String: CloudJSONValue].self, from: body)
        fields["expectedStopCount"] = .string(expectedStopCount)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(fields)
    }
}

extension ChatSender {
    private func saveFailure(_ error: Error) -> SendError {
        composer != nil && GRDBChatCache.storageFailure(error) ? .diskFull : .notSaved
    }

    private func editRequest(_ entry: QueuedSend) -> CloudPromptRequest? {
        guard entry.needsFiles, let upload = entry.upload else {
            return try? JSONDecoder().decode(CloudPromptRequest.self, from: entry.plainBody)
        }
        return CloudPromptRequest(chatId: key.chatID, userMessageId: entry.id, agentId: upload.agent,
                                  model: upload.model, effort: upload.effort, speed: upload.speed, permissionMode: upload.permissionMode,
                                  prompt: [], startedAt: Self.milliseconds(entry.createdAt))
    }

    /// Carry a passive read across the creation of this exact chat's sender.
    func adoptStopCountIfUnknown(_ count: String, for chat: ChatCacheKey) {
        guard valid, key == chat, lastStopCount == nil, !count.isEmpty else { return }
        lastStopCount = count
    }

    /// Refresh what the next tap can use. A later read never authorizes a send retroactively.
    func prompts(_ query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        let page = try await transport.prompts(key, query: query)
        lastStopCount = page.stopCount
        return page
    }

    /// Empty means a successful answer from a server without the feature. Nil means no answer.
    func readStopCount() async -> String? { try? await stopCount() }

    private func stopCount() async throws -> String? {
        guard valid, pathOnline else { return nil }
        let query = CloudPromptListQuery(chatId: key.chatID, limit: 1, includePayload: .omitted)
        return try await prompts(query).stopCount ?? ""
    }

    /// The reason when the server will answer the same each time, as for a workspace that is gone or no longer yours.
    /// A message that waits for such an answer would wait for ever without a word. The server always names its reason. An
    /// answer without one comes from something in between, for example while the server is being replaced.
    private static func refusedForGood(_ error: any Error) -> String? {
        switch error {
        case let refusal as CloudRefusal where isFinal(refusal.status): refusal.code
        case let refusal as AuthHTTPError where isFinal(refusal.status): refusal.code
        default: nil
        }
    }

    private static func isFinal(_ status: Int) -> Bool { [400, 403, 404].contains(status) }

    func enqueue(_ upload: WaitingUpload) async throws {
        if !loaded { await load() }
        guard valid, loaded, !submitting, !queue.isFull else { throw SendError.inProgress }
        submitting = true
        defer { submitting = false }
        guard !queue.entries.contains(where: { $0.id == upload.id }) else { return }
        var entry = QueuedSend(upload: upload, createdAt: now())
        entry.expectedStopCount = upload.stopCountAtTap
        let pause = queue.pause
        savingID = upload.id
        defer { savingID = nil }
        queue.enqueue(entry)
        do { try await persist() } catch {
            queue.withdraw(entry.id, wasPaused: pause == .stop, afterError: pause == .error)
            try? await persist()
            throw saveFailure(error)
        }
        rememberFirstAgent(upload.agent, for: upload.id)
        sends += 1
        if preamble?.text == upload.preamble { preamble = nil }
    }

    func filesQueued() {
        posting = Task { await drain() }
    }

    func fileChanged(_ id: String, state: ComposerItem.State, wait: AttachmentUpdate.Wait?) -> Bool {
        guard valid, var entry = queue.entries.first(where: { $0.needsFiles && $0.upload?.items.contains { $0.id == id } == true }),
              var upload = entry.upload, let index = upload.items.firstIndex(where: { $0.id == id }) else { return false }
        if case .uploaded = upload.items[index].state { return true }
        if wait == .workspace { sleeping = true }
        if upload.items[index].state == state && wait != .workspace { return true }
        upload.items[index].state = state
        entry.upload = upload
        queue.restore(entry, at: entry.id)
        if case .uploading = state {
            if waking == entry.id { sleeping = false }
            return true
        }
        Task {
            try? await persist()
            await drain()
        }
        return true
    }

    func keepFilesOnClose() async throws {
        guard let composer else { return }
        closing = true
        defer { closing = false }
        if !loaded { await load() }
        await composer.finishRecording()
        let waiting = queue.entries
        guard !waiting.isEmpty else { return }
        if waiting.allSatisfy(\.needsFiles) {
            try await composer.keepAsDraft(waiting.compactMap(\.upload))
            for entry in waiting { _ = queue.remove(entry.id) }
        } else {
            // A mixed queue must stay together, including in a chat not yet listed by the server.
            queue.workspaceStopped()
        }
        try await persist()
    }

    /// The receipt read doesn't start the machine. A missing field means a legacy server.
    /// A failed read means we still owe the message a guard before it can go.
    private func prepareWaiting() async -> Bool {
        for row in queue.entries where row.needsStopCount == true && row.id != savingID {
            var count: String?
            do { count = try await stopCount() } catch {
                if let reason = Self.refusedForGood(error) {
                    guard valid, !closing else { return false }
                    guard queue.entries.contains(where: { $0.id == row.id && $0.needsStopCount == true }) else { continue }
                    unreachable = false
                    queue.settle(row.id, .refused(reason), at: now())
                    do { try await persist() } catch { return false }
                    continue
                }
            }
            guard valid, !closing else { return false }
            guard var entry = queue.entries.first(where: { $0.id == row.id }), entry.needsStopCount == true else { continue }
            guard let count, !count.isEmpty || (entry.expectedStopCount ?? "").isEmpty else {
                unreachable = true
                tryLater()
                return false
            }
            unreachable = false
            if count.isEmpty { entry.expectedStopCount = nil }
            entry.needsStopCount = nil
            queue.restore(entry, at: entry.id)
            if !count.isEmpty && entry.expectedStopCount != count {
                queue.workspaceStopped()
            }
            do { try await persist() } catch { return false }
        }
        guard queue.entries.contains(where: { $0.needsFiles && $0.id != savingID }) else { return true }
        finishUploads()
        do { try await persist() } catch { return false }
        return await wakeForFiles()
    }

    /// Finalize the saved row in place. A later file may finish first but cannot move ahead.
    private func finishUploads() {
        for entry in queue.entries where entry.needsFiles && entry.state == .waiting && entry.id != savingID {
            guard let upload = entry.upload,
                  upload.items.allSatisfy({ if case .uploaded = $0.state { true } else { false } }) else { continue }
            let message = ComposerMessage(upload.text, items: upload.items)
            guard message.attachments.count == upload.items.count else {
                queue.settle(entry.id, .refused("attachment_missing"), at: now())
                continue
            }
            let content = SendContent(text: message.text, prompt: message.prompt, bubble: message.bubble, names: entry.attachments)
            var options = SendOptions(agent: upload.agent, model: upload.model, effort: upload.effort,
                                      speed: upload.speed, permissionMode: upload.permissionMode)
            options.preamble = .fixed(upload.preamble.map { .saved($0, breaks: upload.sideChatBreaks) })
            guard let (pending, breaks) = try? pending(content, id: entry.id, options: options, at: entry.createdAt) else {
                queue.settle(entry.id, .refused("payload_too_large"), at: now())
                continue
            }
            queue.change(entry.id, body: pending.body, text: entry.text, attachments: entry.attachments,
                         sideChatBreaks: breaks, upload: upload)
            if let agent = chatAgent(), agent != upload.agent.rawValue {
                queue.settle(entry.id, .refused(ChatSendQueue.missingAgent), at: now())
            }
        }
    }

    /// Only the first message can start the workspace. Record that attempt before asking for it.
    private func wakeForFiles() async -> Bool {
        guard valid, !closing, !holdsQueue, queue.pause == nil, editing == nil, let composer,
              var head = queue.head, head.needsFiles, head.state == .waiting, head.needsStopCount != true,
              sleeping || composer.isAsleep() || machineStopped() else { return true }
        // Repeated progress events during startup are not a second sleep.
        if waking == head.id && !sleeping { return true }
        let live = transport as? LiveTransport
        var recover = false
        if let live, head.expectedStopCount != nil {
            let state: CloudResponseValue<CloudWorkspaceState>
            do { state = try await live.detail(key.workspace).workspace.state } catch {
                guard valid, !closing else { return false }
                if let reason = Self.refusedForGood(error) {
                    unreachable = false
                    queue.settle(head.id, .refused(reason), at: now())
                    try? await persist()
                } else {
                    unreachable = true
                    tryLater()
                }
                return false
            }
            guard valid, !closing, queue.head?.id == head.id, queue.pause == nil else { return false }
            unreachable = false
            // A bridge can still report sleep while the first start is underway.
            guard state == .known(.stopped) || state == .known(.failed) else { return false }
            recover = state == .known(.failed)
        }
        guard let current = queue.head, current.id == head.id, current.needsFiles else { return false }
        head = current
        guard head.startedWorkspace != true else {
            queue.workspaceStopped()
            try? await persist()
            return false
        }
        head.startedWorkspace = true
        queue.restore(head, at: head.id)
        waking = head.id
        sleeping = false
        do {
            try await persist()
            guard valid, !closing, queue.head?.id == head.id, queue.pause == nil else { return false }
            if let count = head.expectedStopCount, let live {
                try await live.wake(key, count: count, recover: recover)
            } else {
                try await composer.wake()
            }
            await composer.retryFiles()
        } catch {
            guard valid, queue.head?.id == head.id else { return false }
            queue.workspaceStopped()
            try? await persist()
        }
        return false
    }
}
