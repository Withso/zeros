import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The line under a session's title, what you may do there, and the repository's setup above the message field.
@MainActor struct SessionNoticesTests {
    /// The sample `name`, opened as the app opens it.
    private func open(_ name: String, chat: String = SessionSample.chatID, cache: GRDBChatCache = .inMemory(), _ change: (inout SessionSample) -> Void = { _ in }) async throws -> SessionModel {
        var sample = try #require(SessionSample.chats(name))
        change(&sample)
        let app = AppDependencies(transport: SessionSampleTransport(sample, base: FixtureTransport()), credentials: { FixtureTransport.account },
                                  cache: cache, now: { .now }, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope), workspace = scope.key.workspace(SessionSampleTransport.workspaceID)
        await scope.workspaces.load()
        await scope.workspaces.openWorkspace(workspace)
        for live in sample.stream { scope.apply(.live([workspace.workspaceID: live]), visibleChat: nil) }
        let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: chat)))
        // The account lives as long as the test does.
        held.append(app)
        await store.open()
        return SessionModel(store: store, scope: scope)
    }

    @MainActor private final class Held { var apps: [AppDependencies] = []; func append(_ app: AppDependencies) { apps.append(app) } }
    private let held = Held()

    @Test func anotherDeviceStartingTheWorkspaceKeepsListsAsleepUntilRunning() async throws {
        let model = try await open("asleep")
        let server = try #require(model.store.transport as? SessionSampleTransport)
        let picking = try #require(model.makePicking())
        #expect(picking.asleep)
        for state in ["starting", "running"] {
            await server.changeWorkspaceState(state)
            await model.workspaces.refresh(model.workspace)
            #expect(model.row?.state == .known(state == "starting" ? .starting : .running))
            #expect(picking.asleep == (state == "starting"))
        }
    }

    @Test func quoteFallsBackToItsOwnFileWhenAnEarlierAnswerCannotBeFound() async throws {
        let model = try await open("chats-idle")
        let timeline = Task { await model.chat.follow(model) }
        defer { timeline.cancel() }
        for _ in 0..<500 where model.chat.page == nil { try await Task.sleep(for: .milliseconds(10)) }
        try #require(SessionTimelineState.current(model) == .chat)
        var tile = ComposerItem(id: "tile", kind: .quote, name: "quote.txt", detail: "", mimeType: "text/plain", size: 3)
        tile.quote = ComposerItem.Quote(chatID: model.key.chatID, answerID: "earlier")
        model.composer.show(ComposerText(), [tile])
        model.field.isFull = true
        model.openTile(tile.id)
        #expect(!model.field.isFull)
        #expect(model.jumpTarget == "earlier" && model.field.viewing == nil)
        model.missedJump()
        #expect(model.jumpTarget == nil && model.field.viewing == tile.id)

        model.field.viewing = nil
        model.openTile(tile.id)
        model.jump(to: "another")
        model.missedJump()
        #expect(model.field.viewing == nil)
    }

    // MARK: Notices

    @Test(arguments: ["hold", "cloud-off", "chat-closed", "teammate"])
    func aFinishedWrittenPlanNeedsTheFieldRightsAndItsAuthor(_ reason: String) async throws {
        let id = UUID().uuidString
        let model = try await open(reason == "chat-closed" ? reason : "chats-idle") {
            if reason == "teammate" {
                $0.workspace["teamWriting"] = 1
                $0.workspace["canExecute"] = true
                $0.senders = ["opening": "someone-else"]
            }
            $0.messages = [.user("Plan", id: "opening"), .agent("A plan", id: id, ["codexPlanReady": true])]
        }
        if reason == "hold" { model.scope.organization = { Self.organization(seat: "hold") } }
        if reason == "cloud-off" { model.scope.organization = { Self.organization(cloud: false) } }
        let reading = Task { await model.chat.follow(model) }
        defer { reading.cancel() }
        try await sessionWait { model.chat.page != nil }
        #expect(model.desk.front == nil && model.desk.waitingPlanID == id)
        #expect(model.chat.page?.items.contains { $0.id == id } == false)
        let stale = SessionDesk.Plan(plan: SessionPlan(markdown: "A plan"), source: .written(id))
        model.desk.answer(stale, .reject)
        #expect(model.store.planDecisions.approved(id) == nil)
    }

    @Test func aFinishedChatSaysNothing() async throws {
        let model = try await open("chats-idle")
        #expect(model.notice == nil && model.canWrite && model.page != nil)
    }

    @Test func rightsHaveTheirWordAndNoField() async throws {
        for (name, words) in [("view-only", "View only"), ("archived", "Archived")] {
            let model = try await open(name)
            #expect(model.notice?.spoken == words && !model.canWrite && model.notice?.action == nil, "\(name)")
        }
        let asleep = try await open("asleep")
        #expect(asleep.notice == nil && asleep.isAsleep && asleep.canWrite)
    }

    @Test(arguments: ["view-only", "archived", "chat-closed", "cloud-off", "hold", "unknown"])
    func aStoredQuestionNeedsNoWriteAccess(_ rights: String) async throws {
        let sample = ["cloud-off", "hold", "unknown"].contains(rights) ? "chats-idle" : rights
        let model = try await open(sample) {
            $0.live = .working
            $0.messages = [.user("Check the tests"), .tool("User input", kind: "question", input: [
                "questions": [["id": "runner", "prompt": "Which runner?", "question": "Which runner?", "options": []]],
            ], status: "in_progress")]
        }
        if rights == "cloud-off" { model.scope.organization = { Self.organization(cloud: false) } }
        if rights == "hold" { model.scope.organization = { Self.organization(seat: "hold") } }
        if rights == "unknown" { model.scope.organization = { nil } }
        let reading = Task { await model.chat.follow(model) }
        defer { reading.cancel() }
        try await sessionWait { model.chat.page != nil }
        #expect(!model.canWrite && !model.desk.canAct)
        #expect(model.listensTo == nil && model.taskWatch == .rest)
        #expect(SessionAskCards.isShown(model))
        #expect(model.status(of: model.key.chatID) == .needsYou)
        #expect(model.chat.page?.items.count == 1)
    }

    @Test func onlyAnOpenRequestBelongsInTheDock() async throws {
        let question = SessionSample.Message.tool("User input", kind: "question", input: [
            "questions": [["id": "runner", "prompt": "Which runner?", "question": "Which runner?"]],
        ], status: "in_progress", ago: 30)
        let ask = SessionSample.Message.user("Check the tests")
        let ended = SessionSample.Message.user("Check the tests", ago: 60, ["turnSummary": ["endedAt": .integer(Int64(SessionSample.time()))]])
        let command = ["command": CloudJSONValue.string("pnpm test")]
        let bash = SessionSample.Message.tool("Bash", kind: "other", input: command, status: "pending", ["nativeToolCallId": "shell"])
        let approval = SessionSample.Message.tool("Run: pnpm test", kind: "execute",
            input: ["command": "pnpm test", "approvalKind": "command"], status: "pending")
        for (rows, shown) in [
            ([ask, approval], true), ([ask, bash], true), ([ask, question], true), ([ended, question], false),
            ([ask, .raw("question", ["blocking": true, "questions": [["prompt": "Which runner?"]]])], true),
            ([ask, .raw("question", ["blocking": false, "questions": [["prompt": "Which runner?"]]])], false),
            ([ask, .raw("question", ["questions": [["prompt": "Which runner?", "answer": ["freeText": "Vitest"]]]])], false),
            ([ended, question, .agent("Resumed", ago: -1)], false),
            ([ask, .tool("Run: pnpm test", kind: "execute", input: ["approvalKind": "command"], status: "in_progress")], false),
            ([ask, question, .user("Next turn")], false), ([ask, .tool("Bash", kind: "execute", input: command, status: "pending")], false),
            ([ask, .tool("Bash", kind: "execute", input: command, status: "in_progress")], false),
        ] {
            let model = try await open("view-only") { $0.messages = rows }
            let reading = Task { await model.chat.follow(model) }
            defer { reading.cancel() }
            try await sessionWait { model.chat.page != nil }
            #expect(SessionAskCards.isShown(model) == shown)
            if shown { #expect(model.chat.page?.items.count == 1) }
        }
    }

    @Test(arguments: ["running", "cancelled", "disconnected"])
    func aSteerAtTheStartOfAFullPageNeedsTheRealOpening(_ status: String) async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let key = ChatCacheKey(workspace: owner.workspace("44444444-4444-4444-8444-444444444444"), chatID: "chat-7")
        let reader = TranscriptReader(transport: FixtureTransport(steerStatus: status), cache: GRDBChatCache.inMemory())
        let read = try await reader.read(reader.cache.read(key), count: 501, older: false)
        let snapshot = try #require(read.snapshot)
        if status == "disconnected" {
            #expect(snapshot.rows.count == 500)
            #expect(snapshot.rows[1]?.msgId == "turn-1")
            #expect(snapshot.turnOpenings[1] == nil)
            #expect(read.nextRangeRequest != nil)
        } else {
            #expect(snapshot.rows[0]?.msgId == "turn-0" || snapshot.turnOpenings[1]?.msgId == "turn-0")
        }
        let page = await SessionPageMaker().make(snapshot, .init())
        #expect((page.pendingAsk != nil) == (status == "running"))
    }

    @Test(arguments: ["", "Keep this first"])
    func wordsForTheFirstPartReturnBelowTheCurrentDraft(_ existing: String) async throws {
        let model = try await open("chats-idle")
        let ask = SessionTestAsk.question("q", .item("route"), .item("day"))
        guard case .ask(.question(let question)) = try BridgeServerFrame.parse(Data(ask.frame.utf8)) else {
            throw SessionTestError.noAsk
        }
        var draft = model.desk.draft(for: question)
        draft.write("the coast", for: question.items[0])
        draft.page = 1
        model.desk.keep(draft, for: question)
        model.composer.text = ComposerText(existing)
        model.store.asks.ended(.init(ask: .question(question), how: .ended))
        #expect(model.composer.text.string == (existing.isEmpty ? "the coast" : "Keep this first\n\nthe coast"))
    }

    @Test func aReaderHearsTheQuestionAndSeesItsAnswerWithoutLeaving() async throws {
        let app = AppDependencies(transport: FixtureTransport(viewerQuestion: true), credentials: { FixtureTransport.account },
                                  cache: GRDBChatCache.inMemory(), now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        let workspace = scope.key.workspace("44444444-4444-4444-8444-444444444444")
        await scope.workspaces.openWorkspace(workspace)
        let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: "chat-7")))
        let model = SessionModel(store: store, scope: scope)
        let before = model.desk.heard
        let reading = Task { await model.chat.follow(model) }
        defer { reading.cancel() }
        await store.shown()
        await store.open()
        try await sessionWait { model.desk.readOnlyAsk != nil }
        let heard = model.desk.heard
        #expect(model.desk.spoken(from: before, to: heard) == "Which runner should the parity tests use?")
        #expect(model.desk.spoken(from: heard, to: heard) == nil)
        await store.noticed(revision: 2)
        try await sessionWait { !model.desk.hasAsk }
        #expect(model.chat.page?.items.filter { if case .answered = $0 { true } else { false } }.count == 1)
        #expect(model.status(of: model.key.chatID) != .needsYou)
        #expect(model.notice?.spoken == "Answered on another device")
    }

    @Test func aReaderGetsTheSameFirstApprovalAndCounter() async throws {
        let model = try await open("view-only") {
            $0.messages = [.user("Check"), .raw("question", ["questions": [["prompt": "Which runner?"]]]),
                           .tool("Bash", kind: "other", status: "pending", ["nativeToolCallId": "first"]),
                           .tool("Edit", kind: "other", status: "pending", ["nativeToolCallId": "second"])]
        }
        let reading = Task { await model.chat.follow(model) }
        defer { reading.cancel() }
        try await sessionWait { model.chat.page != nil }
        #expect(model.desk.place == SessionQuestionWords.counter(0, of: 3))
        guard case .approval(let row)? = model.desk.readOnlyAsk else { throw SessionTestError.noAsk }
        #expect(row.title == "Bash" && model.chat.page?.items.count == 1)
    }

    @Test(arguments: ["completed", "failed", "cancelled", "missing"])
    func noRequestWithoutAnOpenTurn(_ status: String) async throws {
        let model = try await open("view-only") {
            $0.messages = [status == "missing" ? .user("Steer", ["steeredTurnId": "older"])
                : .user("Check", ["turnSummary": ["status": .string(status)]]),
                .raw("question", ["questions": [["prompt": "Which runner?"]]])]
        }
        let reading = Task { await model.chat.follow(model) }
        defer { reading.cancel() }
        try await sessionWait { model.chat.page != nil }
        #expect(!model.desk.hasAsk && model.status(of: model.key.chatID) != .needsYou)
    }

    @Test func anAmbiguousToolNeedsTheWorkersPermissionMark() async throws {
        let maker = SessionPageMaker()
        let opening = try SessionTestRow.message(.said("Check"), at: 0)
        for (index, state) in ["", "waiting", "allowed", "denied"].enumerated() {
            var fields: [String: Any] = ["index": 1, "msgId": "tool", "kind": "tool", "createdAt": opening.createdAt + 1,
                "payload": #"{"toolCallId":"t","title":"Inspect","toolKind":"other","status":"pending"}"#]
            if !state.isEmpty { fields["permission"] = ["state": state] }
            let tool = try JSONDecoder().decode(CloudIndexedMessage.self, from: JSONSerialization.data(withJSONObject: fields))
            let snapshot = TranscriptSnapshot(revision: index + 1, messageCount: 2, rows: [0: opening, 1: tool], historyState: nil)
            let page = await maker.make(snapshot, SessionPageInputs())
            #expect((page.pendingAsk != nil) == (state == "waiting"))
        }
    }

    @Test(arguments: ["WebFetch", "Run: ls -l", "Run: git status", "Running git status"])
    func nativePermissionsAreDifferentFromOrdinaryTools(_ title: String) async throws {
        let web = title == "WebFetch"
        let input: [String: CloudJSONValue] = switch title {
        case "WebFetch": ["url": "https://example.com", "prompt": "Read it"]
        case "Run: ls -l": ["command": "ls -l", "argv": ["ls", "-l"]]
        default: ["command": "git status"]
        }
        for status in ["pending", "in_progress"] {
            let model = try await open("view-only") {
                $0.messages = [.user("Check"), .tool(title, kind: web ? "other" : "execute", input: input, status: status,
                                                      ["nativeToolCallId": "native"])]
            }
            let reading = Task { await model.chat.follow(model) }
            defer { reading.cancel() }
            try await sessionWait { model.chat.page != nil }
            #expect(model.desk.hasAsk == (status == "pending" && title != "Running git status"))
        }
    }

    @Test func aLocalRejectionLeavesTheOtherWriterFreeToSend() async throws {
        let id = UUID().uuidString
        func writer(_ author: String) async throws -> SessionModel {
            let model = try await open("chats-idle") {
                $0.workspace["teamWriting"] = 1
                $0.workspace["canExecute"] = true
                $0.senders = ["opening": author]
                $0.messages = [.user("Plan", id: "opening"), .agent("Build this", id: id, ["codexPlanReady": true])]
            }
            await model.workspaces.loadAgentOptions(model.workspace)
            await model.composer.load()
            return model
        }
        let a = try await writer(FixtureTransport.account.accountID), b = try await writer("teammate")
        let first = Task { await a.chat.follow(a) }, second = Task { await b.chat.follow(b) }
        defer { first.cancel(); second.cancel() }
        try await sessionWait { a.desk.front != nil && b.desk.readOnlyAsk != nil }
        guard case .plan(let plan) = a.desk.front else { throw SessionTestError.noAsk }
        a.desk.answer(plan, .reject)
        #expect(!a.desk.hasAsk && b.desk.readOnlyAsk != nil && b.desk.front == nil)
        b.composer.text = ComposerText("Keep going")
        #expect(b.canWrite && b.canSendMessage)
    }

    @Test func aMarkedCodexPlanCanBeReadUntilSuperseded() async throws {
        for newer in [false, true] {
            let model = try await open("view-only") {
                $0.messages = [.user("Plan"), .agent("Build this", ["codexPlanReady": true])]
                if newer { $0.messages.append(.user("Continue")) }
            }
            let reading = Task { await model.chat.follow(model) }
            defer { reading.cancel() }
            try await sessionWait { model.chat.page != nil }
            #expect(model.desk.front == nil && model.desk.hasAsk == !newer)
        }
    }

    @Test func aPlanDotDoesNotMakeClosingOrArchivingStopAnAgent() async throws {
        let model = try await open("chats-idle") {
            $0.messages = [.user("Plan"), .agent("Build this", ["codexPlanReady": true])]
        }
        #expect(model.status(of: model.key.chatID) == .needsYou)
        #expect(!model.hasAgentAtWork(model.listedChat) && !model.hasAgentAtWork)
    }

    @Test(arguments: ["unknown", "someone", FixtureTransport.account.accountID])
    func aSharedReviewBelongsToTheSenderOfItsTurn(_ actor: String) async throws {
        let model = try await open("chats-idle") {
            $0.workspace["teamWriting"] = 1
            $0.workspace["canExecute"] = true
            if actor != "unknown" { $0.senders = ["opening": actor] }
            $0.messages = [.user("Plan", id: "opening"), .tool("ExitPlanMode", kind: "switch_mode", input: ["plan": "Build"],
                output: ["zerosPlanReview": "99999999-9999-4999-8999-999999999999"], status: "pending")]
        }
        let reading = Task { await model.chat.follow(model) }
        defer { reading.cancel() }
        try await sessionWait { model.chat.page != nil }
        let mine = actor == FixtureTransport.account.accountID
        if mine { try await sessionWait { model.desk.front != nil } }
        await sessionSettle()
        #expect(model.desk.hasAsk && (model.desk.front != nil) == mine)
    }

    /// A workspace that needs a newer app opens on its chat, to read.
    @Test func aWorkspaceForANewerAppCanBeRead() async throws {
        let app = AppDependencies(transport: FixtureTransport(), credentials: { FixtureTransport.account },
                                  cache: GRDBChatCache.inMemory(), now: { .now }, uuid: UUID.init)
        await app.session.open()
        held.append(app)
        let scope = try #require(app.session.scope)
        for id in [FixtureTransport.teamLinkID, FixtureTransport.refusedLinkID] {
            let workspace = scope.key.workspace(id)
            await scope.workspaces.openWorkspace(workspace)
            let chats = try #require(scope.workspaces.sessions(in: workspace)?.value?.chats)
            let chat = try #require(SessionOpening.chat(of: chats, waiting: [], last: nil))
            let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: chat)))
            await store.open()
            let model = SessionModel(store: store, scope: scope)
            #expect(model.notice?.spoken == "Not available in this version" && !model.canWrite && model.page != nil)
        }
    }

    /// Only the connection's notices pass by themselves, so they come before what you may do here.
    @Test func theConnectionComesFirst() async throws {
        let model = try await open("view-only")
        model.scope.chats.connection.network(online: false)
        #expect(model.notice?.spoken == "Offline" && !model.canWrite)
        model.scope.chats.connection.network(online: true)
        #expect(model.notice?.spoken == "View only")
    }

    @Test func aLostConnectionShowsOnlyAfterAWhile() async throws {
        let model = try await open("chats-idle")
        model.scope.chats.connection.stream(away: true)
        #expect(model.notice == nil)
        #expect(!model.scope.chats.connection.reconnecting)
    }

    @Test func anOrganizationWithoutCloudCanOnlyBeRead() async throws {
        let model = try await open("chats-idle")
        let mine = try #require(model.scope.organization())
        #expect(mine.workspaceCapabilities.cloud)
        model.scope.organization = { Self.organization(cloud: false) }
        #expect(model.notice?.spoken == "Cloud workspaces are off" && !model.canWrite)
        // A seat on hold reads and doesn't write, whatever the workspace's own rights say.
        model.scope.organization = { Self.organization(seat: "hold") }
        #expect(model.notice?.spoken == "View only" && !model.canWrite)
    }

    private static func organization(cloud: Bool = true, seat: String = "pro") -> CloudOrganizationSummary? {
        try? JSONDecoder().decode(CloudOrganizationSummary.self, from: Data(#"""
        {"id": "o", "slug": "o", "name": "O", "role": "member", "isPersonal": false, "seat": "\#(seat)",
         "workspaceCapabilities": {"local": true, "cloud": \#(cloud)}, "teamCapabilities": {"multiple": true, "canCreate": true}}
        """#.utf8))
    }

    @Test func anUnansweredReadSaysSoUntilATapBringsTheNews() async throws {
        let model = try await open("not-up-to-date")
        #expect(model.notice == nil, "The chat was read a moment ago")
        await model.store.open()
        let notice = try #require(model.notice)
        #expect(notice.spoken == "Not up to date" && notice.action != nil && notice.action?.title == nil)
        await model.store.open(older: true)
        #expect(model.notice?.id == notice.id, "Reading earlier messages didn't bring the news")
    }

    @Test func aClosedChatIsNamedWithUndoAndOnlyItsNameCanBeCut() async throws {
        let model = try await open("chats-idle")
        let chat = try #require(model.openChats.first { $0.title == "Bottom bar" })
        await model.closeNow(chat)
        let notice = try #require(model.notice)
        #expect(notice.spoken == "“Bottom bar” closed" && notice.name == "Bottom bar" && notice.action?.title == "Undo")
        #expect(!model.openChats.contains { $0.id == chat.id })
        notice.action?.run()
        while model.closedChats.contains(where: { $0.id == chat.id }) { await Task.yield() }
        #expect(model.openChats.contains { $0.id == chat.id } && model.notice == nil)
    }

    @Test func aClosedChatThatIsReadCanBeOpenedAgain() async throws {
        let model = try await open("chats", chat: "try-the-glass-bar")
        let notice = try #require(model.notice)
        #expect(notice.spoken == "Closed" && notice.action?.title == "Open again" && !model.canWrite)
        notice.action?.run()
        while model.isClosed { await Task.yield() }
        #expect(model.notice == nil && model.canWrite)
    }

    // MARK: Setup

    @Test func theSetupShowsWhileItRunsAndWhenItFailed() async throws {
        let running = try await open("setup-running")
        guard case .running(let since) = running.setupStage else { Issue.record("The setup doesn’t run"); return }
        #expect((40...60).contains(Date().timeIntervalSince(since)))
        #expect(SessionSetupLine.isShown(running))
        let failed = try await open("setup-failed")
        #expect(failed.setupStage == .failed)
        #expect(try await open("chats-idle").setupStage == nil)
    }

    @Test func theFailureStaysAcrossMessagesAndChatsUntilSetupSucceeds() async throws {
        let written = try await open("setup-failed") { $0.messages.append(.user("never mind, go on", ago: 1)) }
        #expect(written.setupStage == .failed)
        let later = try await open("setup-failed") { $0.chat = ["createdAt": .integer(Int64(SessionSample.time()))] }
        #expect(later.setupStage == .failed)
        #expect(try await open("setup-failed", chat: "not-sent-yet").setupStage == .failed)
        #expect(try await open("setup-failed") { $0.workspace["readOnly"] = true; $0.workspace["canExecute"] = false }.setupStage == nil)
    }

    @Test func whatItPrintsReadsLikeATerminal() async throws {
        let model = try await open("setup-failed")
        await model.work.setup.follow()
        let lines = model.work.setup.lines
        #expect(lines.prefix(3) == ["Lockfile is up to date, resolution step is skipped", "Progress: resolved 412, reused 398", "dependencies:"])
        #expect(lines.last == "ELIFECYCLE  Command failed with exit code 1.")
        #expect(model.work.setup.info?.command == "pnpm install && pnpm prepare")
    }

    @Test func setupRetryUsesTheFailedAttemptAndNeverAlsoSendsAMessage() async throws {
        let model = try await open("setup-failed")
        await model.store.sender.load()
        let row = try #require(model.row), prior = try #require(row.setup?.startedAt)
        var calls = 0
        model.workspaces.ask = { _, op, params in
            if op == "workspace.setupInfo" {
                return ["hasCommand": true, "state": "passed", "log": "All set", "truncated": false]
            }
            #expect(op == "workspace.rerunSetup")
            #expect(params["repository"] == .string(row.repository))
            #expect(params["expectedStartedAt"] == .integer(Int64(prior)))
            calls += 1
            return ["startedAt": .integer(Int64(prior + 1000))]
        }
        model.repairSetup()
        model.repairSetup()
        while model.work.setup.giving { await Task.yield() }
        await model.work.setup.read()
        #expect(calls == 1)
        #expect(model.store.sender.queue.isEmpty)
        #expect(model.setupStage == nil)
    }

    @Test func aStoppedRetryIsStillAFailureAfterRelaunch() async throws {
        let cache = GRDBChatCache.inMemory()
        let model = try await open("setup-failed", cache: cache)
        let start = try #require(model.row?.setup?.startedAt) + 1000
        model.workspaces.ask = { _, op, _ in
            if op == "workspace.rerunSetup" { return ["startedAt": .integer(Int64(start))] }
            return ["hasCommand": true, "state": "stopped"]
        }
        _ = await model.work.setup.retryTask()
        #expect(model.setupStage == .failed)
        for state in ["interrupted", "running", "succeeded"] {
            let next = try await open("setup-failed", cache: cache) {
                $0.workspace["setup"] = ["state": .string(state), "startedAt": .integer(Int64(start))]
            }
            next.workspaces.ask = { _, _, _ in ["hasCommand": true, "state": "stopped"] }
            await next.work.setup.read()
            #expect(next.setupStage == (state == "succeeded" ? nil : .failed))
        }
    }

    @Test func aSuccessMovesToTheNextFailedRepository() async throws {
        let model = try await open("setup-failed") {
            $0.workspace["repositories"] = .array(["first", "second"].enumerated().map { index, name in
                ["repository": .string("example/" + name), "checkoutPath": .string(name), "branch": "work",
                 "baseBranch": "main", "setup": ["state": "failed", "startedAt": .integer(Int64(100 + index))]]
            })
        }
        var tried: [CloudJSONValue] = []
        model.workspaces.ask = { _, op, params in
            if op == "workspace.setupInfo" { return ["hasCommand": true, "state": "passed"] }
            tried.append(params["repository"] ?? .null)
            return ["startedAt": 300]
        }
        for _ in 0..<2 {
            #expect(model.setupStage == .failed)
            model.repairSetup()
            while model.work.setup.giving { await Task.yield() }
        }
        #expect(tried == ["example/first", "example/second"])
        #expect(model.setupStage == nil)
    }

    @Test func setupBusyOrALostAnswerNeverHandsTheLogToTheAgent() async throws {
        for error in [WorkspaceRequestFailure.refused(code: "SETUP_BUSY", message: "Busy"), .noAnswer(mayHaveRun: true)] {
            let model = try await open("setup-failed")
            await model.store.sender.load()
            model.workspaces.ask = { _, _, _ in throw error }
            model.repairSetup()
            while model.work.setup.giving { await Task.yield() }
            #expect(model.store.sender.queue.isEmpty)
            #expect(model.setupStage == .failed)
        }
    }

    @Test func anOlderWorkspaceGetsTheLogAndKeepsTheCard() async throws {
        // The agent works, so the task waits its turn like any message.
        let model = try await open("setup-failed")
        await model.workspaces.loadAgentOptions(model.workspace)
        await model.store.sender.load()
        let ask = model.workspaces.ask
        model.workspaces.ask = { workspace, op, params in
            if op == "workspace.rerunSetup" {
                throw WorkspaceRequestFailure.refused(code: "CLOUD_V2_UNSUPPORTED", message: "Unsupported")
            }
            return try await ask(workspace, op, params)
        }
        model.repairSetup()
        while model.work.setup.giving { await Task.yield() }
        #expect(model.setupStage == .failed && model.work.problem == nil)
        let task = try #require(model.store.sender.queue.entries.first)
        #expect(task.text == "Try the setup again")
        #expect(String(decoding: task.body, as: UTF8.self).contains("Cannot find module 'sharp'"))
    }

    /// One setup of a workspace, with a computer whose answers the test gives.
    @MainActor private final class Computer {
        var status: String? = "running"
        var startedAt = 1_000
        var answer: Result<CloudJSONValue, any Error> = .failure(WorkspaceRequestFailure.asleep)
        private(set) var asked = 0
        private let base: CloudWorkspaceDocument

        init(_ document: CloudWorkspaceDocument?) throws { base = try #require(document) }

        var document: CloudWorkspaceDocument? {
            guard case .object(var row)? = try? JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(base)) else { return nil }
            row["setup"] = status.map { ["state": .string($0), "startedAt": .integer(Int64(startedAt))] } ?? .null
            return try? JSONDecoder().decode(CloudWorkspaceDocument.self, from: JSONEncoder().encode(row))
        }

        func ask(_ op: String, _ params: [String: CloudJSONValue]) throws -> CloudJSONValue {
            #expect(op == "workspace.setupInfo" && params["workspaceId"] == "w")
            asked += 1
            return try answer.get()
        }

        static func info(_ state: String, _ log: String = "") -> Result<CloudJSONValue, any Error> {
            .success(["hasCommand": true, "command": "make", "state": .string(state), "log": .string(log), "truncated": false])
        }
    }

    private func setup(_ computer: Computer) -> SetupWork {
        SetupWork(workspaceID: "w", document: { computer.document }, ask: { try computer.ask($0, $1) })
    }

    /// The document says it a moment later than the computer that ran it.
    @Test func theComputerKnowsFirstThatItEnded() async throws {
        let computer = try Computer(await open("chats-idle").row), setup = setup(computer)
        #expect(setup.stage == .running(since: Date(timeIntervalSince1970: 1)))
        for (state, stage) in [("passed", nil), ("stopped", nil), ("failed", SetupWork.Stage.failed)] as [(String, SetupWork.Stage?)] {
            computer.answer = Computer.info(state)
            await setup.read()
            #expect(setup.stage == stage, "\(state)")
        }
        #expect(setup.stage == .failed)
        // Another run of it is news again.
        computer.startedAt = 9_000
        #expect(setup.stage == .running(since: Date(timeIntervalSince1970: 9)))
        computer.status = "succeeded"
        #expect(setup.stage == nil)
    }

    @Test func aSleepingComputerIsAskedOnceAndABrokenLineSaysSo() async throws {
        let computer = try Computer(await open("chats-idle").row), setup = setup(computer)
        await setup.follow()
        #expect(setup.asleep && !setup.missed && computer.asked == 1)
        computer.answer = .failure(WorkspaceRequestFailure.noAnswer(mayHaveRun: false))
        await setup.follow()
        #expect(!setup.asleep && setup.missed && computer.asked == 2)
        computer.answer = Computer.info("failed", "one\ntwo\n\n")
        await setup.follow()
        #expect(!setup.missed && setup.lines == ["one", "two"])
        // What was read stays when a later read fails.
        computer.answer = .failure(WorkspaceRequestFailure.noAnswer(mayHaveRun: false))
        await setup.read()
        #expect(setup.missed && setup.lines == ["one", "two"])
        let task = await setup.task()
        #expect(task.text.contains("two") && task.bubble == "Try the setup again")
    }
}

private extension SessionSampleTransport {
    func changeWorkspaceState(_ state: String) { changes["state"] = .string(state) }
}
