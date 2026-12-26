import Foundation
import Network
import Observation
import ZerosCore

/// What a new message runs with. Without the workspace's agent list it continues the chat's own agent and model.
nonisolated struct SendOptions: Equatable, Sendable {
    var agent: CloudAgentID
    var model: String?
    var effort: String?
    var permissionMode: CloudPromptPermissionMode?
    /// An answer to a plan the workspace set aside; such a message names no model, effort or mode.
    var planReview: CloudPromptPlanReview?

    init(agent: CloudAgentID = .claude, model: String? = nil, effort: String? = nil,
         permissionMode: CloudPromptPermissionMode? = nil, planReview: CloudPromptPlanReview? = nil) {
        self.agent = agent
        self.model = model
        self.effort = effort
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
        self.init(agent: agent, model: choice.model, effort: choice.effort,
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

nonisolated enum SendError: Error, Equatable {
    case empty, notSaved
    /// The message and its attachments are over the server's request limit.
    case tooLarge
    /// A message is still being saved; a second tap meanwhile would queue it twice.
    case inProgress
}

/// One chat's messages on their way from this phone. Every change is saved before anything is posted, so a relaunch
/// or a lost signal never loses a message or sends it twice. Nothing here polls: reads happen on a notice, on opening
/// the chat, or when you tap.
@MainActor @Observable
final class ChatSender {
    enum StopState: Equatable {
        case idle, stopping
        /// The Stop never left: tapping Stop again is safe.
        case failed
        /// The Stop got no answer. Check reads; it never stops again by itself.
        case unconfirmed(throughEpoch: String)
    }

    /// One quiet line under the chat after a Stop that ended nothing here, as on the Send board.
    enum StopNote: Equatable {
        /// The turn ended by itself before the Stop: nothing was cancelled.
        case alreadyFinished
        /// Another device stopped the chat first, and a turn that started after that is running: this Stop doesn't
        /// reach forward to it.
        case newerTurn
    }

    let key: ChatCacheKey
    private(set) var queue = ChatSendQueue()
    private(set) var loaded = false
    private(set) var stop = StopState.idle
    private(set) var stopNote: StopNote?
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
    /// The phone has a network path.
    var pathOnline = true
    private(set) var checking = false
    /// An answer was lost and the read that settles it hasn't started yet.
    private var awaitingCheck = false
    /// The phone is finding out whether an unconfirmed message arrived. Until that read fails, it still shows as sending:
    /// backgrounding mid-send loses the answer often, and nearly always the message arrived.
    var confirming: Bool { awaitingCheck || checking }
    /// A message is being saved. Set before the first suspension, so a second tap can't queue the same text again.
    private(set) var submitting = false
    private let transport: any ShellTransport
    private let journal: any SendJournal
    private let now: () -> Date
    private let uuid: () -> UUID
    private var draining = false
    /// The stream showed a turn start after the last Stop.
    private var turnSinceStop = false
    private var refreshing = false
    private var lastSave: Task<Void, any Error>?
    private var valid = true
    private let settleDelay: Duration
    /// Called when the server accepts one of this chat's messages.
    @ObservationIgnored var accepted: @MainActor () -> Void = {}
    /// Whether the account stream proves this chat's live state now. While it is away an idle chat and one at work
    /// look the same, so only a proven idle turn counts as already finished.
    @ObservationIgnored var liveProven: @MainActor () -> Bool = { true }
    /// Whether the machine was seen stopped after `lastLive`, which ends the turn it tells of.
    @ObservationIgnored var machineStopped: @MainActor () -> Bool = { false }
    /// The post a send started, which a later send's may replace.
    @ObservationIgnored private(set) var posting: Task<Void, Never>?

    init(key: ChatCacheKey, transport: any ShellTransport, journal: any SendJournal, now: @escaping () -> Date,
         uuid: @escaping () -> UUID, settleDelay: Duration = .seconds(3)) {
        self.settleDelay = settleDelay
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

    var canStop: Bool { atWork || queue.delivered != nil }

    /// While a Stop is on its way or unanswered, nothing new may start.
    private var holdsQueue: Bool {
        switch stop {
        case .stopping, .unconfirmed: true
        case .idle, .failed: false
        }
    }

    func card(inChat: Bool) -> SendCardStatus? {
        SendCardStatus(queue, online: pathOnline && !unreachable, live: live, inChat: inChat, held: held,
                       confirming: confirming)
    }

    /// Whether the next message must wait: a turn is running, this phone's last message hasn't finished, or a Stop
    /// or pause holds the queue.
    var held: Bool { busy || queue.delivered != nil || holdsQueue || queue.pausedAfterStop }

    func load() async {
        guard !loaded else { return }
        guard var saved = try? await journal.sendQueue(key), valid, !loaded else { return }
        saved.restored()
        queue = saved
        loaded = true
        awaitingCheck = queue.entries.contains { $0.state == .unconfirmed }
        // The saved Stop is the one to check, taken before the save: a receipt read while that runs can settle it, and
        // it still needs its check to land "Stopped by you" where you tapped it.
        if let pending = queue.pendingStop {
            stopTappedAt = queue.pendingStopAt
            stop = .unconfirmed(throughEpoch: pending)
        }
        try? await persist()
        await checkStop()
        awaitingCheck = false
        if queue.entries.contains(where: { $0.state == .unconfirmed }) { await check() }
        await refreshDelivered()
        await drain()
    }

    /// Saves the message on the phone, then sends it when the chat is free.
    func send(_ text: String, attachments: [PromptAttachment] = [], options: SendOptions) async throws {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { throw SendError.empty }
        guard !submitting else { throw SendError.inProgress }
        submitting = true
        defer { submitting = false }
        if !loaded { await load() }
        guard loaded, valid else { throw SendError.notSaved }
        let id = uuid().uuidString.lowercased()
        let created = now()
        // A plan answer is a prompt the worker only admits in prompt mode; ordinary sends leave the mode to the server.
        let request = CloudPromptRequest(chatId: key.chatID, userMessageId: id, agentId: options.agent, model: options.model,
                                         effort: options.effort, mode: options.planReview == nil ? nil : .prompt,
                                         permissionMode: options.permissionMode,
                                         planReview: options.planReview,
                                         prompt: PromptAttachment.prompt(text: trimmed, attachments: attachments),
                                         startedAt: Int((created.timeIntervalSince1970 * 1000).rounded(.down)),
                                         bubble: PromptAttachment.bubble(text: trimmed, attachments: attachments))
        let pending: CloudPendingSend
        do { pending = try CloudPendingSend(request) } catch CloudPromptValidationError.tooLarge { throw SendError.tooLarge }
        let wasPaused = queue.pausedAfterStop
        stopNote = nil
        queue.enqueue(QueuedSend(pending, id: id, text: trimmed, attachments: attachments.map(\.name), createdAt: created))
        do { try await persist() } catch {
            // Only this message comes back out: what changed while it saved stays. A later save may already hold it,
            // so the queue is saved again without it.
            if queue.withdraw(id, wasPaused: wasPaused) {
                try? await persist()
                throw SendError.notSaved
            }
            // Something began posting it since, so it is on its way after all.
            posting = Task { await drain() }
            return
        }
        // Saved: the composer can clear now, while posting goes on without it.
        posting = Task { await drain() }
    }

    /// Sends what can go now, one message at a time.
    func drain() async {
        guard loaded, valid, !draining else { return }
        draining = true
        defer { draining = false }
        while valid, !holdsQueue, let head = queue.next(busy: busy) {
            queue.begin(head.id)
            do { try await persist() } catch {
                queue.settle(head.id, .neverLeft, at: now())
                return
            }
            // A Stop seen while that was saved ended the turn a Send now was for. It hasn't left: it goes back to the
            // queue as it was and waits for Resume.
            if head.steer, queue.entries.first(where: { $0.id == head.id })?.steer == false {
                queue.settle(head.id, .neverLeft, at: now())
                try? await persist()
                return
            }
            let outcome = await transport.send(key, body: head.body)
            guard valid else { return }
            queue.settle(head.id, outcome, at: now())
            unreachable = outcome == .neverLeft
            // A lost answer still shows as sending from the moment it is known, also while it is saved: only the read
            // that settles it failing shows it as unconfirmed.
            if outcome == .lost { awaitingCheck = true }
            try? await persist()
            switch outcome {
            case .accepted:
                accepted()
                continue
            case .lost:
                // Let a request that is still on its way land before asking whether it did.
                try? await Task.sleep(for: settleDelay)
                awaitingCheck = false
                await check()
                return
            case .neverLeft, .refused: return
            }
        }
    }

    /// Asks the server whether an unconfirmed message arrived. It only reads; it never posts again.
    func check() async {
        guard valid, !checking, let entry = queue.entries.first(where: { $0.state == .unconfirmed }) else { return }
        checking = true
        defer { checking = false }
        var after = "0"
        for _ in 0..<100 {
            guard let page = try? await transport.prompts(key, query: .init(chatId: key.chatID, after: after,
                                                                             includePayload: .omitted)), valid else { return }
            if let found = page.items.first(where: { $0.receipt.userMessageId == entry.id }) {
                queue.confirm(entry.id, receipt: found.receipt, at: now())
                queue.observe(found)
                accepted()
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

    /// Reads whether the turn this phone started has ended. Only asked while one is outstanding.
    func refreshDelivered() async {
        guard valid, !refreshing, let delivered = queue.delivered else { return }
        refreshing = true
        defer { refreshing = false }
        let after = String(max(0, (Int64(delivered.sequence) ?? 1) - 1))
        guard let page = try? await transport.prompts(key, query: .init(chatId: key.chatID, after: after, limit: 1,
                                                                         includePayload: .omitted)), valid else { return }
        if let status = page.items.first { queue.observe(status) }
        queue.observe(epoch: page.epoch)
        if queue.delivered == nil { lastLive = live }
        try? await persist()
        await drain()
    }

    /// Ends the running turn at once. Queued messages stay, paused until Resume.
    func stopTurn() async {
        if !loaded { await load() }
        guard valid, loaded, stop == .idle || stop == .failed, queue.pendingStop == nil else { return }
        stop = .stopping
        stopNote = nil
        stopTappedAt = now()
        turnSinceStop = false
        // What is queued at the tap is what the Stop covers: a message sent while it gets under way means "go on". One
        // on its way then that comes back to wait is not a new one.
        let fence = queue.entries.map(\.id)
        let epoch: String
        do {
            epoch = try await transport.prompts(key, query: .init(chatId: key.chatID, limit: 1, includePayload: .omitted)).epoch
        } catch {
            stop = .failed
            // What was sent meanwhile waited only for the Stop.
            await drain()
            return
        }
        guard valid else { return }
        // The turn ended by itself while you reached for Stop: nothing runs, so nothing is stopped. What waited still
        // holds for Resume, as you asked. Only the account stream can say it ended: while it is away the Stop is sent.
        if !busy, queue.delivered == nil, liveProven() {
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
                if !busy, !queue.entries.contains(where: { !fence.contains($0.id) }) { stopNote = .alreadyFinished }
            } catch {
                // The pause holds on this phone until Resume, but unsaved a relaunch would send what waits: the Stop
                // is reported as not taken, not as a turn that had finished.
                queue.stopSeen(fence: fence)
                stop = .failed
            }
            // A message sent since the tap means "go on", as Resume would.
            await drain()
            return
        }
        queue.requestStop(through: epoch, at: stopTappedAt, fence: fence)
        do { try await persist() } catch {
            queue.withdrawStop(through: epoch)
            try? await persist()
            stop = .failed
            await drain()
            return
        }
        await sendStop(through: epoch)
        // A message sent while the Stop was out means "go on": nothing else may say the turn is over, so it goes now.
        await drain()
    }

    /// After an unanswered Stop, reads the epoch instead of stopping again.
    func checkStop() async {
        guard valid, case .unconfirmed(let sent) = stop else { return }
        stop = .stopping
        // After a relaunch the tap time is the one saved with the Stop, which `load` also keeps here for every check:
        // a receipt read can settle the Stop first, and that clears the saved one.
        let tapped = queue.pendingStopAt ?? stopTappedAt
        guard let page = try? await transport.prompts(key, query: .init(chatId: key.chatID, limit: 1, includePayload: .omitted)),
              valid else {
            if valid { stop = .unconfirmed(throughEpoch: sent) }
            return
        }
        // The epoch moved past the one the Stop named: it took.
        if let reached = Int64(page.epoch), let asked = Int64(sent), reached > asked {
            queue.markStopped(at: tapped ?? now())
            lastLive = live
        }
        queue.settleStop(epoch: page.epoch)
        stop = .idle
        try? await persist()
    }

    private func sendStop(through epoch: String) async {
        let tapped = queue.pendingStopAt ?? stopTappedAt
        do {
            let outcome = try await transport.stop(key, CloudPromptStopRequest(chatId: key.chatID, throughEpoch: epoch))
            guard valid else { return }
            switch outcome {
            case .epochAdvanced:
                queue.stopped(through: epoch)
                queue.markStopped(at: tapped ?? now())
                lastLive = live
            // The epoch the Stop named is not the chat's now: settle it as one that never arrived and offer Stop again.
            case .readEpochAndOfferStop:
                queue.settleStop(epoch: epoch)
                // A turn still stopping was stopped from somewhere else; only one that runs on is newer.
                if Self.running(live) { stopNote = .newerTurn }
            }
            stop = .idle
        } catch {
            guard valid else { return }
            stop = .unconfirmed(throughEpoch: epoch)
        }
        try? await persist()
    }

    func resume() async {
        queue.resume()
        try? await persist()
        await drain()
    }

    func retry(_ id: String) async {
        queue.retry(id)
        try? await persist()
        await drain()
    }

    /// Takes a message off the queue. Returns what it held, so Edit can put it back in the composer.
    func remove(_ id: String) async -> (text: String, attachments: [PromptAttachment])? {
        guard let index = queue.entries.firstIndex(where: { $0.id == id }), let removed = queue.remove(id) else { return nil }
        do { try await persist() } catch {
            queue.putBack(removed, at: index)
            try? await persist()
            return nil
        }
        await drain()
        // The drain can wait on a send; if access ended meanwhile, nothing goes back into the cleared composer.
        guard valid else { return nil }
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: removed.body) else { return (removed.text, []) }
        return PromptAttachment.recover(request)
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
        guard loaded, valid, let entry = queue.entries.first(where: { $0.id == id }), entry.state == .waiting else { return }
        let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: entry.body)
        // A plan answer is taken only as a prompt of its own, never as a steer, so it moves to the top instead.
        let steering = canSteer && request?.planReview == nil
        if steering {
            guard let request, let pending = try? CloudPendingSend(request.steering),
                  queue.sendNow(id, body: pending.body) else { return }
        } else {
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
    func receiptsChanged() async { await refreshDelivered() }

    func connectivityReturned() async {
        unreachable = false
        await checkStop()
        await drain()
    }

    private func liveChanged(from old: AccountStreamLiveState?) {
        if live == .stopping { turnSinceStop = false }
        // A note about the last Stop lasts until the chat moves on: a new turn, or the newer turn ending.
        if busy, live != .stopping, !Self.running(old), stopNote == .alreadyFinished { stopNote = nil }
        if !busy, stopNote == .newerTurn { stopNote = nil }
        // A turn starting after the Stop is one Send now can join; a stream that never left the stopped turn is not.
        if busy, live != .stopping, !Self.running(old) { turnSinceStop = true }
        if live == .stopping, !queue.pausedAfterStop, queue.entries.contains(where: { $0.state == .waiting }) {
            queue.stopSeen()
            Task { try? await persist() }
        }
        guard !busy else { return }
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

    func invalidate() { valid = false }

    /// Saves run in the order they were asked for, and each call returns once its snapshot is durable: `snapshot`, or
    /// the queue as it is now.
    private func persist(_ snapshot: ChatSendQueue? = nil) async throws {
        let snapshot = snapshot ?? queue, previous = lastSave, journal = journal, key = key
        let save = Task {
            _ = await previous?.result
            try await journal.save(snapshot, for: key)
        }
        lastSave = save
        try await save.value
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
