import Foundation
import Observation
import ZerosCore

/// The chat of one open session as it is shown: its page, kept up to date with the store, and the workspace's
/// background tasks.
@MainActor @Observable
final class SessionChat {
    private(set) var page: SessionPage?
    /// What the workspace says goes on in the background. `followTasks` keeps it.
    var tasks: [SessionTask] = []
    /// The run that background tasks belong to, for their output and their stop.
    @ObservationIgnored var executionID: String?
    /// The agent has answered and stays only for its background tasks, as the workspace says with their list.
    var waitsForTasks = false
    /// What else is known of the background work, and how you left its card.
    var background = SessionBackground()
    /// The newest rows as the running workspace has them. `followRows` keeps them.
    var newest = SessionNewestRows()
    /// Who wrote a message that isn't yours, by the message's id.
    var senders: [String: String] = [:]
    private(set) var mine: Set<String> = []
    /// How a message is changed that the agent has already.
    var change = SessionChange()

    @ObservationIgnored private let maker = SessionPageMaker()
    @ObservationIgnored private var senderBook: SessionSenderBook?
    private let settings: SessionChatSettings

    init(settings: SessionChatSettings = .shared) { self.settings = settings }

    /// What the agent says between its steps stands in the chat. Off, these are rows of their group.
    var showsNotes: Bool {
        get { settings.showsNotes }
        set { settings.showsNotes = newValue }
    }

    /// Keeps the page up to date for as long as the chat is on the screen.
    func follow(_ model: SessionModel) async {
        // Names come after the messages, and never hold them up.
        let naming = Task { [weak self, weak model] in
            await Self.each { [weak self, weak model] in
                model?.row?.isShared == true ? self?.messages : nil
            } does: { [weak self, weak model] messages in
                guard let self, let model else { return }
                await name(messages, model)
            }
        }
        defer { naming.cancel() }
        let source: @MainActor () -> SessionPageSource? = { [weak self, weak model] in
            guard let self, let model else { return nil }
            return SessionPageSource(model, self)
        }
        model.store.shownRows = { source()?.snapshot }
        await follow(source, desk: model.desk)
    }

    /// Makes a page for each version of the source. One is made at a time, and what changed meanwhile is made as one, so an
    /// older page never comes after a newer one.
    func follow(_ source: @escaping @MainActor () -> SessionPageSource?, desk: SessionDesk? = nil) async {
        await Self.each(source) { [maker] source in
            var next = await maker.make(source.snapshot, source.inputs)
            guard !Task.isCancelled else { return }
            if source.inputs.stopping {
                next.live = SessionLive(text: String(localized: "Stopping…"), since: nil, waits: true)
            }
            // Readers have no live connection. Announce only the result of the card they were looking at.
            if let desk, !desk.canAct, let id = self.page?.pendingID, next.pendingID != id,
               let result = source.snapshot.rows.values.first(where: { $0.msgId == id })?.result {
                desk.announce(desk.asks.historyEnding(result))
            }
            if self.page != next { self.page = next }
            if let cut = self.change.cut, source.cut != cut { self.change.cut = nil }
        }
    }

    private func name(_ messages: [String], _ model: SessionModel) async {
        let book = senderBook ?? SessionSenderBook(key: model.key, reads: model.store.transport, cache: model.scope.cache, page: model.page?.read)
        senderBook = book
        if let names = await book.look(up: messages), !Task.isCancelled, names != senders { senders = names }
        if !Task.isCancelled { mine = book.mine }
    }

    /// The ids of the messages on your side of the chat.
    private var messages: [String]? {
        page?.items.compactMap { item in if case .message(let message) = item { message.id } else { nil } }
    }

    /// Acts on a value that is read from observed models: as it is now, and again after each change until the caller lets go.
    /// What changes while it still acts is taken together. The new value isn't set yet as a change is told, so it is read a
    /// moment later.
    private static func each<Value: Equatable>(_ read: @MainActor () -> Value?, does act: @MainActor (Value) async -> Void) async {
        let (changes, changed) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        changed.yield()
        var last: Value?
        for await _ in changes {
            let value = withObservationTracking(read) { changed.yield() }
            guard let value, value != last else { continue }
            last = value
            await act(value)
        }
    }
}

/// What a page is made from, as the store has it at one moment.
nonisolated struct SessionPageSource: Equatable, Sendable {
    let snapshot: TranscriptSnapshot
    let inputs: SessionPageInputs
    /// The changed message that the rows still had, with what followed it.
    var cut: String?
}

extension SessionPageSource {
    /// Nil until the chat's rows are read.
    @MainActor init?(_ model: SessionModel, _ chat: SessionChat) {
        let sender = model.store.sender, delivered = sender.queue.delivered
        let inputs = SessionPageInputs(
            working: sender.atWork, delivered: delivered?.id,
            deliveredAt: delivered.map { Int($0.deliveredAt.timeIntervalSince1970 * 1000) },
            showsNotes: chat.showsNotes, tasks: chat.tasks, awaitsTasks: model.awaitsTasks, waitsForTasks: chat.waitsForTasks,
            waitsForYou: sender.shownLive == .waiting, waitingPlan: model.desk.waitingPlanID,
            approvedPlans: model.store.planDecisions.approvedIDs, stopping: sender.isStopping)
        guard let snapshot = model.store.transcript.value?.read.snapshot ?? model.store.openingRows else { return nil }
        self.init(history: snapshot, newest: chat.newest, cut: chat.change.cut, inputs: inputs)
    }

    /// `cut`: the message the chat begins again from. The history and the workspace's own rows lose it at different times.
    init(history: TranscriptSnapshot, newest: SessionNewestRows, cut: String?, inputs: SessionPageInputs) {
        guard let cut else {
            self.init(snapshot: newest.over(history), inputs: inputs)
            return
        }
        let before = history.ending(before: cut), whole = newest.over(before), rows = whole.ending(before: cut)
        self.init(snapshot: rows, inputs: inputs, cut: before != history || rows != whole ? cut : nil)
    }
}

/// How this iPhone shows chats, in every session alike.
@MainActor @Observable
final class SessionChatSettings {
    static let shared = SessionChatSettings()
    static let notesKey = "session.inBetweenMessages"

    @ObservationIgnored private let defaults: UserDefaults
    var showsNotes: Bool {
        didSet { if showsNotes != oldValue { defaults.set(showsNotes, forKey: Self.notesKey) } }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        showsNotes = defaults.object(forKey: Self.notesKey) == nil || defaults.bool(forKey: Self.notesKey)
    }
}
