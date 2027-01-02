import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What the Session screen asks of the live connection: which cards it shows, what it keeps of yours, and what it says once an
/// ask is over, also when the workspace refuses, says nothing, or the socket closes in between.
@MainActor struct SessionAskConnectionTests {
    private let server: SessionTestServer
    private let heard = Heard()

    init() { server = SessionTestServer() }

    private var worker: SessionTestWorker { server.worker }

    /// What the connection told the screen.
    @MainActor private final class Heard {
        var said: [String] = []
        var endings: [LiveAskSession.Ending.How] = []
        /// The words still kept for the question as its end was told.
        var kept: [String?] = []
    }

    private func connection() -> LiveAskConnection {
        let connection = LiveAskConnection(transport: server, now: { Date(timeIntervalSince1970: 1) }, uuid: { UUID() })
        connection.says = { [heard] in heard.said.append($0) }
        connection.ended = { [heard, weak connection] ending in
            heard.endings.append(ending.how)
            guard case .question(let question) = ending.ask, let item = question.items.first else { return }
            heard.kept.append(connection?.kept(for: question).words[item.id])
        }
        return connection
    }

    private func listen(_ connection: LiveAskConnection) async throws -> Task<Void, Never> {
        let run = Task { await connection.run(SessionTestServer.key, agentId: "claude") }
        try await sessionWait { connection.session?.executionId != nil }
        return run
    }

    /// The question, once it is on screen.
    private func asked(_ connection: LiveAskConnection, _ ask: SessionTestAsk) async throws -> LiveQuestion {
        worker.ask(ask)
        try await sessionWait { connection.asks.contains { $0.id == "q:" + ask.id } }
        guard case .question(let question)? = connection.asks.first(where: { $0.id == "q:" + ask.id }) else { throw SessionTestError.noAsk }
        return question
    }

    private func approval(_ connection: LiveAskConnection, _ ask: SessionTestAsk) async throws -> LiveApproval {
        worker.ask(ask)
        try await sessionWait { connection.asks.contains { $0.id == "p:" + ask.id } }
        guard case .approval(let approval)? = connection.asks.first(where: { $0.id == "p:" + ask.id }) else { throw SessionTestError.noAsk }
        return approval
    }

    private func write(_ text: String, to question: LiveQuestion, _ connection: LiveAskConnection) throws {
        var draft = connection.kept(for: question)
        draft.write(text, for: try #require(question.items.first))
        connection.keep(draft, for: question)
        connection.answer(.answer(question, try #require(draft.answers(to: question))))
    }

    /// The socket closes, and the next one has opened the session.
    private func reconnect(_ connection: LiveAskConnection) async throws {
        let before = worker.sockets
        worker.drop()
        try await sessionWait { worker.sockets == before + 1 && connection.session?.executionId != nil }
    }

    // MARK: Allow for this chat

    @Test func theChoiceOutlivesThirtyChatsButNotWorkspaceAccess() async throws {
        let key = SessionTestServer.key
        let chats = ChatRegistry(owner: SessionTestServer.owner, cache: GRDBChatCache.inMemory(), transport: server, metadata: { _ in nil })
        func visitOtherChats() {
            for index in 1...30 {
                _ = chats.store(for: ChatCacheKey(workspace: key.workspace, chatID: "other-\(index)"))
            }
        }
        let first = try #require(chats.store(for: key)?.asks)
        let run = try await listen(first)
        first.allowForChat(try await approval(first, .approval("first")))
        try await sessionWait { worker.answers.count == 1 }
        worker.take("first")
        try await sessionWait { first.asks.isEmpty }
        run.cancel()
        await run.value
        visitOtherChats()
        #expect(chats.existing(key) == nil)
        worker.ask(.approval("later"))
        #expect(worker.answers.count == 1)

        let next = try #require(chats.store(for: key)?.asks)
        let again = try await listen(next)
        try await sessionWait { worker.answers.last?.ask == "later" }
        #expect(next.waiting.isEmpty && worker.answers.last?.ask == "later")
        again.cancel()
        await again.value
        visitOtherChats()
        chats.invalidate(workspace: key.workspace)

        let restored = try #require(chats.store(for: key)?.asks)
        let last = try await listen(restored)
        defer { last.cancel() }
        try await sessionWait { !restored.asks.isEmpty }
        #expect(restored.waiting.map(\.id) == ["p:later"])
    }

    @Test func switchingOrganizationsKeepsOnlyTheOriginalChatsChoice() async throws {
        let connection = connection(), run = try await listen(connection)
        defer { run.cancel() }
        let first = try await approval(connection, .approval("a"))
        let rule = try #require(ChatAllowances.Rule(first, agent: "claude"))
        let app = AppDependencies.fixture()
        await app.session.open()
        let a = try #require(app.session.scope)
        let b = try #require(app.session.organizations.first { $0.id != a.key.organizationID })
        let chat = ChatCacheKey(workspace: a.key.workspace("shared"), chatID: "chat")
        a.chats.allowances.remember(rule, in: chat)
        _ = a.chats.store(for: chat)
        app.session.select(b.id)
        let other = try #require(app.session.scope)
        #expect(!other.chats.allowances.contains(rule, in: ChatCacheKey(workspace: other.key.workspace("shared"), chatID: "chat")))
        app.session.select(a.key.organizationID)
        let back = try #require(app.session.scope)
        #expect(back.chats.allowances.contains(rule, in: chat))
        #expect(!a.chats.allowances.mayUse(chat))
    }

    @Test func aManualDenialSurvivesARecreatedConnection() async throws {
        let key = SessionTestServer.key
        let chats = ChatRegistry(owner: SessionTestServer.owner, cache: GRDBChatCache.inMemory(), transport: server, metadata: { _ in nil })
        let first = try #require(chats.store(for: key)?.asks)
        let run = try await listen(first)
        let a = try await approval(first, .approval("a"))
        let b = try await approval(first, .approval("b"))
        first.allowForChat(a)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("a")
        try await sessionWait { first.waiting.map(\.id) == ["p:b"] }
        first.answer(.approve(b, optionId: "no"))
        try await sessionWait { worker.answers.count == 2 }
        run.cancel()
        await run.value
        for index in 1...30 { _ = chats.store(for: ChatCacheKey(workspace: key.workspace, chatID: "other-\(index)")) }
        #expect(chats.existing(key) == nil)
        let next = try #require(chats.store(for: key)?.asks)
        let again = try await listen(next)
        defer { again.cancel() }
        worker.ask(.approval("later"))
        try await sessionWait { worker.answers.contains { $0.ask == "later" } }
        #expect(!worker.answers.contains { $0.ask == "b" && $0.option == "always" })
        try #require(next.waiting.map(\.id) == ["p:b"])
        #expect(next.state(of: .approval(b)) == .unconfirmed)
        next.answerAgain(.approval(b))
        try await sessionWait { worker.answers.filter { $0.ask == "b" }.count == 2 }
        #expect(worker.answers.last?.option == "no")
        worker.take("b")
        try await sessionWait { !next.asks.contains(.approval(b)) }
        #expect(chats.allowances.manual(b, in: key) == nil)
    }

    @Test func aChatClosingForgetsOnlyItsOwnAnswers() async throws {
        let connection = connection(), run = try await listen(connection)
        defer { run.cancel() }
        let approval = try await approval(connection, .approval("a"))
        let rule = try #require(ChatAllowances.Rule(approval, agent: "claude"))
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        let workspace = scope.key.workspace("one")
        let chat = ChatCacheKey(workspace: workspace, chatID: "chat")
        let other = ChatCacheKey(workspace: workspace, chatID: "other")
        let choices = scope.chats.allowances
        for key in [chat, other] {
            choices.remember(rule, in: key)
            choices.keep("no", for: approval, in: key)
        }
        scope.workspaces.chatEnded(chat)
        #expect(!choices.contains(rule, in: chat) && choices.manual(approval, in: chat) == nil)
        #expect(choices.contains(rule, in: other) && choices.manual(approval, in: other) == "no")
        choices.remember(rule, in: chat)
        scope.chats.invalidate(workspace: workspace, chatIDs: [chat.chatID])
        #expect(!choices.contains(rule, in: chat))
        #expect(choices.contains(rule, in: other) && choices.manual(approval, in: other) == "no")
    }

    @Test func ownershipMustStillHoldWhenTheAnswerLeaves() async throws {
        let connection = connection(), run = try await listen(connection)
        defer { run.cancel() }
        let first = try await approval(connection, .approval("a"))
        let rule = try #require(ChatAllowances.Rule(first, agent: "claude"))
        connection.allowForChat(first)
        connection.mayAnswer = { _ in false }
        try await sessionWait { connection.state(of: .approval(first)) != .sending }
        #expect(worker.answers.isEmpty && !connection.allowances.contains(rule, in: SessionTestServer.key))
        connection.allowForChat(first)
        #expect(connection.waiting.contains(.approval(first)) && worker.answers.isEmpty)
    }

    @Test func aRedactedCommandCannotUseAChatChoice() async throws {
        let connection = connection(), run = try await listen(connection)
        defer { run.cancel() }
        let first = try await approval(connection, .approval("a"))
        connection.allowForChat(first)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("a")
        let hidden = try await approval(connection, .approval("b", input: #"{"command":"echo [redacted]"}"#))
        let face = SessionApprovalFace(hidden)
        #expect(face.ways.isEmpty && face.rules.isEmpty && face.allow != nil && face.deny != nil)
        #expect(connection.waiting.contains(.approval(hidden)))
        #expect(ChatAllowances.Rule(hidden, agent: "claude") == nil)
    }

    @Test func aRuleCannotCrossAccountsChatsOrAgents() async throws {
        let key = SessionTestServer.key
        let connection = connection(), run = try await listen(connection)
        let first = try await approval(connection, .approval("first"))
        connection.allowForChat(first)
        try await sessionWait { worker.answers.count == 1 }
        let rule = try #require(ChatAllowances.Rule(first, agent: "claude"))
        let other = OrganizationKey(account: .init(environment: "fixture", accountID: "someone-else"),
                                    organizationID: SessionTestServer.owner.organizationID)
        let sameName = ChatCacheKey(workspace: other.workspace(key.workspace.workspaceID), chatID: key.chatID)
        #expect(connection.allowances.contains(rule, in: key))
        #expect(!connection.allowances.contains(rule, in: sameName))
        #expect(!connection.allowances.contains(rule, in: ChatCacheKey(workspace: key.workspace, chatID: "another")))
        #expect(ChatAllowances.Rule(first, agent: "codex") == nil)
        #expect(ChatAllowances.Rule(first, agent: "another") != rule)
        run.cancel()
    }

    @Test func neitherAnOfflinePhoneNorAReaderUsesTheRuleAndSignOutForgetsIt() async throws {
        let key = SessionTestServer.key
        let chats = ChatRegistry(owner: SessionTestServer.owner, cache: GRDBChatCache.inMemory(), transport: server, metadata: { _ in nil })
        let connection = try #require(chats.store(for: key)?.asks)
        let run = try await listen(connection)
        let first = try await approval(connection, .approval("first"))
        connection.allowForChat(first)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("first")
        chats.connection.network(online: false)
        _ = try await approval(connection, .approval("offline"))
        chats.mayAllow = { _ in false }
        chats.connection.network(online: true)
        _ = try await approval(connection, .approval("read-only"))
        await sessionSettle()
        #expect(connection.waiting.count == 2 && worker.answers.count == 1)
        chats.invalidate()
        await run.value
        let rule = try #require(ChatAllowances.Rule(first, agent: "claude"))
        #expect(!chats.allowances.contains(rule, in: key))
    }

    @Test func aChoiceMadeAfterDisconnectionCannotAllowTheNextCall() async throws {
        let connection = connection(), run = try await listen(connection)
        let original = try await approval(connection, .approval("first"))
        run.cancel()
        await run.value
        connection.allowForChat(original)
        worker.forget("first")
        worker.ask(.approval("next"))
        let again = try await listen(connection)
        defer { again.cancel() }
        try await sessionWait { !connection.asks.isEmpty }
        #expect(connection.waiting.map(\.id) == ["p:next"])
    }

    @Test(.timeLimit(.minutes(1))) func allowingForTheChatAnswersLaterCallsOfTheToolWithoutACard() async throws {
        let connection = connection(), run = try await listen(connection)
        connection.allowForChat(try await approval(connection, .approval("a")))
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers[0].option == "always")
        // Your own choice shows that it is on its way.
        #expect(connection.waiting.map(\.id) == ["p:a"])
        worker.take("a")
        try await sessionWait { connection.asks.isEmpty }

        worker.ask(.approval("b"))
        try await sessionWait { worker.answers.count == 2 }
        #expect(connection.asks.map(\.id) == ["p:b"] && connection.waiting.isEmpty)
        #expect(worker.answers[1].ask == "b" && worker.answers[1].option == "always")
        worker.take("b")
        try await sessionWait { connection.asks.isEmpty && heard.endings.count == 2 }
        #expect(heard.endings == [.answeredHere, .answeredHere])
        run.cancel()
    }

    /// Your No that never arrived is not turned into a yes by what you allowed before.
    @Test(.timeLimit(.minutes(1))) func aCallYouRefusedYourselfIsNotAllowedQuietlyAfterAReconnect() async throws {
        let connection = connection(), run = try await listen(connection)
        let first = try await approval(connection, .approval("a"))
        let second = try await approval(connection, .approval("b"))
        connection.allowForChat(first)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("a")
        try await sessionWait { connection.waiting.map(\.id) == ["p:b"] }
        connection.answer(.approve(second, optionId: "no"))
        try await sessionWait { worker.answers.count == 2 }
        try await reconnect(connection)
        await sessionSettle()
        #expect(!worker.answers.contains { $0.ask == "b" && $0.option == "always" })
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func anotherToolAPlanAndACallAskedEveryTimeStillShowTheirCard() async throws {
        let connection = connection(), run = try await listen(connection)
        connection.allowForChat(try await approval(connection, .approval("a")))
        try await sessionWait { worker.answers.count == 1 }
        worker.take("a")
        worker.ask(.approval("other", title: "Edit"))
        worker.ask(.approval("each", more: #","requiresExplicitApproval":true"#))
        worker.ask(.approval("rules", more: #","allowLocalPolicies":false"#))
        worker.ask(.plan("plan"))
        try await sessionWait { connection.waiting.count == 4 }
        await sessionSettle()
        #expect(connection.waiting.map(\.id) == ["p:other", "p:each", "p:rules", "p:plan"] && worker.answers.count == 1)
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func aCallThatIsAskedEveryTimeCanNotBeAllowedForTheChat() async throws {
        let connection = connection(), run = try await listen(connection)
        connection.allowForChat(try await approval(connection, .approval("a", more: #","requiresExplicitApproval":true"#)))
        await sessionSettle()
        #expect(worker.answers.isEmpty && connection.waiting.count == 1)
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func aQuietAnswerThatIsRefusedBringsTheCardAndYourOwnAnswerShowsOnIt() async throws {
        let connection = connection(), run = try await listen(connection)
        connection.allowForChat(try await approval(connection, .approval("a")))
        try await sessionWait { worker.answers.count == 1 }
        worker.take("a")
        let second = try await approval(connection, .approval("b"))
        try await sessionWait { worker.answers.count == 2 }
        #expect(connection.waiting.isEmpty)
        worker.refuse("b", "invalid-params", "Not now")
        try await sessionWait { connection.waiting.count == 1 }
        #expect(connection.state(of: .approval(second)) == .refused("Not now"))
        connection.answerAgain(.approval(second))
        try await sessionWait { worker.answers.count == 3 }
        #expect(connection.waiting.map(\.id) == ["p:b"] && connection.state(of: .approval(second)) == .sending)
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func aQuietAnswerWithoutAWordInTimeBringsTheCard() async throws {
        let connection = connection(), run = try await listen(connection)
        connection.allowForChat(try await approval(connection, .approval("a")))
        try await sessionWait { worker.answers.count == 1 }
        worker.take("a")
        let second = try await approval(connection, .approval("b"))
        #expect(connection.waiting.isEmpty)
        try await sessionWait(12) { connection.waiting.count == 1 }
        #expect(connection.state(of: .approval(second)) == .unconfirmed && connection.canAnswerAgain(.approval(second)))
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func theChoiceForTheChatHoldsOverAClosedSocketAndEndsWithTheAccess() async throws {
        let connection = connection(), run = try await listen(connection)
        connection.allowForChat(try await approval(connection, .approval("a")))
        try await sessionWait { worker.answers.count == 1 }
        worker.take("a")
        worker.ask(.approval("b"))
        try await sessionWait { worker.answers.count == 2 }
        // Its answer never arrived: the workspace asks again, and it is answered again without a card.
        try await reconnect(connection)
        try await sessionWait { worker.answers.count == 3 }
        #expect(connection.waiting.isEmpty && worker.answers[2].ask == "b" && worker.answers[2].option == "always")

        connection.invalidate()
        await run.value
        let again = try await listen(connection)
        try await sessionWait { connection.waiting.count == 1 }
        await sessionSettle()
        #expect(worker.answers.count == 3)
        again.cancel()
    }

    // MARK: What you wrote

    @Test(.timeLimit(.minutes(1))) func whatYouWroteIsKeptOverAClosedSocketUntilTheQuestionEnds() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        var draft = connection.kept(for: question)
        draft.write("the coast", for: question.items[0])
        connection.keep(draft, for: question)
        try await reconnect(connection)
        try await sessionWait { connection.waiting.count == 1 }
        #expect(connection.kept(for: question) == draft)
        worker.settle("q", "answered")
        try await sessionWait { connection.asks.isEmpty }
        // Still there while the card fades away, and gone with the next one.
        #expect(heard.kept == ["the coast"] && connection.kept(for: question) == draft)
        _ = try await asked(connection, .question("next", .item("day")))
        #expect(connection.kept(for: question) == LiveAskDraft(question))
        run.cancel()
    }

    /// The phone was in the background while the question was answered on the Mac.
    @Test(.timeLimit(.minutes(1))) func aQuestionThatEndedWhileTheSocketWasClosedAlsoTellsItsEnd() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        var draft = connection.kept(for: question)
        draft.write("the coast", for: question.items[0])
        connection.keep(draft, for: question)
        worker.forget("q")
        try await reconnect(connection)
        try? await Task.sleep(for: .seconds(2.5))
        #expect(heard.kept == ["the coast"], "What you wrote is neither on a card nor back in the field")
        run.cancel()
    }

    /// The machine's program started again while the phone stayed connected: the question of the turn that broke is over.
    @Test(.timeLimit(.minutes(1))) func aQuestionTheWorkspaceNoLongerKnowsAfterASecondHelloEnds() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        var draft = connection.kept(for: question)
        draft.write("the coast", for: question.items[0])
        connection.keep(draft, for: question)
        worker.forget("q")
        worker.hello()
        try await sessionWait { heard.endings == [.ended] }
        #expect(connection.waiting.isEmpty && heard.kept == ["the coast"])
        // It hears the next one on the same socket.
        _ = try await asked(connection, .question("next", .item("day")))
        #expect(worker.sockets == 1)
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerLostBeforeASecondHelloCanGoAgain() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        worker.hello()
        try await sessionWait { connection.state(of: .question(question)) == .unconfirmed }
        connection.answerAgain(.question(question))
        try await sessionWait { worker.answers.count == 2 }
        #expect(worker.answers[0].response == worker.answers[1].response)
        worker.take("q")
        try await sessionWait { heard.endings == [.answeredHere] }
        run.cancel()
    }

    // MARK: How an ask ended

    @Test(arguments: [("answered", LiveAskSession.Ending.How.answeredElsewhere), ("expired", .tooLate),
                      ("rule", .ended), ("parked", .ended), ("stopped", .ended), ("turn-ended", .ended), ("future", .ended)])
    func aPermissionEndsForTheReasonTheWorkerGives(reason: String, expected: LiveAskSession.Ending.How) async throws {
        let connection = connection(), run = try await listen(connection)
        defer { run.cancel() }
        _ = try await approval(connection, .approval("a"))
        worker.settle("a", nil, reason: reason, reply: reason == "answered" ? "remote" : nil)
        try await sessionWait { connection.asks.isEmpty }
        #expect(heard.endings == [expected])
    }

    @Test func historyRecognizesThisPhonesReplyAfterLosingTheSocket() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        let id = try #require(worker.answers.first?.request)
        worker.take("q")
        try await sessionWait { connection.asks.isEmpty }
        run.cancel()
        await run.value
        let result = try JSONDecoder().decode(InteractionResult.self, from: Data(#"{"reason":"answered","replyId":"\#(id)"}"#.utf8))
        #expect(connection.historyEnding(result) == .answeredHere)
    }

    @Test(arguments: [true, false])
    func theWinningReplyIdentifiesTheDeviceEvenAfterARetry(here: Bool) async throws {
        let connection = connection(), run = try await listen(connection)
        defer { run.cancel() }
        let question = try await asked(connection, .question("q", .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        let winning = here ? worker.answers[0].request : "another-phone"
        try await reconnect(connection)
        try await sessionWait { connection.canAnswerAgain(.question(question)) && !connection.asks.isEmpty }
        connection.answerAgain(.question(question))
        try await sessionWait { worker.answers.count == 2 }
        worker.settle("q", "answered", reason: "answered", reply: winning)
        try await sessionWait { connection.asks.isEmpty }
        #expect(heard.endings == [here ? .answeredHere : .answeredElsewhere])
    }

    @Test(arguments: ["rule", "stopped", "turn-ended", "future"])
    func aNonHumanOrUnrecognizedResultOverridesAnOlderOutcome(reason: String) async throws {
        let connection = connection(), run = try await listen(connection)
        defer { run.cancel() }
        _ = try await asked(connection, .question("q", .item("route")))
        worker.settle("q", "declined", reason: reason)
        try await sessionWait { connection.asks.isEmpty }
        #expect(heard.endings == [.ended])
    }

    @Test(.timeLimit(.minutes(1)), arguments: [true, false])
    func yourOwnAnswerEndsTheAskOnceInEitherOrder(receiptFirst: Bool) async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("q", receiptFirst: receiptFirst)
        try await sessionWait { connection.asks.isEmpty && !heard.endings.isEmpty }
        await sessionSettle()
        #expect(heard.endings == [.answeredHere])
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1)), arguments: [("answered", LiveAskSession.Ending.How.answeredElsewhere), ("declined", .answeredElsewhere),
                                               ("dismissed", .tooLate)])
    func anAnswerThatCameSecondSaysWhoseWon(outcome: String, how: LiveAskSession.Ending.How) async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        worker.settle("q", outcome)
        try await sessionWait { connection.asks.isEmpty }
        // Not known yet whose answer it was.
        #expect(heard.endings.isEmpty)
        worker.refuse("q", "session-expired", "This request is no longer waiting for that answer.")
        try await sessionWait { !heard.endings.isEmpty }
        #expect(heard.endings == [how] && heard.kept == ["the coast"])
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func aLateAnswerTakesTheCardAwayAndIsToldOnce() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        worker.refuse("q", "session-expired", "This request belongs to an expired execution.")
        try await sessionWait { connection.waiting.isEmpty }
        worker.settle("q", "dismissed")
        try await sessionWait { connection.asks.isEmpty }
        #expect(heard.endings == [.tooLate])
        run.cancel()
    }

    // MARK: Try again

    @Test(.timeLimit(.minutes(1))) func tryAgainSendsTheSameAnswerAndNotTwiceAtOnce() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        let ask = LiveAsk.question(question)
        connection.answerAgain(ask)
        #expect(!connection.canAnswerAgain(ask))
        try write("the coast", to: question, connection)
        connection.answerAgain(ask)
        try await sessionWait { worker.answers.count == 1 }
        try await sessionWait(12) { connection.state(of: ask) == .unconfirmed }
        #expect(connection.waiting == [ask])
        // What you changed since then isn't what goes: the workspace takes only a repeat of the same answer.
        connection.keep(LiveAskDraft(question), for: question)
        connection.answerAgain(ask)
        connection.answerAgain(ask)
        try await sessionWait { worker.answers.count == 2 }
        await sessionSettle()
        #expect(worker.answers.count == 2 && worker.answers[0].response == worker.answers[1].response)
        #expect(worker.answers[0].request != worker.answers[1].request)
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerLostWithTheSocketCanGoAgainOnTheNextOne() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        try await reconnect(connection)
        try await sessionWait { connection.state(of: .question(question)) == .unconfirmed }
        connection.answerAgain(.question(question))
        try await sessionWait { worker.answers.count == 2 }
        #expect(worker.answers[0].response == worker.answers[1].response)
        worker.take("q")
        try await sessionWait { heard.endings == [.answeredHere] }
        #expect(!connection.canAnswerAgain(.question(question)))
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerThatCouldNotBeWrittenIsReadyToGoAgain() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        worker.failWrites(true)
        try write("the coast", to: question, connection)
        try await sessionWait { connection.state(of: .question(question)) == .unconfirmed }
        worker.failWrites(false)
        connection.answerAgain(.question(question))
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers[0].words == ["the coast"])
        run.cancel()
    }

    /// A write that never ends could still land after a second answer, so its socket goes.
    @Test(.timeLimit(.minutes(1))) func anAnswerThatIsStuckOnItsWayGivesWayToANewSocket() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", .item("route")))
        worker.holdWrites()
        try write("the coast", to: question, connection)
        await sessionSettle()
        #expect(connection.state(of: .question(question)) == .sending && worker.sockets == 1)
        try await sessionWait(13) { worker.sockets == 2 && !connection.waiting.isEmpty }
        #expect(worker.answers.isEmpty && connection.kept(for: question).words["route"] == "the coast")
        connection.answerAgain(.question(question))
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers[0].words == ["the coast"])
        run.cancel()
    }

    // MARK: The message for an answer the agent didn't wait on

    private let message = "Answering your question(s):\n- route? → the coast"

    @Test(.timeLimit(.minutes(1)), arguments: [true, false])
    func aFollowUpGoesOnceTheWorkspaceTookTheAnswer(receiptFirst: Bool) async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", blocking: false, .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        #expect(heard.said.isEmpty)
        worker.take("q", receiptFirst: receiptFirst)
        try await sessionWait { !heard.said.isEmpty && !heard.endings.isEmpty }
        await sessionSettle()
        #expect(heard.said == [message])
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func onlyAnAnswerToAQuestionTheAgentDidNotWaitOnHasAFollowUp() async throws {
        let connection = connection(), run = try await listen(connection)
        try write("the coast", to: try await asked(connection, .question("waits", .item("route"))), connection)
        connection.answer(.dismiss(try await asked(connection, .question("left", blocking: false, .item("route")))))
        let lost = try await asked(connection, .question("lost", blocking: false, .item("route")))
        try write("the coast", to: lost, connection)
        try await sessionWait { worker.answers.count == 3 }
        worker.take("waits")
        worker.take("left")
        // Someone else's answer has its own message.
        worker.settle("lost", "answered")
        worker.refuse("lost", "session-expired", "This request is no longer waiting for that answer.")
        try await sessionWait { heard.endings.count == 3 }
        await sessionSettle()
        #expect(heard.said.isEmpty)
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func aRefusedAnswerHasItsFollowUpOnlyOnceItIsTaken() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", blocking: false, .item("route")))
        try write("nowhere", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        worker.refuse("q", "invalid-params", "This answer is not one of the requested choices.")
        try await sessionWait { connection.state(of: .question(question)) != .sending }
        #expect(heard.said.isEmpty)
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 2 }
        worker.take("q")
        try await sessionWait { !heard.said.isEmpty }
        #expect(heard.said == [message])
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func aSecretIsNotInItsFollowUp() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", blocking: false, .item("key", more: #","secret":true"#)))
        connection.answer(.answer(question, [LiveAnswer(questionId: "key", selectedOptionIds: [], freeText: "hunter2")]))
        try await sessionWait { worker.answers.count == 1 }
        worker.take("q")
        try await sessionWait { !heard.said.isEmpty }
        #expect(heard.said == ["Answering your question(s):\n- key? → ••••"])
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func aMissingQuestionIsNotAReceiptForAnAnswer() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", blocking: false, .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        // The workspace took it, and its word for that is lost with the socket.
        worker.forget("q")
        try await reconnect(connection)
        try await sessionWait(4) { !heard.endings.isEmpty }
        #expect(heard.said.isEmpty && heard.endings == [.ended] && heard.kept == ["the coast"])
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func aQuestionThatComesBackKeepsItsFollowUpForTheNextAnswer() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", blocking: false, .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        try await reconnect(connection)
        try? await Task.sleep(for: .seconds(2.2))
        #expect(heard.said.isEmpty && connection.state(of: .question(question)) == .unconfirmed)
        connection.answerAgain(.question(question))
        try await sessionWait { worker.answers.count == 2 }
        worker.take("q")
        try await sessionWait { !heard.said.isEmpty }
        #expect(heard.said == [message])
        run.cancel()
    }

    /// The network is dead: the answer gets no word for ten seconds, and only then the socket closes.
    @Test(.timeLimit(.minutes(1))) func aTimeoutThenADisconnectDoesNotAuthorizeAFollowUp() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", blocking: false, .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait(12) { connection.state(of: .question(question)) == .unconfirmed }
        worker.forget("q")
        try await reconnect(connection)
        try await sessionWait(4) { !heard.endings.isEmpty }
        #expect(heard.said.isEmpty && heard.kept == ["the coast"] && heard.endings == [.ended])
        run.cancel()
    }

    /// The workspace tells the question's end first and confirms the answer after it.
    @Test(.timeLimit(.minutes(1))) func anEndWithoutTheReceiptCannotAuthorizeAFollowUp() async throws {
        let connection = connection(), run = try await listen(connection)
        let question = try await asked(connection, .question("q", blocking: false, .item("route")))
        try write("the coast", to: question, connection)
        try await sessionWait { worker.answers.count == 1 }
        worker.settle("q", "answered")
        try await sessionWait { connection.asks.isEmpty }
        try await reconnect(connection)
        try await sessionWait(4) { !heard.endings.isEmpty }
        #expect(heard.said.isEmpty && heard.kept == ["the coast"] && heard.endings == [.ended])
        run.cancel()
    }

    // MARK: Compact

    @Test(.timeLimit(.minutes(1))) func compactingIsAYesWithoutARefusal() async throws {
        let connection = connection()
        #expect(!connection.canCompact)
        #expect(await connection.compact() == false)
        let run = try await listen(connection)
        #expect(connection.canCompact)
        #expect(await connection.compact())
        #expect(worker.compacts == ["exec"])
        run.cancel()
    }

    @Test(.timeLimit(.minutes(1))) func compactingSaysNoWhenItIsRefusedOrCanNotBeSent() async throws {
        let connection = connection(), run = try await listen(connection)
        async let refused = connection.compact()
        try await sessionWait { worker.compacts.count == 1 }
        worker.refuseCompact("Wait for this conversation to finish before compacting.")
        #expect(await refused == false)
        worker.failWrites(true)
        #expect(await connection.compact() == false)
        worker.failWrites(false)
        async let left = connection.compact()
        try await sessionWait { worker.compacts.count == 2 }
        connection.invalidate()
        #expect(await left == false)
        await run.value
    }

    @Test(.timeLimit(.minutes(1))) func compactingSaysNoWhenTheSocketClosesBeforeTheWorkspaceCouldAnswer() async throws {
        let connection = connection(), run = try await listen(connection)
        async let compacted = connection.compact()
        try await sessionWait { worker.compacts.count == 1 }
        worker.drop()
        #expect(await compacted == false, "The workspace can't be reached, and the card is put away as if it had compacted")
        run.cancel()
    }
}

// MARK: - The workspace's end of the connection

nonisolated enum SessionTestError: Error { case noAsk }

/// One ask as the worker sends it.
nonisolated struct SessionTestAsk: Sendable {
    let id: String
    let frame: String

    static func question(_ id: String, blocking: Bool = true, _ items: SessionTestItem..., more: String = "") -> Self {
        Self(id: id, frame: #"""
        {"type":"AGENT_QUESTION_REQUEST","agentId":"claude","chatId":"chat","questionId":"\#(id)","request":{"sessionId":"exec",
         "executionId":"exec","questionId":"\#(id)","nativeRequestId":"native-\#(id)","blocking":\#(blocking),
         "questions":[\#(items.map(\.json).joined(separator: ","))]\#(more)}}
        """#)
    }

    static func approval(_ id: String, title: String = "Bash", input: String = #"{"command":"pnpm test"}"#, more: String = "") -> Self {
        Self(id: id, frame: #"""
        {"type":"AGENT_PERMISSION_REQUEST","agentId":"claude","chatId":"chat","permissionId":"\#(id)","request":{"sessionId":"exec",
         "executionId":"exec","toolCall":{"toolCallId":"call-\#(id)","title":"\#(title)","kind":"execute","rawInput":\#(input)},
         "options":[{"optionId":"once","name":"Allow once","kind":"allow_once"},{"optionId":"always","name":"Allow","kind":"allow_always"},
         {"optionId":"no","name":"Deny","kind":"reject_once"}]\#(more)}}
        """#)
    }

    static func plan(_ id: String = "plan") -> Self {
        approval(id, title: "ExitPlanMode", input: ##"{"plan":"# Ship it\n1. Build\n2. Test"}"##, more: #","requiresExplicitApproval":true"#)
    }
}

/// One question. It takes words of your own unless `other` is false.
nonisolated struct SessionTestItem: Sendable {
    let json: String

    static func item(_ id: String, options: [String] = [], other: Bool = true, more: String = "") -> Self {
        let choices = options.map { #"{"id":"\#($0)","label":"\#($0)"}"# }.joined(separator: ",")
        return Self(json: #"{"id":"\#(id)","prompt":"\#(id)?","allowOther":\#(other),"options":[\#(choices)]\#(more)}"#)
    }
}

/// What the phone answered.
nonisolated struct SessionTestAnswer: Sendable {
    let request: String
    let ask: String
    let response: CloudJSONValue

    private var outcome: [String: CloudJSONValue] {
        guard case .object(let fields) = response, case .object(let outcome)? = fields["outcome"] else { return [:] }
        return outcome
    }
    private var parts: [[String: CloudJSONValue]] {
        guard case .array(let parts)? = outcome["answers"] else { return [] }
        return parts.compactMap { if case .object(let fields) = $0 { fields } else { nil } }
    }

    /// "answered", "declined", "dismissed", or "selected" for an approval.
    var kind: String? { text(outcome["outcome"]) }
    var option: String? { text(outcome["optionId"]) }
    var words: [String] { parts.compactMap { text($0["freeText"]) } }
    var picked: [String] {
        parts.flatMap { part -> [String] in if case .array(let ids)? = part["selectedOptionIds"] { ids.compactMap(text) } else { [] } }
    }

    private func text(_ value: CloudJSONValue?) -> String? { if case .string(let text)? = value { text } else { nil } }
}

/// The worker, as far as an open socket needs it: it repeats what still waits on each new one, and answers when the test says so.
nonisolated final class SessionTestWorker: @unchecked Sendable {
    private let lock = NSLock()
    private var asks: [SessionTestAsk] = []
    private var opened: [SessionTestSocket] = []
    private var received: [SessionTestAnswer] = []
    private var compacting: [(request: String, execution: String)] = []
    private var supportsCompact = false
    func offerCompact() { lock.withLock { supportsCompact = true } }

    var sockets: Int { lock.withLock { opened.count } }
    var answers: [SessionTestAnswer] { lock.withLock { received } }
    var compacts: [String] { lock.withLock { compacting.map(\.execution) } }
    private var socket: SessionTestSocket? { lock.withLock { opened.last } }

    func connect() -> SessionTestSocket {
        let socket = SessionTestSocket { [weak self] text, socket in self?.receive(text, socket) }
        lock.withLock { opened.append(socket) }
        socket.push(#"{"type":"ENGINE_READY","capabilities":[]}"#)
        return socket
    }

    private func receive(_ text: String, _ socket: SessionTestSocket) {
        guard let frame = try? JSONDecoder().decode([String: CloudJSONValue].self, from: Data(text.utf8)) else { return }
        func word(_ key: String) -> String { if case .string(let word)? = frame[key] { word } else { "" } }
        switch word("type") {
        case "AGENT_LOAD_SESSION":
            socket.push(lock.withLock { supportsCompact }
                ? #"{"type":"AGENT_SESSION_LOADED","executionId":"exec","canCompact":true}"#
                : #"{"type":"AGENT_SESSION_LOADED","executionId":"exec"}"#)
            for ask in lock.withLock({ asks }) { socket.push(ask.frame) }
        case "AGENT_QUESTION_RESPONSE", "AGENT_PERMISSION_RESPONSE":
            let answer = SessionTestAnswer(request: word("id"), ask: word("questionId") + word("permissionId"),
                                           response: frame["response"] ?? .null)
            lock.withLock { received.append(answer) }
        case "AGENT_COMPACT": lock.withLock { compacting.append((word("id"), word("executionId"))) }
        default: break
        }
    }

    func ask(_ ask: SessionTestAsk) {
        lock.withLock { asks.append(ask) }
        socket?.push(ask.frame)
    }

    func turn(_ user: String?, execution: String = "exec", chat: String = "chat", state: String = "running") {
        let actor = user.map { #","actingUserId":"\#($0)""# } ?? ""
        socket?.push(#"""
        {"type":"AGENT_SESSION_UPDATE","agentId":"claude","chatId":"\#(chat)","executionId":"\#(execution)",
         "notification":{"sessionId":"\#(execution)","update":{"sessionUpdate":"turn_state","turnId":"turn",
         "state":"\#(state)","startedAt":1\#(actor)}}}
        """#)
    }

    /// It takes the last answer to this ask. The real one tells the end first and confirms the answer after it.
    func take(_ id: String, receiptFirst: Bool = false) {
        guard let answer = answers.last(where: { $0.ask == id }) else { return }
        let receipt = #"{"type":"WORKSPACE_RESPONSE","requestId":"\#(answer.request)"}"#
        if receiptFirst { socket?.push(receipt) }
        settle(id, answer.kind == "selected" ? nil : answer.kind)
        if !receiptFirst { socket?.push(receipt) }
    }

    /// The ask is over; `outcome`: how, for a question.
    func settle(_ id: String, _ outcome: String?, reason: String? = nil, reply: String? = nil) {
        let question = lock.withLock { asks.first { $0.id == id } }?.frame.contains("AGENT_QUESTION_REQUEST") == true
        forget(id)
        let how = outcome.map { #","outcome":{"outcome":"\#($0)"}"# } ?? ""
        let winner = reply.map { #","replyId":"\#($0)""# } ?? ""
        let result = reason.map { #","result":{"reason":"\#($0)"\#(winner)}"# } ?? ""
        socket?.push(question ? #"{"type":"AGENT_QUESTION_SETTLED","chatId":"chat","questionId":"\#(id)"\#(how)\#(result)}"#
            : #"{"type":"AGENT_PERMISSION_SETTLED","chatId":"chat","permissionId":"\#(id)"\#(result)}"#)
    }

    func refuse(_ id: String, _ code: String, _ message: String) {
        guard let answer = answers.last(where: { $0.ask == id }) else { return }
        fail(answer.request, code, message)
    }

    func refuseCompact(_ message: String) {
        if let request = lock.withLock({ compacting.last?.request }) { fail(request, "VALIDATION_FAILED", message) }
    }

    private func fail(_ request: String, _ code: String, _ message: String) {
        socket?.push(#"{"type":"AGENT_ERROR","requestId":"\#(request)","code":"\#(code)","message":"\#(message)"}"#)
    }

    /// The ask is over, and the phone doesn't hear of it.
    func forget(_ id: String) { lock.withLock { asks.removeAll { $0.id == id } } }

    func failWrites(_ on: Bool) { socket?.fail(on) }
    /// Nothing the phone writes on this socket gets through any more.
    func holdWrites() { socket?.hold() }

    /// The connection is lost.
    func drop() { socket?.close() }

    /// It says hello once more on the open socket.
    func hello() { socket?.push(#"{"type":"ENGINE_READY","capabilities":[]}"#) }
}

/// One socket: frames wait in it until the phone reads them.
nonisolated final class SessionTestSocket: BridgeSocket, @unchecked Sendable {
    private let lock = NSLock()
    private let sent: @Sendable (String, SessionTestSocket) -> Void
    private var frames: [String] = []
    private var reader: CheckedContinuation<Data, any Error>?
    private var over = false
    private var failing = false
    private var holding = false
    private var stuck: [CheckedContinuation<Void, any Error>] = []

    init(_ sent: @escaping @Sendable (String, SessionTestSocket) -> Void) { self.sent = sent }

    func fail(_ on: Bool) { lock.withLock { failing = on } }
    func hold() { lock.withLock { holding = true } }

    func push(_ frame: String) {
        let waiting = lock.withLock { () -> CheckedContinuation<Data, any Error>? in
            defer { reader = nil }
            if reader == nil { frames.append(frame) }
            return reader
        }
        waiting?.resume(returning: Data(frame.utf8))
    }

    func send(_ text: String) async throws {
        if lock.withLock({ over || failing }) { throw URLError(.networkConnectionLost) }
        if lock.withLock({ holding }) { return try await withCheckedThrowingContinuation { one in lock.withLock { stuck.append(one) } } }
        sent(text, self)
    }

    func receive() async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            let next = lock.withLock { () -> Result<Data, any Error>? in
                if !frames.isEmpty { return .success(Data(frames.removeFirst().utf8)) }
                if over { return .failure(URLError(.networkConnectionLost)) }
                reader = continuation
                return nil
            }
            if let next { continuation.resume(with: next) }
        }
    }

    func close() {
        let (waiting, writes) = lock.withLock { () -> (CheckedContinuation<Data, any Error>?, [CheckedContinuation<Void, any Error>]) in
            defer { (reader, stuck) = (nil, []) }
            over = true
            return (reader, stuck)
        }
        waiting?.resume(throwing: URLError(.networkConnectionLost))
        for write in writes { write.resume(throwing: URLError(.networkConnectionLost)) }
    }
}

/// Waits until it is so, at most `seconds`.
@MainActor func sessionWait(_ seconds: Double = 3, at place: SourceLocation = #_sourceLocation,
                            _ condition: @MainActor () async -> Bool) async throws {
    for _ in 0..<Int(seconds * 100) {
        if await condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("Timed out", sourceLocation: place)
}

/// Lets everything run that is ready to, before a test says that nothing more came.
@MainActor func sessionSettle() async { try? await Task.sleep(for: .milliseconds(60)) }
