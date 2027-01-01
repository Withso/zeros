import Foundation
import Testing
@testable import Zeros
import ZerosCore

/// The queue card's words and rows, and where the chat says that the agent was stopped.
@MainActor struct SessionQueueTests {
    private let now = Date(timeIntervalSince1970: 1_790_000_000)

    private func send(_ id: String, text: String? = nil, attachments: [String] = []) throws -> QueuedSend {
        let request = CloudPromptRequest(chatId: "chat", userMessageId: id, agentId: .claude,
                                         prompt: [.text(text: text ?? id, annotations: nil)], startedAt: 1_790_000_000_000)
        return QueuedSend(try CloudPendingSend(request), id: id, text: text ?? id, attachments: attachments, createdAt: now)
    }

    private func receipt(_ id: String, state: String) throws -> CloudPromptReceipt {
        try JSONDecoder().decode(CloudPromptReceipt.self, from: Data("""
        {"workspaceId":"00000000-0000-4000-8000-000000000001","chatId":"chat","userMessageId":"\(id)","sequence":"7",
         "epoch":"3","acceptedAt":"2026-12-12T10:00:00.000Z","workspaceState":"\(state)"}
        """.utf8))
    }

    private func queue(_ ids: String...) throws -> ChatSendQueue {
        var queue = ChatSendQueue()
        for id in ids { queue.enqueue(try send(id)) }
        return queue
    }

    private func words(_ queue: ChatSendQueue, why: String? = nil,
                       _ change: (inout SendQueueFace.Surroundings) -> Void = { _ in }) throws -> SessionQueueWords {
        var surroundings = SendQueueFace.Surroundings()
        change(&surroundings)
        return SessionQueueWords(try #require(SendQueueFace(queue, surroundings)), why: why, isFull: queue.isFull)
    }

    // MARK: Words

    @Test func aWaitThatEndsByItselfHasTheLoaderAndNoButton() throws {
        let agent = try words(queue("a", "b", "c"))
        #expect(agent.title == "3 queued messages" && agent.line == "Sends when the agent is done")
        #expect(!agent.isReason && !agent.loads && !agent.isBad && agent.button == nil)

        let offline = try words(queue("a", "b")) { $0.online = false }
        #expect(offline.line == "Waiting for connection" && offline.isReason && offline.loads && offline.button == nil)
        let updated = try words(queue("a", "b")) { $0.maintenance = true }
        #expect(updated.line == "Waiting for Zeros" && updated.loads && !updated.isBad)
        let asleep = try words(queue("a", "b")) { ($0.held, $0.running) = (false, false) }
        #expect(asleep.line == "Waiting for the workspace" && asleep.loads)
    }

    @Test func onlyTheOpeningPromptKeepsTheWaitingCardThroughAdmission() throws {
        for queue in [try queue("first"), try queue("first", "next")] {
            let face = try #require(SendQueueFace(queue, .init()))
            let waiting = SessionQueueWords(face, why: nil, isFull: false, openingID: "first")
            #expect(waiting.isReason && waiting.loads && waiting.line == "Waiting for the workspace")
            let rows = SessionQueuedMessage.waiting(in: queue, .init())
            #expect(SessionWaitingPreview(rows.map(\.words)).lines == queue.entries.map(\.text))
            let other = SessionQueueWords(face, why: nil, isFull: false, openingID: "other")
            #expect(!other.isReason && !other.loads && other.line == "Sends when the agent is done")
        }
    }

    @Test func aPauseHasResume() throws {
        var stopped = try queue("a", "b")
        stopped.stopSeen()
        let words = try words(stopped)
        #expect(words.line == "Paused after Stop" && words.button == "Resume" && !words.isBad && !words.loads)
    }

    @Test func aPausePreviewsTheFirstThreeInOrderIncludingFiles() throws {
        var stopped = try queue("a", "b")
        stopped.enqueue(try send("photo", text: "", attachments: ["photo.png"]))
        stopped.enqueue(try send("d"))
        stopped.enqueue(try send("e"))
        stopped.stopSeen()
        let rows = SessionQueuedMessage.waiting(in: stopped, .init())
        let preview = SessionWaitingPreview(rows.map(\.words))
        #expect(preview.lines == ["a", "b", "photo.png"])
        #expect(preview.more == "2 more")
        #expect(SessionWaitingPreview(["a", "a", "b"]).more == nil)
        #expect(SessionWaitingPreview(["a", "a"]).lines == ["a", "a"])
        #expect(rows.count == 5)
    }

    @Test func aBlockingQueueStandsAloneWhileTheAgentQueueStillSharesTheDock() throws {
        let shown: Set<SessionDockPlan.Slot> = [.queue, .background, .setup, .pullRequest]
        let sends = try queue("a")
        let offline = try words(sends) { $0.online = false }
        let agent = try words(sends)
        for writing in [true, false] {
            let plan = SessionDockPlan(shown: shown, writing: writing, waiting: offline.isReason)
            #expect(plan.items == [.init(slot: .queue, form: writing ? .small : .full)])
        }
        let shared = SessionDockPlan(shown: shown, writing: false, waiting: agent.isReason)
        #expect(shared.items.map(\.slot) == [.background, .queue])
        let hint = SessionDockPlan(shown: shown.union([.error]), writing: false, waiting: true, errorIsHint: true)
        #expect(hint.items.map(\.slot) == [.queue])
        for priority in [SessionDockPlan.Slot.ask, .error] {
            let plan = SessionDockPlan(shown: shown.union([priority]), writing: false, waiting: true)
            #expect(plan.items.map(\.slot) == [priority])
        }
    }

    @Test func whatNeedsYouIsRedWithItsButton() throws {
        var lost = try queue("a")
        lost.begin("a")
        lost.settle("a", .lost, at: now)
        let check = try words(lost)
        #expect(check.line == "Not sure if it arrived" && check.isBad && !check.loads && check.button == "Check")

        var refused = try queue("a")
        refused.begin("a")
        refused.settle("a", .refused("agent_credentials_unavailable"), at: now)
        let unknown = try words(refused)
        #expect(unknown.line == "Couldn’t be sent" && unknown.isBad && unknown.button == "Try again")
        let known = try words(refused, why: "Cursor isn’t set up") { $0.canChooseAgent = true }
        #expect(known.line == "Cursor isn’t set up" && known.button == "Choose an agent")

        var creator = try queue("a")
        creator.begin("a")
        creator.settle("a", .refused(CloudSendOutcome.creatorLoginRequired), at: now)
        #expect(try words(creator, why: "Maya has to connect Claude Code").button == nil)
    }

    @Test func aMissingCreatorLoginKeepsTheCardAfterTheNextCheck() async throws {
        let sample = try #require(SessionSample.asks("asks-148"))
        let server = SessionSampleTransport(sample, base: FixtureTransport())
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account },
                                  cache: GRDBChatCache.inMemory(), now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        defer { scope.invalidate() }
        await scope.workspaces.load()
        let workspace = scope.key.workspace(SessionSampleTransport.workspaceID)
        await scope.workspaces.openWorkspace(workspace)
        let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)))
        let model = SessionModel(store: store, scope: scope)
        try #require(model.desk.canAct)
        let sender = store.sender
        let text = try #require(sample.queued.first)
        try await sender.send(text, options: SendOptions())
        await sender.posting?.value
        try #require(sender.loginWatch != nil)
        sender.choices = nil
        try await sessionWait(8) { sender.choices != nil }
        let claude = try #require(sender.choices?.agent("claude"))
        #expect(!claude.available && claude.defaultModel == nil && claude.models.isEmpty)
        #expect(model.desk.queue?.wait == .refused(CloudSendOutcome.creatorLoginRequired))
        #expect(await server.lastSentText == nil)
    }

    @Test func aFullQueueSaysHowToMakeRoomUnlessItNeedsYou() throws {
        var full = ChatSendQueue()
        for index in 0..<ChatSendQueue.limit { full.enqueue(try send("m\(index)")) }
        let room = "Send or delete one before you add more."
        let words = try words(full)
        #expect(words.title == "20 queued messages" && words.line == room && words.isReason)
        let offline = try self.words(full) { $0.online = false }
        #expect(offline.line == room && !offline.loads)

        // The first one is on its way, so nineteen wait and there is room in a moment.
        let going = try self.words(full) { $0.held = false }
        #expect(going.title == "19 queued messages" && going.line == "Sends when the agent is done")

        full.stopSeen()
        #expect(try self.words(full).line == "Paused after Stop")
    }

    // MARK: Rows

    @Test func theMessageTheServerHasComesFirstAndCanOnlyBeCopied() throws {
        var queue = try queue("a", "b", "c")
        queue.begin("a")
        queue.settle("a", .accepted(try receipt("a", state: "starting")), at: now)
        let surroundings = SendQueueFace.Surroundings()
        let rows = SessionQueuedMessage.waiting(in: queue, surroundings)
        #expect(rows.map(\.id) == ["a", "b", "c"])
        #expect(rows.count == SendQueueFace(queue, surroundings)?.count)
        let held = try #require(rows.first)
        #expect(!held.movable && !held.canSendNow && !held.canChange && !held.canDelete && !held.canGoFirst)
        #expect(rows[1].movable && rows[1].canSendNow && rows[1].canChange && rows[1].canDelete)
        // It already is the phone's first one.
        #expect(!rows[1].canGoFirst && rows[2].canGoFirst)
        #expect(rows.step("b", up: true) == nil)
        #expect(rows.step("b", up: false) == .move("b", to: 1))
    }

    @Test func aMessageThatMayHaveArrivedStaysAsItIs() throws {
        var queue = try queue("a", "b")
        queue.begin("a")
        queue.settle("a", .lost, at: now)
        let rows = SessionQueuedMessage.waiting(in: queue, .init())
        #expect(!rows[0].movable && !rows[0].canSendNow && !rows[0].canChange && !rows[0].canDelete)
        // Alone behind it there is nothing to change places with, and nothing may go ahead of it.
        #expect(!rows[1].movable && !rows[1].canGoFirst && rows[1].canSendNow)
    }

    @Test func aRefusedSendNowIsAnOrdinaryMessageAgain() throws {
        var queue = try queue("a", "b")
        queue.sendNow("b", body: try send("b").body)
        queue.begin("b")
        queue.settle("b", .refused("http_422"), at: now)
        let row = try #require(SessionQueuedMessage.waiting(in: queue, .init()).last)
        #expect(row.id == "b" && row.canDelete && row.canChange && row.movable && !row.canSendNow)
    }

    @Test func aFileWithoutWordsShowsItsName() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a", text: "", attachments: ["Screenshot.png"]))
        #expect(SessionQueuedMessage.waiting(in: queue, .init()).first?.words == "Screenshot.png")
    }

    /// Every drag in the card ends in the order the list showed, also while the chat already draws the first message.
    @Test(arguments: [true, false]) func aDragEndsWhereYouLetGo(held: Bool) throws {
        var surroundings = SendQueueFace.Surroundings()
        surroundings.held = held
        let queue = try queue("a", "b", "c", "d")
        let rows = SessionQueuedMessage.waiting(in: queue, surroundings)
        #expect(rows.count == (held ? 4 : 3))
        for index in rows.indices {
            for offset in 0...rows.count {
                var expected = rows.map(\.id)
                expected.insert(expected.remove(at: index), at: offset > index ? offset - 1 : offset)
                guard let action = rows.move(from: index, to: offset) else {
                    #expect(expected == rows.map(\.id))
                    continue
                }
                guard case .move(let id, let place) = action else { Issue.record("not a move"); return }
                var moved = queue
                moved.move(id, to: place)
                #expect(moved.entries.map(\.id).suffix(rows.count) == expected[...])
            }
        }
    }

    // MARK: Stopped

    private func turn(_ entries: [(String, Int?)], cancelled: Bool = false, endedAt: Int? = nil) -> SessionStopMarks.Turn {
        .init(entries: entries.map { .init(id: $0.0, at: $0.1.map { $0 * 1000 }) }, cancelled: cancelled,
              endedAt: endedAt.map { $0 * 1000 })
    }

    private func at(_ seconds: Double) -> Date { Date(timeIntervalSince1970: seconds) }

    @Test func yourStopStandsAfterWhatTheAgentWroteBeforeIt() {
        let turns = [turn([("me1", 10), ("a1", 20)]), turn([("me2", 30), ("a2", 40), ("a3", 50)])]
        #expect(SessionStopMarks.marks(turns: turns, stops: [at(45)], elsewhere: []) == ["a2": .byYou])
        #expect(SessionStopMarks.marks(turns: turns, stops: [at(25), at(60)], elsewhere: []) == ["a1": .byYou, "a3": .byYou])
        // Before everything that is loaded, or in a turn whose times aren't known: nowhere rather than in a wrong place.
        #expect(SessionStopMarks.marks(turns: turns, stops: [at(5)], elsewhere: []).isEmpty)
        #expect(SessionStopMarks.marks(turns: [turn([("me", nil)])], stops: [at(5)], elsewhere: []).isEmpty)
    }

    @Test func whatTheAgentWroteUntilItReallyStoppedStandsAboveTheLine() {
        let stopped = turn([("me", 30), ("a", 40), ("late", 46), ("background", 90)], cancelled: true, endedAt: 47)
        #expect(SessionStopMarks.marks(turns: [stopped], stops: [at(45)], elsewhere: []) == ["late": .byYou])
        // Two Stops in one turn are one line.
        #expect(SessionStopMarks.marks(turns: [stopped], stops: [at(35), at(45)], elsewhere: []) == ["late": .byYou])
    }

    /// The message's row was stored after the tap.
    @Test func aStopWhileYourMessageIsOnItsWayEndsItsTurn() {
        let first = turn([("me1", 10), ("a1", 20)], endedAt: 21), stopped = turn([("me2", 30)], cancelled: true, endedAt: 31)
        #expect(SessionStopMarks.marks(turns: [first, stopped], stops: [at(29.5)], elsewhere: []) == ["me2": .byYou])
        #expect(SessionStopMarks.marks(turns: [stopped], stops: [at(29.5)], elsewhere: []) == ["me2": .byYou])
        // Another device ended that one: yours came just as the turn before it was done.
        #expect(SessionStopMarks.marks(turns: [first, stopped], stops: [at(29.5)], elsewhere: ["me2"]) == ["a1": .byYou, "me2": .elsewhere])
        // Long before it, or with a turn of its own to end, it is another one.
        #expect(SessionStopMarks.marks(turns: [first, stopped], stops: [at(18)], elsewhere: []) == ["a1": .byYou, "me2": .stopped])
        let both = [turn([("me1", 10), ("a1", 20)], cancelled: true, endedAt: 29), stopped]
        #expect(SessionStopMarks.marks(turns: both, stops: [at(28)], elsewhere: []) == ["a1": .byYou, "me2": .stopped])
    }

    @Test func aCancelledTurnWithoutYourStopSaysOnlyWhatIsKnown() {
        let cancelled = turn([("me1", 10), ("a1", 20)], cancelled: true, endedAt: 21)
        let next = turn([("me2", 30), ("a2", 40)], endedAt: 41)
        #expect(SessionStopMarks.marks(turns: [cancelled, next], stops: [], elsewhere: []) == ["a1": .stopped])
        #expect(SessionStopMarks.marks(turns: [cancelled, next], stops: [], elsewhere: ["me1"]) == ["a1": .elsewhere])
        // A turn that wasn't cancelled has no line, whatever this phone heard.
        #expect(SessionStopMarks.marks(turns: [cancelled, next], stops: [], elsewhere: ["me2"]) == ["a1": .stopped])
        // Your own Stop wins.
        #expect(SessionStopMarks.marks(turns: [cancelled, next], stops: [at(20.5)], elsewhere: ["me1"]) == ["a1": .byYou])
        // Stopped before the agent wrote anything.
        let unanswered = turn([("me", 10)], cancelled: true)
        #expect(SessionStopMarks.marks(turns: [unanswered], stops: [], elsewhere: []) == ["me": .stopped])
    }

    @Test func theLinesAndThePillSayWhatHappened() {
        #expect(SessionStopMarks.Words.byYou.text == "Stopped by you")
        #expect(SessionStopMarks.Words.elsewhere.text == "Stopped on another device")
        #expect(SessionStopMarks.Words.stopped.text == "Stopped")
        #expect(SessionStopNotice(.alreadyFinished).text == "Already finished")
        #expect(SessionStopNotice(.newerTurn).text == "A newer turn runs")
    }
}
