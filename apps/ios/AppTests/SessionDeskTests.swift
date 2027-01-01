import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct SessionSharedTurnTests {
    private let server = SessionTestServer()
    private var worker: SessionTestWorker { server.worker }
    private let me = SessionTestServer.owner.account.accountID
    private let other = "99999999-9999-4999-8999-999999999999"

    private func replay(_ ask: SessionTestAsk) async throws -> SessionTestScreen {
        await server.begin([], more: #","teamWriting":1"#)
        let settings = try #require(UserDefaults(suiteName: "turn-\(UUID().uuidString)"))
        let screen = try SessionTestScreen(server, settings: settings, agent: "claude", mode: "bypass", messages: 0)
        await screen.workspaces.openWorkspace(SessionTestServer.key.workspace)
        worker.ask(ask)
        try await screen.listen()
        try await sessionWait { !screen.asks.waiting.isEmpty }
        return screen
    }

    @Test func theRequestCanIdentifyTheActingUserBeforeTheTurnUpdate() async throws {
        let ask = SessionTestAsk.question("q", .item("route"))
        let named = ask.frame.replacingOccurrences(of: #""request":"#, with: #""actingUserId":"\#(me)","request":"#)
        let screen = try await replay(SessionTestAsk(id: ask.id, frame: named))
        #expect(screen.desk.takesWords)
        worker.turn(other)
        try await sessionWait { screen.desk.readOnlyAsk != nil }
        #expect(!screen.desk.take("too late") && worker.answers.isEmpty)
    }

    @Test func onlyTheActingUserCanAnswerAReplayedQuestion() async throws {
        let screen = try await replay(.question("q", .item("route")))
        let desk = screen.desk
        #expect(desk.shown.contains(.ask) && !desk.takesWords)
        worker.turn(me, execution: "old")
        worker.turn(me, chat: "elsewhere")
        await sessionSettle()
        #expect(!desk.take("too soon"))
        worker.turn(other)
        await sessionSettle()
        #expect(desk.shown.contains(.ask) && !desk.take("not mine"))
        #expect(worker.answers.isEmpty)
        worker.turn(me)
        try await sessionWait { desk.takesWords }
        #expect(desk.take("the coast"))
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers.first?.ask == "q")
    }

    @Test func aSavedAllowanceWaitsForTheActingUserOnEverySocket() async throws {
        let screen = try await replay(.approval("first"))
        worker.turn(me)
        await sessionSettle()
        guard case .approval(let approval)? = screen.desk.front else { throw SessionTestError.noAsk }
        screen.desk.choose(.chat, for: approval)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("first")
        try await sessionWait { screen.asks.asks.isEmpty }
        await screen.stopListening()
        worker.ask(.approval("second"))
        try await screen.listen()
        try await sessionWait { !screen.asks.asks.isEmpty }
        await sessionSettle()
        #expect(worker.answers.count == 1 && screen.desk.shown.contains(.ask))
        worker.turn(other)
        await sessionSettle()
        guard case .approval(let next)? = screen.asks.asks.first else { throw SessionTestError.noAsk }
        screen.desk.choose(.chat, for: next)
        screen.asks.answer(.approve(next, optionId: "once"))
        await sessionSettle()
        #expect(worker.answers.count == 1 && screen.desk.shown.contains(.ask))
        worker.turn(me)
        try await sessionWait { worker.answers.count == 2 }
        #expect(worker.answers.last?.ask == "second" && screen.asks.waiting.isEmpty)
        worker.take("second")
        worker.turn(nil, state: "completed")
        worker.ask(.approval("third"))
        try await sessionWait { screen.asks.asks.first?.id == "p:third" }
        await sessionSettle()
        #expect(worker.answers.count == 2 && screen.desk.shown.contains(.ask))
    }
}

/// The cards above the message field: which ones stand there, and what their buttons and your words do. The server keeps
/// messages as the real one does, and the worker at the other end of the socket answers only when a test says so. Whatever goes
/// wrong, your words are in the queue, at the agent once, or back in the field.
@MainActor struct SessionDeskTests {
    private let server: SessionTestServer
    private let settings: UserDefaults

    init() throws {
        server = SessionTestServer()
        settings = try #require(UserDefaults(suiteName: "session-desk-\(UUID().uuidString)"))
    }

    private var worker: SessionTestWorker { server.worker }

    /// `more`: further fields of the workspace. `options`: its agents and models are read already.
    private func screen(_ rows: [SessionTestRow] = [], agent: String = "claude", mode: String = "bypass", writes: Bool = true,
                        state: String = "running", more: String = "", options: Bool = true) async throws -> SessionTestScreen {
        await server.begin(rows, writes: writes, state: state, more: more)
        let screen = try SessionTestScreen(server, settings: settings, agent: agent, mode: mode, messages: rows.count)
        await screen.workspaces.openWorkspace(SessionTestServer.key.workspace)
        if options { await screen.workspaces.loadAgentOptions(SessionTestServer.key.workspace) }
        if !rows.isEmpty { await screen.store.open() }
        await screen.sender.load()
        return screen
    }

    /// A screen that listens while the agent waits, with this ask in front.
    private func asking(_ ask: SessionTestAsk, mode: String = "bypass", writes: Bool = true) async throws -> SessionTestScreen {
        let screen = try await screen(mode: mode, writes: writes)
        screen.sender.live = .waiting
        try await screen.listen()
        worker.ask(ask)
        try await sessionWait { !screen.asks.asks.isEmpty }
        return screen
    }

    private func question(_ screen: SessionTestScreen) throws -> LiveQuestion {
        guard case .question(let question)? = screen.desk.front else { throw SessionTestError.noAsk }
        return question
    }

    private func plan(_ screen: SessionTestScreen) throws -> SessionDesk.Plan {
        guard case .plan(let plan)? = screen.desk.front else { throw SessionTestError.noAsk }
        return plan
    }

    private func trouble(_ screen: SessionTestScreen) throws -> SessionTrouble { try #require(screen.desk.trouble) }

    private func write(_ text: String, on screen: SessionTestScreen, page: Int = 0) throws {
        let question = try question(screen)
        var draft = screen.desk.draft(for: question)
        draft.write(text, for: question.items[page])
        screen.desk.keep(draft, for: question)
    }

    /// The turn of the newest message ends well, and what waits behind it goes.
    private func finish(_ screen: SessionTestScreen) async throws {
        screen.sender.live = nil
        try await sessionWait { screen.sender.queue.delivered != nil }
        await server.end(try #require(screen.sender.queue.delivered?.id), "completed")
        await screen.sender.refreshDelivered()
    }

    /// Words for the plan in front: its answer is out, and they are kept behind it.
    private func answerPlan(_ screen: SessionTestScreen, with words: String = "Use the new form") async throws {
        #expect(screen.desk.take(words))
        try await sessionWait { worker.answers.count == 1 && screen.sender.queue.entries.map(\.text) == [words] }
        try await sessionWait { !screen.sender.submitting }
        await sessionSettle()
    }

    // MARK: Words for a question

    @Test(.timeLimit(.minutes(1))) func yourWordsAnswerTheQuestionAndAreNoMessage() async throws {
        let screen = try await asking(.question("q", .item("route", options: ["A", "B"])))
        #expect(screen.desk.takesWords && !screen.desk.take("  \n"))
        #expect(screen.desk.take("  Via the coast "))
        #expect(screen.desk.state == .sending && screen.desk.mayFold, "The small card grows while your answer is on its way")
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers[0].words == ["Via the coast"] && worker.answers[0].picked.isEmpty)
        worker.take("q")
        try await sessionWait { screen.desk.front == nil }
        await sessionSettle()
        #expect(screen.sender.queue.isEmpty && screen.restored.isEmpty && screen.said.isEmpty)
        #expect(await server.accepted.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func wordsFillOneQuestionAfterTheOtherAndTheLastOneSendsThemAll() async throws {
        let screen = try await asking(.question("q", .item("route"), .item("day", options: ["Mon", "Tue"]), .item("car")))
        #expect(screen.desk.take("the coast"))
        #expect(screen.desk.draft(for: try question(screen)).page == 1)
        #expect(screen.desk.take("Sunday"))
        await sessionSettle()
        #expect(worker.answers.isEmpty)
        #expect(screen.desk.take("the red one"))
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers[0].words == ["the coast", "Sunday", "the red one"])
    }

    @Test(.timeLimit(.minutes(1))) func theLastQuestionGoesBackToTheFirstOneWithoutAnAnswer() async throws {
        let screen = try await asking(.question("q", .item("route"), .item("day"), .item("car")))
        try write("the coast", on: screen)
        var draft = screen.desk.draft(for: try question(screen))
        draft.page = 2
        screen.desk.keep(draft, for: try question(screen))
        #expect(screen.desk.take("the red one"))
        #expect(screen.desk.draft(for: try question(screen)).page == 1 && screen.desk.state == nil)
        #expect(screen.desk.take("Sunday"))
        #expect(screen.desk.draft(for: try question(screen)).page == 2)
        await sessionSettle()
        #expect(worker.answers.isEmpty)
        #expect(screen.desk.take("the blue one"))
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers[0].words == ["the coast", "Sunday", "the blue one"])
    }

    /// Each has its own fields or buttons: what you type is an ordinary message then.
    @Test(.timeLimit(.minutes(1)), arguments: [
        SessionTestAsk.question("q", .item("key", more: #","secret":true"#)),
        .question("q", .item("route", options: ["A"], other: false)),
        .question("q", .item("name", more: #","mcpField":{"label":"Name"}"#), more: #","mcpForm":{"server":"Linear"}"#),
        .question("q", .item("open", options: []).opening("https://example.com/sign-in")),
        .approval("p"),
    ]) func wordsAreAnOrdinaryMessageBesideACardThatTakesNone(ask: SessionTestAsk) async throws {
        let screen = try await asking(ask)
        #expect(screen.desk.front != nil && !screen.desk.takesWords)
        #expect(!screen.desk.take("Hello"))
        await sessionSettle()
        #expect(worker.answers.isEmpty && screen.sender.queue.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func wordsAreNoAnswerWhileYouChangeAQueuedMessageOrAnAnswerIsOnItsWay() async throws {
        let screen = try await asking(.question("q", .item("route")))
        let waiting = try await screen.sender.send(SendContent(text: "later"), options: SendOptions())
        #expect(screen.sender.edit(waiting) != nil)
        #expect(!screen.desk.take("the coast"))
        await screen.sender.stopEditing()
        #expect(screen.desk.take("the coast"))
        #expect(!screen.desk.take("and quickly"))
        try await sessionWait { worker.answers.count == 1 }
        await sessionSettle()
        #expect(worker.answers.count == 1 && worker.answers[0].words == ["the coast"])
    }

    @Test(.timeLimit(.minutes(1))) func aRefusedAnswerStaysOnItsCardAndCanBeWrittenAgain() async throws {
        let screen = try await asking(.question("q", .item("route")))
        #expect(screen.desk.take("nowhere"))
        try await sessionWait { worker.answers.count == 1 }
        worker.refuse("q", "invalid-params", "Pick a route")
        try await sessionWait { screen.desk.state == .refused("Pick a route") }
        #expect(screen.desk.draft(for: try question(screen)).words["route"] == "nowhere")
        #expect(screen.desk.take("the coast"))
        try await sessionWait { worker.answers.count == 2 }
        #expect(worker.answers[1].words == ["the coast"])
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerWithoutAWordInTimeKeepsYourWordsAndGoesAgain() async throws {
        let screen = try await asking(.question("q", .item("route")))
        #expect(screen.desk.take("the coast"))
        try await sessionWait { worker.answers.count == 1 }
        try await sessionWait(12) { screen.desk.state == .unconfirmed }
        #expect(screen.desk.draft(for: try question(screen)).words["route"] == "the coast" && screen.restored.isEmpty)
        // Still so after the socket closed and opened again.
        worker.drop()
        try await sessionWait { worker.sockets == 2 && screen.desk.front != nil }
        #expect(screen.desk.draft(for: try question(screen)).words["route"] == "the coast")
        screen.desk.again()
        try await sessionWait { worker.answers.count == 2 }
        #expect(worker.answers[1].words == ["the coast"])
    }

    @Test(.timeLimit(.minutes(1))) func filesGoRightBehindTheAnswerAsOneMessage() async throws {
        let screen = try await asking(.question("q", .item("route")))
        #expect(screen.desk.take("the coast", files: .picture))
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted[0].mode == .steer)
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers[0].words == ["the coast"] && screen.desk.trouble == nil)
    }

    @Test(.timeLimit(.minutes(1))) func filesThatCanNotBeSavedStayOnACardUntilTheyAreSent() async throws {
        let screen = try await asking(.question("q", .item("route")))
        await screen.journal.fill(true)
        #expect(screen.desk.take("the coast", files: .picture))
        try await sessionWait { screen.desk.trouble?.kind == .notSaved }
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { screen.desk.trouble?.kind == .notSaved }
        #expect(await server.accepted.isEmpty)
        await screen.journal.fill(false)
        let card = try trouble(screen)
        screen.desk.act(.tryAgain, on: card)
        screen.desk.act(.tryAgain, on: card)
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.count == 1 && screen.desk.trouble == nil)
    }

    // MARK: A question's buttons

    @Test(.timeLimit(.minutes(1))) func leavingAndDecliningAreAnswersOfTheirOwn() async throws {
        let screen = try await asking(.question("q", .item("route"), more: #","allowDecline":true"#))
        screen.desk.leave(try question(screen), .decline)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("q")
        worker.ask(.question("r", .item("day")))
        try await sessionWait { (try? question(screen).id) == "r" }
        screen.desk.leave(try question(screen), .skip)
        try await sessionWait { worker.answers.count == 2 }
        #expect(worker.answers.map(\.kind) == ["declined", "dismissed"])
    }

    @Test(.timeLimit(.minutes(1))) func aPageIsOpenedAndItsOneAnswerSent() async throws {
        let ask = SessionTestAsk.question("q", .item("open").opening("https://example.com/sign-in"))
        let screen = try await asking(ask)
        guard case let .page(question, option, url)? = screen.desk.front else { throw SessionTestError.noAsk }
        screen.desk.open(option, at: url, of: question)
        #expect(screen.opened.map(\.absoluteString) == ["https://example.com/sign-in"])
        try await sessionWait { worker.answers.count == 1 }
        #expect(worker.answers[0].picked == ["go"])
    }

    @Test(.timeLimit(.minutes(1))) func anApprovalIsAnsweredWithWhatYouChoseAndSaysHowManyWait() async throws {
        let screen = try await asking(.approval("a"))
        #expect(screen.desk.place == nil)
        worker.ask(.approval("b", title: "Edit"))
        try await sessionWait { screen.asks.waiting.count == 2 }
        #expect(screen.desk.place == "1 of 2")
        guard case .approval(let first)? = screen.desk.front, let once = first.allowOnce else { throw SessionTestError.noAsk }
        screen.desk.choose(.option(once), for: first)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("a")
        try await sessionWait { screen.asks.waiting.count == 1 }
        guard case .approval(let second)? = screen.desk.front else { throw SessionTestError.noAsk }
        screen.desk.choose(.chat, for: second)
        try await sessionWait { worker.answers.count == 2 }
        #expect(worker.answers.map(\.ask) == ["a", "b"] && worker.answers.map(\.option) == ["once", "always"])
    }

    @Test(.timeLimit(.minutes(1))) func anApprovalFindsTheRowOfItsCall() async throws {
        let screen = try await screen([
            .said("fix it"), .tool("t1", #""toolCallId":"call-a","title":"Bash","rawInput":{"command":"ls"}"#),
            .tool("t2", #""toolCallId":"call-b","title":"Edit""#),
        ])
        screen.sender.live = .waiting
        try await screen.listen()
        worker.ask(.approval("a"))
        try await sessionWait { screen.desk.front != nil }
        guard case .approval(let approval)? = screen.desk.front else { throw SessionTestError.noAsk }
        #expect(screen.desk.row(of: approval)?["title"] == .string("Bash"))
        #expect(screen.desk.row(of: LiveApproval(id: "x", chatId: "chat", executionId: "exec", title: "Bash", options: [])) == nil)
    }

    // MARK: What you wrote for a question that is over

    @Test(.timeLimit(.minutes(1)), arguments: [true, false])
    func anAnswerFromAnotherDeviceBringsYourWordsBack(sent: Bool) async throws {
        let screen = try await asking(.question("q", .item("route")))
        if sent {
            #expect(screen.desk.take("the coast"))
            try await sessionWait { worker.answers.count == 1 }
        } else {
            try write("the coast", on: screen)
        }
        worker.settle("q", "answered")
        if sent { worker.refuse("q", "session-expired", "This request is no longer waiting for that answer.") }
        try await sessionWait { !screen.said.isEmpty }
        #expect(screen.said == ["Answered on another device"] && screen.restored == ["the coast"] && screen.desk.front == nil)
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerThatCameTooLateSaysSoAndBringsYourWordsBack() async throws {
        let screen = try await asking(.question("q", .item("route"), .item("day")))
        #expect(screen.desk.take("the coast") && screen.desk.take("Sunday"))
        try await sessionWait { worker.answers.count == 1 }
        worker.refuse("q", "session-expired", "This request belongs to an expired execution.")
        try await sessionWait { !screen.said.isEmpty }
        worker.settle("q", "dismissed")
        await sessionSettle()
        #expect(screen.said == ["Too late, it has ended"] && screen.restored == ["the coast\nSunday"])
    }

    @Test(.timeLimit(.minutes(1))) func aQuestionThatEndsUnderYourWordsBringsThemBackWithoutANotice() async throws {
        let screen = try await asking(.question("q", .item("route")))
        try write("the coa", on: screen)
        worker.settle("q", "dismissed")
        try await sessionWait { !screen.restored.isEmpty }
        #expect(screen.restored == ["the coa"] && screen.said.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func neitherASecretNorTheAgentsOwnWordsComeBack() async throws {
        let screen = try await asking(.question("q", .item("key", more: #","secret":true"#),
                                                .item("name", more: #","defaultFreeText":"Project""#), .item("route")))
        try write("hunter2", on: screen)
        try write("the coast", on: screen, page: 2)
        worker.settle("q", "answered")
        try await sessionWait { !screen.said.isEmpty }
        #expect(screen.restored == ["the coast"])
    }

    @Test(.timeLimit(.minutes(1))) func aSecretAloneBringsNothingBack() async throws {
        let screen = try await asking(.question("q", .item("key", more: #","secret":true"#)))
        try write("hunter2", on: screen)
        worker.settle("q", "answered")
        try await sessionWait { !screen.said.isEmpty }
        #expect(screen.restored.isEmpty)
    }

    /// The app was in the background while you answered on the Mac, with some words already written here.
    @Test(.timeLimit(.minutes(1))) func wordsForAQuestionThatIsGoneAfterAReconnectComeBack() async throws {
        let screen = try await asking(.question("q", .item("route"), .item("day")))
        #expect(screen.desk.take("the coast"))
        worker.forget("q")
        worker.drop()
        try await sessionWait { worker.sockets == 2 && screen.asks.session?.executionId != nil }
        try? await Task.sleep(for: .seconds(2.5))
        #expect(screen.restored == ["the coast"], "They are neither on a card nor in the field")
    }

    // MARK: The message for an answer the agent didn't wait on

    private let followUp = "Answering your question(s):\n- route? → the coast"

    @Test(.timeLimit(.minutes(1))) func anAnswerTheAgentDidNotWaitOnAlsoGoesAsOneMessageIntoItsTurn() async throws {
        let screen = try await asking(.question("q", blocking: false, .item("route")))
        screen.sender.live = .working
        #expect(screen.desk.take("the coast"))
        try await sessionWait { worker.answers.count == 1 }
        #expect(screen.sender.queue.isEmpty)
        worker.take("q")
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == [followUp])
        #expect(await server.accepted[0].mode == .steer && screen.restored.isEmpty)
    }

    @Test(arguments: [true, false])
    func onlyTheWinningWordsGoToTheChatAfterAChangedRetry(firstWins: Bool) async throws {
        let screen = try await asking(.question("q", blocking: false, .item("route")))
        #expect(screen.desk.take("the coast"))
        try await sessionWait { worker.answers.count == 1 }
        worker.drop()
        try await sessionWait { worker.sockets == 2 && screen.desk.state == .unconfirmed }
        #expect(screen.desk.take("the hills"))
        try await sessionWait { worker.answers.count == 2 }
        let reply = try #require(worker.answers.dropFirst(firstWins ? 0 : 1).first)
        worker.settle("q", "answered", reason: "answered", reply: reply.request)
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted.map(\.said) == [firstWins ? followUp : "Answering your question(s):\n- route? → the hills"])
        #expect(screen.restored == [firstWins ? "the hills" : "the coast"])
    }

    @Test(.timeLimit(.minutes(1))) func itStillGoesWhenTheScreenIsGone() async throws {
        let screen = try await asking(.question("q", blocking: false, .item("route")))
        #expect(screen.desk.take("the coast"))
        try await sessionWait { worker.answers.count == 1 }
        screen.closeDesk()
        worker.take("q")
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted.map(\.said) == [followUp])
    }

    @Test(.timeLimit(.minutes(1))) func anUnconfirmedAnswerReturnsWhenTheChatIsOpenedAgain() async throws {
        let screen = try await asking(.question("q", blocking: false, .item("route")))
        #expect(screen.desk.take("the coast"))
        try await sessionWait { worker.answers.count == 1 }
        screen.closeDesk()
        await screen.stopListening()
        worker.forget("q")
        screen.openDesk(server, settings)
        try await screen.listen()
        try await sessionWait(4) { !screen.restored.isEmpty }
        #expect(await server.accepted.isEmpty)
        #expect(screen.restored == ["the coast"])
    }

    @Test(.timeLimit(.minutes(1))) func itComesBackToTheFieldWhenItCanNotBeSaved() async throws {
        let screen = try await asking(.question("q", blocking: false, .item("route")))
        #expect(screen.desk.take("the coast"))
        try await sessionWait { worker.answers.count == 1 }
        await screen.journal.fill(true)
        worker.take("q")
        try await sessionWait { !screen.restored.isEmpty }
        #expect(screen.restored == [followUp] && screen.sender.queue.isEmpty)
        #expect(await server.accepted.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func twoMissingAnswersBothComeBackWithoutSendingMessages() async throws {
        let screen = try await asking(.question("q", blocking: false, .item("route")))
        #expect(screen.desk.take("the coast"))
        try await sessionWait { worker.answers.count == 1 }
        worker.ask(.question("r", blocking: false, .item("day")))
        try await sessionWait { screen.asks.waiting.count == 2 }
        guard case .question(let second)? = screen.asks.waiting.last else { throw SessionTestError.noAsk }
        screen.desk.send([LiveAnswer(questionId: "day", selectedOptionIds: [], freeText: "Sunday")], to: second)
        try await sessionWait { worker.answers.count == 2 }
        worker.forget("q")
        worker.forget("r")
        worker.drop()
        try await sessionWait(5) { let sent = await server.accepted.count; return sent + screen.restored.count == 2 }
        #expect(await server.accepted.isEmpty)
        #expect(Set(screen.restored) == ["Sunday", "the coast"])
    }

    // MARK: A plan that Claude waits with

    @Test(.timeLimit(.minutes(1))) func wordsForAPlanRejectItAndJoinTheAgentOnceItHasTheAnswer() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        #expect(screen.desk.takesWords)
        try await answerPlan(screen)
        #expect(worker.answers[0].option == "no")
        // Nothing overtakes the answer.
        #expect(await server.accepted.isEmpty)
        worker.take("plan")
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Use the new form"])
        // It joins the turn at work, and the agent goes on planning.
        #expect(await server.accepted[0].mode == .steer && screen.store.picked == nil)
        #expect(await server.accepted[0].permissionMode == .plan)
        #expect(screen.sender.queue.entries.isEmpty && screen.restored.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func aNoteWithAYesIsOneMessageAndTheNextOnesDoTheWork() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        screen.desk.answer(try plan(screen), .approve, note: " Keep the old API ")
        try await sessionWait { worker.answers.count == 1 && screen.sender.queue.entries.count == 1 }
        #expect(worker.answers[0].option == "once" && screen.store.picked?.permissionMode == "bypass")
        worker.take("plan")
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Keep the old API"])
        #expect(await server.accepted[0].mode == .steer)
        #expect(await server.accepted[0].permissionMode == .bypass)
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerWithoutWordsSendsNoMessage() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        screen.desk.answer(try plan(screen), .approve, note: "  ")
        screen.desk.answer(try plan(screen), .approve)
        try await sessionWait { worker.answers.count == 1 }
        worker.take("plan")
        try await sessionWait { screen.desk.front == nil }
        await sessionSettle()
        #expect(worker.answers.count == 1 && screen.sender.queue.isEmpty && screen.restored.isEmpty)
    }

    /// The answer is back before the phone has kept the note.
    @Test(.timeLimit(.minutes(1))) func aNoteThatIsStillBeingSavedGoesRightAfter() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        await screen.journal.hold(true)
        #expect(screen.desk.take("Use the new form"))
        try await sessionWait { worker.answers.count == 1 }
        worker.take("plan")
        try await sessionWait { screen.asks.asks.isEmpty }
        #expect(await server.accepted.isEmpty)
        await screen.journal.hold(false)
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Use the new form"])
    }

    @Test(.timeLimit(.minutes(1))) func aNoteThatCanNotBeSavedComesBackToTheField() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        await screen.journal.fill(true)
        #expect(screen.desk.take("Use the new form"))
        try await sessionWait { !screen.restored.isEmpty }
        worker.take("plan")
        try await sessionWait { screen.desk.front == nil }
        await sessionSettle()
        #expect(screen.restored == ["Use the new form"] && screen.sender.queue.isEmpty)
        #expect(await server.accepted.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func aRefusedPlanAnswerKeepsTheNoteUntilTheNextTry() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        try await answerPlan(screen)
        worker.refuse("plan", "invalid-params", "Not now")
        try await sessionWait { screen.desk.state == .refused("Not now") }
        await sessionSettle()
        #expect(await server.accepted.isEmpty && screen.cards == [.ask] && screen.desk.queue != nil)
        screen.desk.again()
        try await sessionWait { worker.answers.count == 2 }
        worker.take("plan")
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(worker.answers[1].option == "no")
        #expect(await server.accepted.map(\.said) == ["Use the new form"])
    }

    @Test(.timeLimit(.minutes(1))) func aPlanAnswerWithoutAWordInTimeGoesAgainWithItsNote() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        try await answerPlan(screen)
        try await sessionWait(12) { screen.desk.state == .unconfirmed }
        #expect(await server.accepted.isEmpty)
        screen.desk.again()
        try await sessionWait { worker.answers.count == 2 }
        worker.take("plan")
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Use the new form"])
    }

    /// The socket closes in the moment the phone keeps the note. That is no answer to the plan.
    @Test(.timeLimit(.minutes(1))) func aNoteDoesNotOvertakeThePlansAnswerWhenTheSocketClosesWhileItIsSaved() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        await screen.journal.hold(true)
        #expect(screen.desk.take("Use the new form"))
        try await sessionWait { worker.answers.count == 1 }
        worker.drop()
        try await sessionWait { screen.asks.asks.isEmpty }
        await screen.journal.hold(false)
        await sessionSettle()
        #expect(await server.accepted.isEmpty, "The agent reads the words while the plan still waits")
        try await sessionWait { screen.desk.state == .unconfirmed }
        screen.desk.again()
        try await sessionWait { worker.answers.count == 2 }
        worker.take("plan")
        try await sessionWait { await server.accepted.count == 1 }
    }

    @Test(.timeLimit(.minutes(1))) func aPlanAnswerLostWithTheSocketGoesAgainWithItsNote() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        try await answerPlan(screen)
        worker.drop()
        try await sessionWait { worker.sockets == 2 && screen.desk.state == .unconfirmed }
        #expect(await server.accepted.isEmpty)
        screen.desk.again()
        try await sessionWait { worker.answers.count == 2 }
        worker.take("plan")
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Use the new form"])
    }

    @Test(.timeLimit(.minutes(1))) func aNoteWaitsForTheEndOfTheTurnWhenThePlanNeverComesBack() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        try await answerPlan(screen)
        // The workspace took it, and its word for that is lost.
        worker.forget("plan")
        worker.drop()
        try await sessionWait { worker.sockets == 2 && screen.asks.session?.executionId != nil }
        #expect(screen.sender.queue.entries.map(\.text) == ["Use the new form"] && screen.cards == [.queue])
        screen.sender.live = nil
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Use the new form"])
    }

    @Test(.timeLimit(.minutes(1))) func aNoteOutlivesTheScreenItWasWrittenOn() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        try await answerPlan(screen)
        screen.closeDesk()
        await screen.stopListening()
        screen.sender.live = nil
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted.map(\.said) == ["Use the new form"])
        #expect(try await screen.journal.sendQueue(SessionTestServer.key).entries.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func aNoteForAPlanThatEndedMeanwhileStillGoesOnce() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        try await answerPlan(screen)
        worker.settle("plan", nil)
        worker.refuse("plan", "session-expired", "This request belongs to an expired execution.")
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(screen.said == ["Too late, it has ended"] && screen.restored.isEmpty)
        #expect(await server.accepted.map(\.said) == ["Use the new form"])
    }

    /// Words and files for a plan: both reach the agent, and nothing says that the iPhone is full.
    @Test(.timeLimit(.minutes(1))) func filesWithTheWordsForAPlanAreNoTrouble() async throws {
        let screen = try await asking(.plan(), mode: "plan")
        #expect(screen.desk.take("Use the new form", files: .picture))
        try await sessionWait { worker.answers.count == 1 && !screen.sender.submitting }
        await sessionSettle()
        #expect(screen.desk.trouble == nil)
        worker.take("plan")
        try await sessionWait { await server.accepted.count == 2 }
        #expect(await server.accepted.filter { $0.said == "Use the new form" }.count == 1)
        #expect(await server.accepted.filter { $0.said.contains("hello") }.count == 1)
    }

    // MARK: The plan Codex wrote

    private let codexPlan: [SessionTestRow] = [.said("Plan it"), .codexPlan("p1", "# Ship it\n1. Build")]

    private func codex(more rows: SessionTestRow..., writes: Bool = true) async throws -> SessionTestScreen {
        try await screen(codexPlan + rows, agent: "codex", mode: "plan", writes: writes)
    }

    @Test func approvingAPlanLeavesTheWaitingMessageAndItsFileAlone() async throws {
        let screen = try await codex(), shown = try plan(screen), composer = screen.store.composer
        screen.desk.hooks.clear = { composer.clear() }
        let file = ComposerItem(id: "photo", kind: .photo, name: "photo.png", detail: "4 bytes",
                                mimeType: "image/png", size: 4, file: "photo", state: .uploading(sent: 2))
        composer.show(ComposerText("With the photo"), [file])
        composer.send { content in try await screen.sender.send(content, options: SendOptions(agent: .codex)) }
        screen.desk.approveFromField(shown)
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted.first?.said == SessionPlan.goAhead)
        #expect(composer.isLeaving && composer.text.copied == "With the photo" && composer.items == [file])
    }

    @Test(arguments: [true, false])
    func aLiveAnswerOrWithdrawalRetiresThePlanBeforeHistoryCatchesUp(answered: Bool) async throws {
        let screen = try await codex(), chat = SessionChat()
        screen.desk.chat = chat
        defer { withExtendedLifetime(chat) {} }
        let shown = try plan(screen)
        let rows = answered ? codexPlan + [.said("Approved elsewhere", id: "mac"), .agent("Done")]
            : [codexPlan[0], .codexPlan("p1", "Withdrawn", more: #","retracted":true"#)]
        let messages = rows.map { row in
            CloudJSONValue.object(["msgId": .string(row.id), "kind": .string(row.kind),
                                   "payload": .string(row.payload), "createdAt": 1])
        }
        let live = try #require(TranscriptLiveWindow(.object([
            "messages": .array(messages), "messageFeed": ["epoch": "run", "sequence": 4],
        ])))
        chat.newest = SessionNewestRows(window: live, isHeard: true)
        #expect(screen.desk.front == nil)
        screen.store.composer.text = ComposerText("Keep me")
        screen.desk.hooks.clear = { [weak screen] in screen?.store.composer.clear() }
        screen.desk.approveFromField(shown)
        screen.desk.answer(shown, .approve)
        await sessionSettle()
        #expect(screen.store.composer.text.copied == "Keep me")
        #expect(await server.accepted.isEmpty)
    }

    @Test func editingARefusedGoAheadCannotApproveThePlan() async throws {
        let screen = try await codex()
        await server.refuseNext(503, "agent_credentials_unavailable")
        screen.desk.answer(try plan(screen), .approve)
        try await sessionWait { screen.sender.queue.entries.first?.state == .notSent }
        let id = try #require(screen.sender.queue.entries.first?.id)
        try #require(screen.sender.edit(id) != nil)
        try await screen.sender.change(id, to: SendContent(text: "Do not implement."))
        try await sessionWait { screen.sender.newest != nil }
        #expect(await server.accepted.map(\.said) == ["Do not implement."])
        let again = try await codex()
        #expect(again.store.planDecisions.approved("p1") == nil)
    }

    @Test func aCodexApprovalSurvivesAReopenOnlyAfterTheServerTakesIt() async throws {
        let screen = try await codex()
        await server.refuseNext(503, "agent_credentials_unavailable")
        screen.desk.answer(try plan(screen), .approve)
        try await sessionWait { screen.sender.queue.entries.first?.state == .notSent }
        let fresh = try await codex()
        #expect(fresh.desk.front != nil)
        fresh.desk.answer(try plan(fresh), .approve, note: "Keep the old API")
        try await sessionWait { fresh.sender.newest != nil }
        let again = try await codex()
        #expect(again.desk.front == nil)
        #expect(again.store.planDecisions.approved("p1") == true)
        let next = try await codex(more: .codexPlan("p2", "# Another plan"))
        #expect(try plan(next).source == .written("p2"))
    }

    @Test func onlyTheReceiptForThisAccountsGoAheadConfirmsAPlan() {
        let chat = SessionTestServer.key
        let other = ChatCacheKey(environment: chat.workspace.account.environment, accountID: "another",
                                 organizationID: chat.workspace.organizationID, workspaceID: chat.workspace.workspaceID, chatID: chat.chatID)
        SessionPlanDecisions(chat, settings: settings).keep(.sending("go"), for: "p")
        let plans = SessionPlanDecisions(chat, settings: settings)
        plans.accepted("something-else")
        #expect(plans.approved("p") == nil && !plans.closed("p"))
        plans.accepted("go")
        #expect(SessionPlanDecisions(chat, settings: settings).approved("p") == true)
        #expect(!SessionPlanDecisions(other, settings: settings).closed("p"))
    }

    @Test(.timeLimit(.minutes(1))) func approvingCodexPlanTellsItToGoAheadOnceAndLeavesPlanMode() async throws {
        let screen = try await codex()
        let shown = try plan(screen)
        #expect(shown.source == .written("p1") && shown.plan.steps == ["Build"])
        #expect(!screen.desk.takesWords && !screen.desk.take("Hello"))
        screen.desk.answer(shown, .approve)
        screen.desk.answer(shown, .approve)
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Implement the approved plan."])
        #expect(await server.accepted[0].permissionMode == .bypass)
        #expect(screen.store.picked?.permissionMode == "bypass" && screen.desk.front == nil && screen.said.isEmpty)
    }

    /// Without a note there is nothing to bring back: the field may hold other words by now.
    @Test(.timeLimit(.minutes(1))) func aSecondTapOnAPlansAnswerPutsNothingIntoTheField() async throws {
        let screen = try await codex(), shown = try plan(screen)
        screen.desk.answer(shown, .approve)
        screen.desk.answer(shown, .approve)
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(screen.restored.isEmpty)
    }

    /// The second tap of a person comes a tenth of a second later, while the card is fading away.
    @Test(.timeLimit(.minutes(1))) func aLateSecondTapOnAPlansAnswerSendsNothingMore() async throws {
        let screen = try await codex(), shown = try plan(screen)
        screen.desk.answer(shown, .approve)
        try await sessionWait { await server.accepted.count == 1 && !screen.sender.submitting }
        #expect(screen.desk.front == nil)
        screen.desk.answer(shown, .approve)
        await sessionSettle()
        #expect(await server.accepted.count == 1 && screen.sender.queue.entries.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func aNoteForCodexStandsBehindTheGoAheadAndAloneInTheChat() async throws {
        let screen = try await codex()
        screen.desk.answer(try plan(screen), .approve, note: "Keep the old API")
        try await sessionWait { await server.accepted.count == 1 }
        let sent = try #require(await server.accepted.first)
        #expect(sent.said == "Implement the approved plan.\n\nKeep the old API" && sent.bubble?.displayText == "Keep the old API")
        #expect(screen.sender.queue.delivered?.text == "Keep the old API")
    }

    @Test(.timeLimit(.minutes(1))) func rejectingCodexPlanOnlyPutsItAwayAlsoAfterARelaunch() async throws {
        let screen = try await codex()
        screen.desk.answer(try plan(screen), .reject)
        #expect(screen.desk.front == nil && screen.store.picked == nil)
        await sessionSettle()
        #expect(await server.accepted.isEmpty && screen.sender.queue.isEmpty)
        let again = try await codex()
        #expect(again.desk.front == nil)
        // A newer plan is another one.
        let newer = try await codex(more: .codexPlan("p2", "# Ship it later"))
        #expect(try plan(newer).source == .written("p2"))
    }

    @Test(.timeLimit(.minutes(1))) func aNewerMessageFromYouEndsCodexPlan() async throws {
        let screen = try await codex()
        #expect(screen.desk.front != nil)
        await server.append(.said("Forget it", id: "newer"))
        await screen.store.open()
        #expect(screen.desk.front == nil)
    }

    @Test(.timeLimit(.minutes(1))) func codexPlanWaitsWhileTheAgentWorksOrAMessageIsOnItsWay() async throws {
        let screen = try await codex()
        screen.sender.live = .working
        #expect(screen.desk.front == nil)
        screen.sender.live = nil
        #expect(screen.desk.front != nil)
        await server.refuseNext(503, "agent_credentials_unavailable")
        try await screen.sender.send("Hello", options: SendOptions(agent: .codex))
        try await sessionWait { screen.sender.queue.entries.first?.state == .notSent }
        #expect(screen.desk.front == nil && screen.cards == [.queue])
    }

    /// The agent is done with your go-ahead before the phone has read the chat again.
    @Test(.timeLimit(.minutes(1))) func aPlanYouApprovedDoesNotComeBackBeforeTheChatIsReadAgain() async throws {
        let screen = try await codex()
        screen.desk.answer(try plan(screen), .approve)
        try await finish(screen)
        #expect(screen.desk.front == nil, "The plan can be approved a second time")
    }

    @Test(.timeLimit(.minutes(1))) func aGoAheadThatCanNotBeSavedKeepsThePlanAndBringsTheNoteBack() async throws {
        let screen = try await codex()
        await screen.journal.fill(true)
        screen.desk.answer(try plan(screen), .approve, note: "Keep the old API")
        try await sessionWait { screen.said == ["iPhone is full, not saved"] }
        #expect(screen.restored == ["Keep the old API"] && screen.desk.front != nil && screen.sender.queue.isEmpty)
        await screen.journal.fill(false)
        screen.desk.answer(try plan(screen), .approve)
        try await sessionWait { await server.accepted.count == 1 }
        #expect(screen.said.count == 1)
    }

    @Test(.timeLimit(.minutes(1))) func aNewChatGetsThePlanAsAFileAndTheCardGoes() async throws {
        let screen = try await codex()
        #expect(screen.desk.newChat == nil)
        var started: [SendContent] = []
        screen.desk.hooks.newChat = { content, options, done in
            done()
            started.append(content)
            #expect(options.agent == .codex && options.permissionMode == .bypass, "The new chat plans again")
        }
        screen.desk.newChat?(try plan(screen))
        #expect(screen.store.planDecisions.approved("p1") == nil)
        #expect(started.map(\.text) == ["Implement the attached approved plan."] && started.first?.names == ["plan.md"])
        #expect(screen.desk.front == nil)
        #expect(await server.accepted.isEmpty)
    }

    @Test func onlyCodexsNewestPlanOfTheLastTurnCounts() throws {
        func written(_ rows: SessionTestRow...) throws -> String? { SessionPlan.written(in: try SessionTestRow.snapshot(rows))?.id }
        #expect(try written() == nil)
        #expect(SessionPlan.written(in: nil) == nil)
        #expect(try written(.said("Plan it"), .codexPlan("a", "One"), .codexPlan("b", "Two"), .agent("More")) == "b")
        #expect(try written(.codexPlan("a", "One"), .said("No")) == nil)
        #expect(try written(.codexPlan("a", "One"), .codexPlan("b", "Two", more: #","retracted":true"#)) == "a")
        #expect(try written(.codexPlan("a", "One"), .codexPlan("b", "  ")) == "a")
        // A helper's words are its own, also when they stand under your name.
        #expect(try written(.codexPlan("a", "One"), .codexPlan("b", "Two", more: #","parentToolId":"t""#),
                            .said("Look", more: #","parentToolId":"t""#)) == "a")
    }

    // MARK: A plan that was set aside

    private static let review = "99999999-9999-4999-8999-999999999999"
    private let parked: [SessionTestRow] = [.said("Plan it"), .tool("plan-row", """
        "toolCallId":"t","title":"ExitPlanMode","status":"pending","rawInput":{"plan":"# Ship it"},"rawOutput":{"zerosPlanReview":"\(review)"}
        """)]

    private func setAside() async throws -> SessionTestScreen { try await screen(parked, mode: "plan") }

    @Test(.timeLimit(.minutes(1))) func theAnswerToAPlanThatWasSetAsideGoesFirstAndTheNoteBehindIt() async throws {
        let screen = try await setAside()
        let shown = try plan(screen)
        #expect(shown.source == .parked(Self.review) && !screen.desk.takesWords && !screen.desk.take("Hello"))
        screen.desk.answer(shown, .approve, note: "Keep the old API")
        try await sessionWait { await server.accepted.count == 1 }
        #expect(screen.desk.front == nil && screen.store.picked?.permissionMode == "bypass")
        try await sessionWait { screen.sender.queue.entries.map(\.text) == ["Keep the old API"] }
        try await finish(screen)
        try await sessionWait { await server.accepted.count == 2 }
        let sent = await server.accepted
        #expect(sent.map(\.said) == ["Approved the plan", "Keep the old API"])
        #expect(sent[0].planReview?.id == Self.review && sent[0].planReview?.decision == .approve && sent[0].mode == .prompt)
        #expect(sent[0].model == nil && sent[0].permissionMode == nil)
        #expect(sent[1].planReview == nil && sent[1].permissionMode == .bypass)
    }

    @Test(.timeLimit(.minutes(1))) func rejectingAPlanThatWasSetAsideIsOneMessageAndKeepsPlanMode() async throws {
        let screen = try await setAside()
        let shown = try plan(screen)
        screen.desk.answer(shown, .reject)
        screen.desk.answer(shown, .reject)
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Rejected the plan"])
        #expect(await server.accepted[0].planReview?.decision == .reject && screen.store.picked == nil)
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerToAPlanThatWasSetAsideAndCanNotBeSavedBringsTheNoteBack() async throws {
        let screen = try await setAside()
        await screen.journal.fill(true)
        screen.desk.answer(try plan(screen), .approve, note: "Keep the old API")
        try await sessionWait { screen.said == ["iPhone is full, not saved"] }
        #expect(screen.restored == ["Keep the old API"] && screen.desk.front != nil && screen.sender.queue.isEmpty)
    }

    // MARK: What went wrong

    @Test func anotherPhoneRetriesAtTheSpeedOfTheOriginalMessage() async throws {
        let screen = try await screen([.failed("Fix login")])
        let original = CloudPromptRequest(chatId: "chat", userMessageId: "yours", agentId: .claude, model: "opus",
                                          speed: .fast, prompt: [.text(text: "Fix login", annotations: nil)], startedAt: 1)
        _ = await server.send(SessionTestServer.key, body: try JSONEncoder().encode(original))
        await server.end("yours", "failed", ["begun": true])
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { !screen.desk.acting }
        try await sessionWait { await server.accepted.count == 2 }
        #expect(await server.accepted.last?.speed == .fast)
    }

    @Test func aRetryWithNoRecordedSpeedNeverTakesFastFromTheField() async throws {
        await server.offer(try FixtureTransport.fieldOptions(SessionTestServer.key.workspace.workspaceID, scenario: "fast"))
        let screen = try await screen([.failed("Fix login")])
        screen.store.picked = AgentChoice(agent: "claude", model: "claude-opus-5-5", speed: .fast, permissionMode: "bypass")
        let read = screen.workspaces.agentOptions(screen.desk.key)?.value
        #expect(screen.store.sendOptions(read)?.speed == .fast)
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted.first?.speed == .off)
    }

    @Test func aNormalSpeedRefusalKeepsTheOrdinaryReason() async throws {
        let screen = try await screen()
        await server.refuseNext(503, "prompt_speed_unavailable")
        try await screen.sender.send("Next", options: SendOptions(model: "opus", speed: .off))
        await screen.sender.posting?.value
        #expect(screen.desk.why == "Couldn’t be sent")
    }

    @Test(.timeLimit(.minutes(1))) func tryAgainSendsTheMessageOnceHoweverOftenItIsTapped() async throws {
        let screen = try await screen([.failed("Fix the login page")])
        let card = try trouble(screen)
        #expect(card.kind == .stopped && screen.cards == [.error])
        screen.desk.act(.tryAgain, on: card)
        screen.desk.act(.tryAgain, on: card)
        #expect(screen.desk.acting)
        try await sessionWait { await server.accepted.count == 1 && !screen.desk.acting }
        // It is on its way, so the card is gone.
        #expect(screen.desk.trouble == nil && screen.cards.isEmpty)
        await sessionSettle()
        #expect(await server.accepted.map(\.said) == ["Fix the login page"])
        #expect(screen.desk.outgoing.map(\.text) == ["Continue"])
        let sent = try #require(await server.accepted.first)
        #expect(sent.bubble?.displayText == "Continue" && sent.bubble?.retryText == "Fix the login page")
        #expect(screen.said.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func retryingFromHistoryKeepsBothDeliberateMessagesAndSendsTheOriginalAgain() async throws {
        let screen = try await screen([
            .said("Check the notebook", id: "one"), .said("Check the notebook", id: "two"),
            .said("Continue", id: "retry", more: #","retryText":"Check the notebook","turnSummary":{"status":"failed"}"#),
        ])
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { screen.sender.queue.delivered != nil }
        let sent = try #require(await server.accepted.first)
        #expect(sent.said == "Check the notebook" && sent.bubble?.retryText == sent.said)
        #expect(sent.bubble?.displayText == "Continue")
        await server.append(.said(try #require(sent.bubble?.displayText), id: sent.userMessageId))
        await screen.store.open()
        #expect(screen.desk.outgoing.isEmpty)
        #expect(SessionOwnMessage.held(in: screen.store.transcript.value).map(\.text)
            == ["Check the notebook", "Check the notebook", "Continue", "Continue"])
    }

    @Test(arguments: ["Look", ""]) func aRetryOnAnotherPhoneRebuildsThePhoto(words: String) async throws {
        let screen = try await screen([.said(words, more: #"""
        ,"turnSummary":{"status":"failed"},"attachments":[{"name":"view.jpg","mimeType":"image/jpeg","kind":"image",
        "attachmentId":"photo","delivery":"reference","diskPath":"files/view.jpg","size":123}]
        """#)])
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { !screen.desk.acting }
        await sessionSettle()
        let request = try #require(await server.accepted.first)
        let saved = PromptAttachment.recover(request)
        #expect(saved.text == words && saved.attachments.map(\.id) == ["photo"])
        #expect(request.prompt.count == (words.isEmpty ? 1 : 2))
        guard case .text(let reference, _)? = request.prompt.last else {
            Issue.record("Missing reference")
            return
        }
        #expect(reference.contains("files/view.jpg") && request.bubble?.displayText == "Continue")
    }

    @Test func continuingAPhotoFromHistoryKeepsOneInstruction() async throws {
        let instruction = String(decoding: try JSONEncoder().encode(ChatSender.continuation), as: UTF8.self)
        let screen = try await screen([.said("Continue", more: #"""
        ,"retryText":\#(instruction),"turnSummary":{"status":"failed"},"attachments":[{"name":"view.jpg",
        "mimeType":"image/jpeg","kind":"image","attachmentId":"photo","delivery":"reference","diskPath":"files/view.jpg"}]
        """#), .agent("I’ll look")])
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { await server.accepted.count == 1 }
        let sent = try #require(await server.accepted.first)
        #expect(sent.said == ChatSender.continuation && sent.bubble?.retryText == ChatSender.continuation)
        #expect(sent.prompt.count == 2 && PromptAttachment.recover(sent).attachments.map(\.id) == ["photo"])
    }

    @Test func aMissingFileStopsTheWholeRetry() async throws {
        let screen = try await screen([.said("Compare", more: #"""
        ,"turnSummary":{"status":"failed"},"attachments":[
        {"name":"one.jpg","mimeType":"image/jpeg","kind":"image","diskPath":"one.jpg"},
        {"name":"two.jpg","mimeType":"image/jpeg","kind":"image"}]
        """#)])
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { !screen.desk.acting }
        #expect(screen.said.first?.contains("file") == true)
        #expect(screen.sender.queue.isEmpty && screen.desk.trouble != nil)
        #expect(await server.accepted.isEmpty)
    }

    @Test func aSteerAtThePageBoundaryDoesNotReplaceTheOriginalRequest() async throws {
        let steer = SessionTestRow.said("Also this", id: "steer", more: #","steeredTurnId":"yours""#)
        let work = (1...498).map { SessionTestRow.tool("tool-\($0)", #""status":"completed","rawInput":{}"#) }
        // The reader fetches the opening for a steer. Lose that read so Try again must recover it.
        await server.loseNextOpening()
        let screen = try await screen([.failed("First request"), steer] + work + [.notice("protocol-error")])
        #expect(screen.store.transcript.value?.read.snapshot?.rows[0] == nil)
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted.first?.said == ChatSender.continuation + "First request")
    }

    @Test func theInstructionAloneCannotBeSent() async throws {
        let screen = try await screen([.agent("Done"), .notice("protocol-error")])
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { !screen.desk.acting }
        #expect(!screen.said.isEmpty && screen.sender.queue.isEmpty)
        #expect(await server.accepted.isEmpty)
    }

    @Test func liveWorkCountsBeforeHistoryCatchesUp() async throws {
        let screen = try await screen([.failed("Check the notebook")])
        let scope = OrganizationStores(key: SessionTestServer.owner, generation: UUID(), transport: server,
                                       cache: screen.journal, isPersonal: false, now: Date.init)
        let organization = try await FixtureTransport().identity(for: FixtureTransport.account).organizations[0]
        scope.organization = { organization }
        let model = SessionModel(store: screen.store, scope: scope)
        #expect(model.desk.trouble == nil)
        await scope.workspaces.openWorkspace(model.workspace)
        try #require(model.desk.canAct)
        #expect(model.chat.page == nil)
        let rows = [SessionTestRow.failed("Check the notebook"), .agent("Done")].map { row in
            CloudJSONValue.object(["msgId": .string(row.id), "kind": .string(row.kind), "createdAt": 1,
                                   "payload": .string(row.payload)])
        }
        let feed: CloudJSONValue = ["epoch": "run", "sequence": 1]
        model.chat.newest = SessionNewestRows(window: try #require(TranscriptLiveWindow(
            .object(["messages": .array(rows), "messageFeed": feed]))), isHeard: true)
        model.desk.act(.tryAgain, on: try #require(model.desk.trouble))
        try await sessionWait { await server.accepted.count == 1 && !model.desk.acting }
        #expect(await server.accepted.first?.said == ChatSender.continuation + "Check the notebook")
    }

    @Test(arguments: [true, false]) func aFailureAheadOfHistoryChecksTheFailedTurnsWork(worked: Bool) async throws {
        let screen = try await screen([.said("One"), .agent("Done")])
        try await screen.sender.send("Two", options: SendOptions())
        try await sessionWait { screen.sender.queue.delivered != nil }
        let id = try #require(screen.sender.queue.delivered?.id)
        await server.end(id, "failed", ["begun": true])
        await screen.sender.refreshDelivered()
        await server.append(.said("Two", id: id, more: #","turnSummary":{"status":"failed"}"#))
        if worked { await server.append(.tool("step", #""status":"completed","rawInput":{}"#)) }
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { await server.accepted.count == 2 }
        #expect(await server.accepted.last?.said == (worked ? ChatSender.continuation : "") + "Two")
    }

    @Test(arguments: [false, true]) func anInterruptedTurnWithoutASummaryChecksForWorkBeforeRetry(worked: Bool) async throws {
        let screen = try await screen([.said("Earlier")])
        let id = try await screen.sender.send(SendContent(text: "Check the notebook"), options: SendOptions())
        try await sessionWait { screen.sender.queue.delivered != nil }
        await server.append(.said("Check the notebook", id: id))
        await screen.store.open()
        await server.end(id, "interrupted")
        await screen.sender.refreshDelivered()
        if worked { await server.append(.agent("Done")) }
        let reads = screen.store.transcript.ended
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { !screen.desk.acting }
        await sessionSettle()
        #expect(screen.store.transcript.ended > reads)
        #expect(await server.accepted.count == 2)
        let sent = try #require(await server.accepted.last)
        #expect(sent.userMessageId != id && sent.bubble?.displayText == "Continue")
        #expect(sent.said == (worked ? ChatSender.continuation : "") + "Check the notebook")
    }

    @Test func anInterruptedRetryReadsPastAnAnswerAlreadyOnItsWay() async throws {
        let screen = try await screen([.said("Earlier")])
        let id = try await screen.sender.send(SendContent(text: "Check the notebook"), options: SendOptions())
        try await sessionWait { screen.sender.queue.delivered != nil }
        await server.append(.said("Check the notebook", id: id))
        await screen.store.open()

        // The server has answered with just the opening. The phone hasn't received that answer yet.
        let (hold, release) = AsyncStream.makeStream(of: Void.self)
        defer { release.finish() }
        await server.holdNextHistory(until: hold)
        let earlier = Task { await screen.store.open() }
        try await sessionWait { await server.historyHold == nil }
        await server.append(.agent("Done"))
        await server.end(id, "interrupted")
        await screen.sender.refreshDelivered()
        screen.desk.act(.tryAgain, on: try trouble(screen))
        await sessionSettle()
        #expect(screen.desk.acting)
        #expect(await server.accepted.count == 1)

        release.finish()
        await earlier.value
        try await sessionWait { await server.accepted.count == 2 }
        #expect(await server.accepted.last?.said == ChatSender.continuation + "Check the notebook")
    }

    @Test func anUnresolvedFailureDoesNotRestartTheAgent() async throws {
        let screen = try await screen([.said("Old")])
        let id = try await screen.sender.send(SendContent(text: "New"), options: SendOptions())
        try await sessionWait { screen.sender.queue.delivered != nil }
        await server.end(id, "failed", ["begun": true])
        await screen.sender.refreshDelivered()
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { !screen.desk.acting }
        #expect(screen.desk.trouble != nil && !screen.said.isEmpty)
        #expect(await server.accepted.count == 1)
    }

    /// The second tap of a person comes a tenth of a second later, while the card is fading away.
    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func aLateSecondTapOnTheCardSendsNothingMore(later: Bool) async throws {
        let screen = try await screen([.failed("Fix the login page", reason: "blocking_limit")]), card = try trouble(screen)
        let action: SessionTrouble.Action = later ? .continueThen(Date().addingTimeInterval(3600)) : .tryAgain
        screen.desk.act(action, on: card)
        try await sessionWait { screen.desk.trouble == nil && !screen.desk.acting && !screen.sender.submitting }
        await sessionSettle()
        screen.desk.act(action, on: card)
        await sessionSettle()
        #expect(await server.accepted.count + screen.sender.queue.entries.count == 1)
    }

    @Test(.timeLimit(.minutes(1))) func tryAgainGoesOnWhereTheAgentHadBegun() async throws {
        let screen = try await screen([.failed("Fix the login page"), .agent("I’ll look at it")])
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted[0].said == ChatSender.continuation + "Fix the login page")
        #expect(await server.accepted[0].bubble?.displayText == "Continue")
    }

    @Test(.timeLimit(.minutes(1))) func continueTellsTheAgentToGoOnEvenIfItDidNothingYet() async throws {
        let screen = try await screen([.failed("Fix the login page", reason: "max_tokens")])
        #expect(try trouble(screen).kind == .cutOff)
        screen.desk.act(.goOn, on: try trouble(screen))
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted[0].userMessageId != "21f3188b-3153-5557-ba7b-a275e4629332")
        #expect(await server.accepted[0].said == ChatSender.continuation + "Fix the login page")
    }

    @Test(.timeLimit(.minutes(1))) func aMessageForLaterTakesTheCardAwayAndWaitsInTheQueue() async throws {
        let screen = try await screen([.failed("Fix the login page", reason: "blocking_limit")])
        let time = Date().addingTimeInterval(3600), card = try trouble(screen)
        #expect(card.kind == .limit(until: nil))
        screen.desk.act(.continueThen(time), on: card)
        screen.desk.act(.continueThen(time), on: card)
        try await sessionWait { screen.cards == [.queue] && !screen.desk.acting }
        #expect(screen.desk.queue?.wait == .until(time) && screen.desk.queue?.count == 1 && screen.desk.trouble == nil)
        await sessionSettle()
        #expect(await server.accepted.isEmpty)
        // Deleted again, nothing is on its way any more: the card says once more what stopped the agent.
        screen.desk.act(.delete(try #require(screen.desk.queue?.first)))
        try await sessionWait { screen.cards == [.error] }
    }

    @Test func bothPhonesUseTheSameContinuationIDWithoutChangingCase() async throws {
        for (chat, message, expected) in [
            ("chat-1", "message-1", "97c68fed-7ba4-5720-97ad-6d45adb92486"),
            ("0b0f7a52-6f0e-4c1c-8a50-0f3f5b8d9a11", "B3E6D7C2-1111-4222-8333-444455556666", "04eb687b-2ecd-58db-9b20-118fe7c13d8d")
        ] {
            let key = ChatCacheKey(workspace: SessionTestServer.key.workspace, chatID: chat)
            let store = ChatStore(key: key, cache: SessionTestJournal(), transport: server, metadata: { _ in nil })
            try await store.sender.tryAgain(continuing: false, original: "Check", turn: message, options: SendOptions(),
                                            at: Date().addingTimeInterval(3600))
            #expect(store.sender.queue.head?.id == expected)
            store.invalidate()
        }
    }

    private func scheduled() async throws -> SessionTestScreen {
        let screen = try await screen([.failed("Check the notebook", reason: "blocking_limit")])
        screen.desk.act(.continueThen(Date().addingTimeInterval(3600)), on: try trouble(screen))
        try await sessionWait { screen.sender.queue.head != nil && !screen.desk.acting }
        return screen
    }

    @Test func twoPhonesScheduleOneContinuationButAnEditIsItsOwnMessage() async throws {
        let first = try await scheduled(), second = try await scheduled()
        let id = try #require(first.sender.queue.head?.id)
        #expect(second.sender.queue.head?.id == id)
        #expect(id == "21f3188b-3153-5557-ba7b-a275e4629332")
        try #require(first.sender.edit(id) != nil)
        try await first.sender.change(id, to: SendContent(text: "Use my correction"))
        let edited = try #require(first.sender.queue.head)
        #expect(edited.id != id && edited.scheduledTurn == nil)
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: edited.body).userMessageId == edited.id)
        await first.sender.stopTurn()
        try await first.sender.send("Do this first", options: SendOptions())
        #expect(first.sender.queue.entries.contains { $0.text == "Use my correction" })
    }

    @Test(.timeLimit(.minutes(1)), arguments: ["upload", "other phone", "success"])
    func onlyOneContinuationAfterManualCompact(change: String) async throws {
        let other = try await scheduled()
        let id = try #require(other.sender.queue.head?.id)
        let screen = try await screen([.failed("Check the notebook", reason: "prompt_too_long")])
        worker.offerCompact()
        try await screen.listen()
        screen.desk.act(.compact, on: try trouble(screen))
        try await sessionWait { worker.compacts.count == 1 }
        if change == "upload" {
            let upload = WaitingUpload(target: .message, text: ComposerText("A correction"), items: [], agent: .claude,
                                       model: "opus", effort: nil, permissionMode: nil, preamble: nil)
            try await screen.sender.keepUpload(upload)
            #expect(screen.desk.trouble == nil)
        } else if change == "other phone" {
            await server.alreadySent(id)
        }
        await server.append(.tool("shorter", #""toolKind":"compaction","rawInput":{"trigger":"manual"},"status":"completed""#))
        try await sessionWait(9) { !screen.desk.acting }
        await screen.sender.posting?.value
        #expect(await server.accepted.map(\.userMessageId) == (change == "success" ? [id] : []))
        #expect(screen.sender.queue.entries.isEmpty && screen.said.isEmpty)
        if change == "other phone" { #expect(screen.desk.trouble == nil) }
    }

    @Test(arguments: ["stop", "here", "elsewhere"]) func aScheduledRetryDoesNotOutliveItsTurn(change: String) async throws {
        let screen = try await screen([.failed("Check the notebook", reason: "blocking_limit")])
        screen.desk.act(.continueThen(Date().addingTimeInterval(3600)), on: try trouble(screen))
        try await sessionWait { screen.cards == [.queue] && !screen.desk.acting }
        switch change {
        case "stop":
            await screen.sender.stopTurn()
            await screen.sender.resume()
        case "here":
            try await screen.sender.send("Never mind", options: SendOptions())
        default:
            await server.append(.said("Never mind", id: "newer"))
            await screen.store.open()
            await screen.sender.chatRead()
        }
        await screen.sender.drain()
        #expect(!screen.sender.queue.entries.contains { $0.notBefore != nil })
        #expect(await server.accepted.allSatisfy { $0.said == "Never mind" })
    }

    @Test(.timeLimit(.minutes(1))) func theCardIsAwayWhileTheAgentWorksAndAfterYourNextMessage() async throws {
        let screen = try await screen([.failed("Fix the login page")])
        screen.sender.live = .working
        #expect(screen.desk.trouble == nil)
        screen.sender.live = nil
        #expect(screen.desk.trouble != nil)
        let id = try await screen.sender.send(SendContent(text: "Never mind"), options: SendOptions())
        #expect(screen.desk.trouble == nil)
        try await sessionWait { screen.sender.queue.delivered != nil }
        #expect(screen.desk.trouble == nil)
        await server.append(.said("Never mind", id: id))
        await screen.store.open()
        #expect(screen.desk.trouble == nil && screen.desk.outgoing.isEmpty)
        try await finish(screen)
        #expect(screen.desk.trouble == nil)
    }

    /// The turn is over before the phone has read the chat again.
    @Test(.timeLimit(.minutes(1))) func anOldTroubleDoesNotComeBackBeforeTheChatIsReadAgain() async throws {
        let screen = try await screen([.failed("Fix the login page")])
        try await screen.sender.send("Never mind", options: SendOptions())
        try await finish(screen)
        #expect(screen.desk.trouble == nil, "The card is about a turn that a newer one followed")
    }

    @Test(.timeLimit(.minutes(1))) func aRefusedMessageTakesThePlaceOfTheTrouble() async throws {
        let screen = try await screen([.failed("Fix the login page")])
        await server.refuseNext(429, "rate_limited")
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { screen.desk.queue?.wait == .refused("rate_limited") }
        #expect(screen.cards == [.queue] && screen.desk.why == "Too many messages at once")
        let entry = try #require(screen.sender.queue.entries.first)
        let message = try #require(screen.desk.messages.first)
        #expect(entry.text == "Continue" && message.text == entry.text && message.id == entry.id)
        let retry = try #require(screen.desk.queue?.action)
        #expect(retry == .retry(entry.id))
        #expect(await server.accepted.isEmpty)
        screen.desk.act(retry)
        try await sessionWait { await server.accepted.count == 1 && screen.desk.queue == nil }
        let sent = try #require(await server.accepted.first)
        #expect(sent.userMessageId == entry.id && sent.said == "Fix the login page")
        #expect(sent.bubble?.displayText == "Continue" && sent.bubble?.retryText == "Fix the login page")
    }

    @Test(.timeLimit(.minutes(1))) func aRetryThatCanNotBeSavedSaysSoAndKeepsTheCard() async throws {
        let screen = try await screen([.failed("Fix the login page")])
        await screen.journal.fill(true)
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { !screen.said.isEmpty }
        #expect(screen.said == ["iPhone is full, not saved"] && !screen.desk.acting)
        #expect(screen.cards == [.error] && screen.sender.queue.isEmpty)
        await screen.journal.fill(false)
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { await server.accepted.count == 1 }
    }

    // MARK: What VoiceOver hears

    /// Every change of the queue once, in the words of the Accessibility board, and not again while it stays.
    @Test func theQueueTellsOnceWhatChanged() async throws {
        let desk = try await screen().desk
        func says(_ old: SessionCardsHeard.Queue?, _ new: SessionCardsHeard.Queue?, isRead: Bool = true) -> String? {
            desk.spoken(from: SessionCardsHeard(queue: old, isRead: isRead), to: SessionCardsHeard(queue: new, isRead: true))
        }
        #expect(says(nil, .queued(1)) == "Queued." && says(.queued(1), .queued(1)) == nil && says(.queued(1), .queued(2)) == "Queued.")
        #expect(says(.queued(2), .queued(1)) == nil && says(.queued(1), nil) == nil)
        #expect(says(.queued(2), .stopped(2)) == "Stopped. 2 messages paused." && says(.stopped(2), .stopped(3)) == nil)
        #expect(says(nil, .stopped(1)) == "Stopped. 1 message paused.")
        #expect(says(nil, .notSent) == "Not sent." && says(.notSent, .notSent) == nil)
        #expect(says(.queued(1), .unsure) == "Not sure if it arrived" && says(.unsure, .unsure) == nil)
        #expect(says(nil, .queued(2), isRead: false) == nil, "What waited before you opened the chat is no news")
    }

    @Test(.timeLimit(.minutes(1))) func theCardInFrontTellsItsTitleOnceAndThatAnAnswerDidNotArrive() async throws {
        let before = SessionCardsHeard(isRead: true)
        let screen = try await asking(.approval("a")), desk = screen.desk
        let first = desk.heard
        #expect(desk.spoken(from: before, to: first) == "Do you want to run this command?")
        #expect(desk.spoken(from: first, to: first) == nil)
        // Another one behind it changes nothing in front.
        worker.ask(.approval("b", title: "Edit"))
        try await sessionWait { screen.asks.waiting.count == 2 }
        #expect(desk.heard == first)
        worker.settle("a", nil)
        try await sessionWait { screen.asks.waiting.count == 1 }
        let second = desk.heard
        #expect(second != first && desk.spoken(from: first, to: second) != nil)
        var refused = second
        refused.problem = "Pick a route"
        #expect(desk.spoken(from: second, to: refused) == "Pick a route" && desk.spoken(from: refused, to: refused) == nil)
        #expect(desk.spoken(from: refused, to: second) == nil, "Going again is no news")
    }

    @Test(.timeLimit(.minutes(1))) func whatWentWrongIsToldOnceAndBeforeTheQueue() async throws {
        let screen = try await screen([.failed("Fix the login page"), .notice("model-unavailable")]), desk = screen.desk
        var before = SessionCardsHeard(isRead: true)
        before.queue = .queued(1)
        #expect(desk.spoken(from: before, to: desk.heard) == "Opus 5.5 isn’t available")
        #expect(desk.spoken(from: desk.heard, to: desk.heard) == nil)
    }

    @Test(.timeLimit(.minutes(1))) func aFullQueueCanBeManagedBehindAnErrorWithoutAnAction() async throws {
        let screen = try await screen([.said("Earlier")])
        let id = try await screen.sender.send(SendContent(text: "Run the checks"), options: SendOptions())
        try await sessionWait { screen.sender.queue.delivered != nil }
        for index in 1...ChatSendQueue.limit {
            try await screen.sender.send("Follow up \(index)", options: SendOptions())
        }
        await server.append(.said("Run the checks", id: id, more: #","turnSummary":{"agentId":"claude","status":"failed"}"#))
        await server.append(.notice("auth-required"))
        await server.end(id, "failed", ["begun": true])
        await screen.store.open()
        await screen.sender.refreshDelivered()
        let card = try trouble(screen)
        guard case .signedOut = card.kind else { Issue.record("Missing sign-in guidance"); return }
        #expect(card.action(now: .now) == nil && !screen.desk.canClose(card))
        #expect(screen.cards == [.error] && screen.sender.queue.isFull)
        #expect(screen.desk.waitingBehindError == "20 messages wait")
        let first = try #require(screen.desk.messages.first)
        #expect(first.canDelete && screen.desk.queue?.action == .resume)
        screen.desk.act(.delete(first.id))
        try await sessionWait { screen.desk.messages.count == 19 }
        #expect(!screen.sender.queue.isFull && screen.desk.waitingBehindError == "19 messages wait")
        #expect(await server.accepted.count == 1)
        screen.desk.act(.resume)
        try await sessionWait { await server.accepted.count == 2 }
        #expect(await server.accepted.last?.said == "Follow up 2")
    }

    /// What waits behind the turn that failed waits for Resume, whatever becomes of the retry.
    @Test(.timeLimit(.minutes(1))) func aRetryThatCanNotBeSavedLeavesThePauseAfterTheError() async throws {
        let screen = try await screen([.said("Earlier")])
        try await screen.sender.send("one", options: SendOptions())
        try await sessionWait { screen.sender.queue.delivered != nil }
        try await screen.sender.send("two", options: SendOptions())
        let id = try #require(screen.sender.queue.delivered?.id)
        await server.end(id, "failed", ["begun": true])
        await server.append(.said("one", id: id, more: #","turnSummary":{"status":"failed"}"#))
        await screen.sender.refreshDelivered()
        #expect(screen.cards == [.error] && screen.desk.queue?.wait == .pausedByError)
        #expect(screen.desk.waitingBehindError == "1 message waits")
        await screen.journal.fill(true)
        screen.desk.act(.tryAgain, on: try trouble(screen))
        try await sessionWait { !screen.said.isEmpty }
        #expect(screen.said == ["iPhone is full, not saved"])
        #expect(screen.desk.queue?.wait == .pausedByError, "The next message goes without your Resume")
    }

    @Test(.timeLimit(.minutes(1))) func anotherModelIsChosenFirstAndThenItGoesOnce() async throws {
        let screen = try await screen([.failed("Fix the login page"), .notice("model-unavailable")])
        #expect(try trouble(screen).kind == .modelUnavailable("Opus 5.5"))
        let card = try trouble(screen)
        #expect(screen.desk.offers.agents.map(\.id) == ["claude"], "A chat keeps its agent")
        #expect(screen.desk.offers.agents[0].models.map(\.name) == ["Opus 5.5", "Sonnet 5.5"])
        #expect(screen.desk.offers.without(card.missingModel).agents[0].models.map(\.name) == ["Sonnet 5.5"])
        // Chosen twice before the menu has closed.
        for _ in 0..<2 {
            screen.desk.pick("sonnet", of: "claude")
            screen.desk.act(.chooseModel, on: card)
        }
        try await sessionWait { await server.accepted.count == 1 && !screen.desk.acting }
        await sessionSettle()
        #expect(await server.accepted.map(\.model) == ["sonnet"])
        let sent = try #require(await server.accepted.first)
        #expect(sent.said == "Fix the login page" && sent.bubble?.retryText == sent.said)
        #expect(sent.bubble?.displayText == "Continue" && screen.desk.outgoing.map(\.text) == ["Continue"])
    }

    @Test func theOnlyModelStaysInTheMenu() {
        let offers = SessionOffers(agents: [.init(id: "claude", name: "Claude Code", models: [.init(id: "opus", name: "Opus 5.5")])])
        #expect(offers.without("Opus 5.5") == offers && offers.without(nil) == offers)
    }

    /// The workspace's list of models comes after the chat: the card then has the model's name and not its id.
    @Test(.timeLimit(.minutes(1))) func aModelGetsItsNameOnceTheListIsRead() async throws {
        let screen = try await screen([.failed("Fix the login page"), .notice("model-unavailable")], options: false)
        #expect(try trouble(screen).kind == .modelUnavailable("opus"))
        await screen.workspaces.loadAgentOptions(SessionTestServer.key.workspace)
        #expect(try trouble(screen).kind == .modelUnavailable("Opus 5.5"))
    }

    @Test(.timeLimit(.minutes(1))) func compactingPutsTheCardAwayOnlyWhenTheWorkspaceTakesIt() async throws {
        let screen = try await screen([.failed("Fix the login page", reason: "prompt_too_long")])
        let card = try trouble(screen)
        // The card needs the open session, so the phone listens although no turn runs.
        #expect(card.kind == .tooLong && screen.desk.listening == "claude")
        screen.desk.act(.compact, on: card)
        try await sessionWait { screen.said.count == 1 }
        #expect(screen.said == ["Couldn’t compact this chat"] && screen.desk.trouble == card)
        try await screen.listen()
        screen.desk.act(.compact, on: card)
        screen.desk.act(.compact, on: card)
        try await sessionWait { worker.compacts.count == 1 }
        worker.refuseCompact("There is nothing to compact yet.")
        try await sessionWait { screen.said.count == 2 && !screen.desk.acting }
        #expect(screen.desk.trouble == card && worker.compacts.count == 1)
        screen.desk.act(.compact, on: card)
        try await sessionWait(7) { screen.desk.trouble == nil && !screen.desk.acting }
        #expect(worker.compacts.count == 2 && screen.said.count == 2 && screen.desk.listening == nil)
        #expect(await server.accepted.isEmpty)
    }

    @Test(.timeLimit(.minutes(1)), arguments: ["creator", "rights", "stop", "refused", "later"])
    func aCreatorLoginRetryCannotOutliveItsPermissionOrStartAnotherRetry(change: String) async throws {
        let screen = try await screen([.said("Hello")])
        let scope = OrganizationStores(key: SessionTestServer.owner, generation: UUID(), transport: server,
                                       cache: screen.journal, isPersonal: false, now: Date.init)
        let organization = try await FixtureTransport().identity(for: FixtureTransport.account).organizations[0]
        scope.organization = { organization }
        let model = SessionModel(store: screen.store, scope: scope)
        defer { withExtendedLifetime(model) {} }
        await scope.workspaces.openWorkspace(model.workspace)
        try #require(model.desk.canAct)
        await server.requireCreator()
        try await screen.sender.send("Read the notes", options: SendOptions())
        try await sessionWait { screen.sender.loginWatch != nil }
        let watch = try #require(screen.sender.loginWatch)
        switch change {
        case "later":
            // The second message needs a Stop count that the first one already went without.
            await server.failPromptReads()
            try await screen.sender.send("Afterwards", options: SendOptions())
            await screen.sender.posting?.value
            await watch.value
            #expect(await server.accepted.map(\.said) == ["Read the notes"])
            #expect(screen.sender.queue.entries.map(\.text) == ["Afterwards"])
            return
        case "creator": await server.replaceCreator()
        case "rights": await server.begin([], writes: false)
        case "stop": await screen.sender.stopTurn()
        default: await server.requireCreator()
        }
        await watch.value
        #expect(screen.sender.loginWatch == nil || screen.sender.loginWatch == watch)
        #expect(await server.log.filter { $0.hasPrefix("post ") }.count == (change == "refused" ? 2 : 1))
        #expect(await server.accepted.isEmpty)
    }

    @Test(.timeLimit(.minutes(1)), arguments: [true, false])
    func leavingManyChatsKeepsTheScheduledSendOrLoginWatcher(login: Bool) async throws {
        let screen = try await screen([.said("Hello")])
        let scope = OrganizationStores(key: SessionTestServer.owner, generation: UUID(), transport: server,
                                       cache: screen.journal, isPersonal: false, now: Date.init)
        let organization = try await FixtureTransport().identity(for: FixtureTransport.account).organizations[0]
        scope.organization = { organization }
        let key = SessionTestServer.key
        await scope.workspaces.openWorkspace(key.workspace)
        func leave() async throws -> String {
            let store = try #require(scope.chats.store(for: key))
            await store.sender.load()
            if login {
                let model = SessionModel(store: store, scope: scope)
                try #require(model.desk.canAct)
                await server.disconnectClaude(true)
                try await store.sender.send("Read the notes", options: SendOptions(model: "opus"))
                await store.sender.posting?.value
                #expect(store.sender.queue.head?.reason == CloudSendOutcome.creatorLoginRequired)
                #expect(await server.log.allSatisfy { !$0.hasPrefix("post ") })
                await server.disconnectClaude(false)
            } else {
                try await store.sender.tryAgain(continuing: false, original: "Read the notes", turn: "yours",
                                                options: SendOptions(), at: Date().addingTimeInterval(3600))
                await store.sender.posting?.value
            }
            return try #require(store.sender.queue.head?.id)
        }
        let id = try await leave()
        for index in 0..<15 { _ = scope.chats.store(for: ChatCacheKey(workspace: key.workspace, chatID: "other-\(index)")) }
        let kept = try #require(scope.chats.existing(key))
        #expect(kept.sender.queue.head?.id == id)
        if login {
            await kept.sender.loginWatch?.value
            #expect(await server.accepted.map(\.userMessageId) == [id])
        }
        scope.invalidate()
    }

    @Test func aFullWindowRetiresOnlyThatCycleEvenAfterRelaunch() throws {
        let key = SessionTestServer.key
        let now = Date(timeIntervalSince1970: 100)
        func reading(_ percent: Int, _ cycle: String?) throws -> CloudAgentOptions.Usage {
            let id = cycle.map { "\"\($0)\"" } ?? "null"
            let json = """
            {"provider":"claude","windows":[{"id":"weekly","observedAt":100000,"resetsAt":300000,
            "cycleId":\(id),"usedPercent":\(percent)}]}
            """
            return try JSONDecoder().decode(CloudAgentOptions.Usage.self, from: Data(json.utf8))
        }
        let first = SessionCardHints(key, settings: settings)
        first.update(try reading(94, "future"), now: Date(timeIntervalSince1970: 0))
        #expect(first.warning == nil)
        first.update(try reading(91, "expired"), now: Date(timeIntervalSince1970: 300))
        #expect(first.warning == nil)
        first.update(try reading(89, "first"), now: now)
        #expect(first.warning == nil)
        first.update(try reading(95, nil), now: now)
        #expect(first.warning == nil)
        first.update(try reading(90, "first"), now: now)
        #expect(first.warning?.title == "90% of the weekly limit used")
        first.update(try reading(100, "first"), now: now)
        #expect(first.warning == nil)
        let again = SessionCardHints(key, settings: settings)
        again.update(try reading(97, "first"), now: now)
        #expect(again.warning == nil)
        again.update(try reading(97, "second"), now: now)
        #expect(again.warning?.title == "97% of the weekly limit used")
    }

    @Test func closingAToolHintSurvivesReopeningButNotANewBlockingWait() async throws {
        let first = try await screen([.said("Read the issue"), .signIn("linear")])
        first.desk.close(try trouble(first))
        let again = try await screen([.said("Read the issue"), .signIn("linear")])
        #expect(again.desk.trouble == nil)
        let wait = SessionTestRow.signIn("linear")
        await server.append(SessionTestRow(id: "waiting", kind: wait.kind,
                                          payload: wait.payload.replacingOccurrences(of: "mcp-tool-call", with: "mcp-sign-in-wait")))
        again.sender.live = .working
        await again.store.open()
        #expect(again.desk.trouble?.id == "tool-linear-wait")
        let another = try await screen([.said("Read the issue"), .signIn("another")])
        #expect(another.desk.trouble?.id == "tool-another")
    }

    @Test(.timeLimit(.minutes(1))) func aToolsSignInOpensItsPageOnce() async throws {
        let screen = try await screen([.said("Read the issue"), .signIn("linear")])
        let card = try trouble(screen)
        #expect(card.kind == .toolSignIn(server: "linear", name: "Linear") && screen.desk.canClose(card))
        await server.refuseRequests(CloudRefusal(status: 503, code: "unavailable"))
        screen.desk.act(.signIn(server: "linear"), on: card)
        try await sessionWait { !screen.said.isEmpty }
        #expect(screen.said == ["That didn’t work. Try again"] && screen.opened.isEmpty)
        await server.refuseRequests(nil)
        screen.desk.act(.signIn(server: "linear"), on: card)
        screen.desk.act(.signIn(server: "linear"), on: card)
        try await sessionWait { !screen.opened.isEmpty && !screen.desk.acting }
        #expect(screen.opened.map(\.absoluteString) == ["https://example.com/linear"])
        // A hint while the agent works: it stays until you put it away.
        screen.sender.live = .working
        #expect(screen.desk.trouble == card)
        screen.desk.close(card)
        #expect(screen.desk.trouble == nil && screen.cards.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func lostWorkGoesOnceTheServerKnowsThatYouSawIt() async throws {
        let lost = #","lostWork":{"restored":"backup","stoppedAt":"2026-12-24T10:00:00.000Z"}"#
        let screen = try await screen([.said("Go on")], more: lost)
        let card = try trouble(screen)
        #expect(card.kind == .workLost && !screen.desk.canClose(card))
        await server.refuseRequests(CloudRefusal(status: 503, code: "unavailable"))
        screen.desk.act(.gotIt, on: card)
        try await sessionWait { !screen.said.isEmpty && !screen.desk.acting }
        #expect(screen.desk.trouble == card)
        await server.refuseRequests(nil)
        screen.desk.act(.gotIt, on: card)
        screen.desk.act(.gotIt, on: card)
        try await sessionWait { screen.desk.trouble == nil && !screen.desk.acting }
        #expect(await server.log == ["dismiss", "dismiss"])
    }

    @Test(.timeLimit(.minutes(1))) func aMessageThePhoneCouldNotKeepIsSentAgainOnce() async throws {
        let screen = try await screen()
        var tries = 0
        screen.desk.couldNotSave { tries += 1 }
        let card = try trouble(screen)
        #expect(card.kind == .notSaved && screen.cards == [.error] && !screen.desk.canClose(card))
        screen.desk.act(.tryAgain, on: card)
        screen.desk.act(.tryAgain, on: card)
        #expect(tries == 1 && screen.desk.trouble == nil)
    }

    /// The words are still in the field, and Send there sends them: the card has nothing left to say.
    @Test(.timeLimit(.minutes(1))) func theCardGoesOnceTheFieldsWordsWentAnotherWay() async throws {
        let screen = try await screen()
        var tries = 0
        screen.desk.couldNotSave { tries += 1 }
        #expect(try trouble(screen).kind == .notSaved)
        try await screen.sender.send("Fix the login page", options: SendOptions())
        #expect(screen.desk.trouble == nil && tries == 0)
    }

    /// The first Try again waits for the connection. A second one would run the message twice.
    @Test(.timeLimit(.minutes(1))) func tryAgainWithoutAConnectionIsOneMessage() async throws {
        let screen = try await screen([.failed("Fix the login page")])
        await server.goAway(true)
        let card = try trouble(screen)
        screen.desk.act(.tryAgain, on: card)
        try await sessionWait { !screen.desk.acting && screen.sender.unreachable && screen.sender.queue.entries.count == 1 }
        #expect(screen.desk.trouble == nil && screen.cards == [.queue])
        #expect(screen.desk.messages.map(\.text) == ["Continue"])
        screen.desk.act(.tryAgain, on: card)
        await sessionSettle()
        #expect(screen.sender.queue.entries.count == 1)
        await server.goAway(false)
        await screen.sender.connectivityReturned()
        try await sessionWait { await server.accepted.map(\.said) == ["Fix the login page"] }
    }

    // MARK: Which cards

    @Test(arguments: [false, true]) func stoppingFromHomeLooksPastTheLastFinishedTurn(historyFails: Bool) async throws {
        let done = SessionTestRow.said("First", more: #","turnSummary":{"status":"completed"}"#)
        let screen = try await screen([done])
        screen.store.isVisible = false
        await server.append(.said("Now on the Mac", id: "next"))
        await screen.store.noticed(revision: 2)
        if historyFails { await server.failNextHistory() }
        screen.sender.live = .working
        await screen.sender.stopTurn()
        #expect(await server.stopAttempts == 1)
        #expect(screen.sender.stopNote == nil && screen.sender.isStopping)
        if !historyFails { #expect(screen.sender.queue.stopTarget?.id == "next") }
    }

    @Test func aStopWithoutHistoryOrReceiptsHoldsTheQueueEvenAfterCheck() async throws {
        let screen = try await screen()
        screen.sender.live = .working
        try await screen.sender.send("later", options: SendOptions())
        await screen.sender.posting?.value
        await server.failReads(true)
        await screen.sender.stopTurn()
        #expect(screen.sender.stopNote == .notSent && screen.desk.asksAboutStop)
        #expect(screen.desk.queue?.action == .resume)
        #expect(try await screen.journal.sendQueue(SessionTestServer.key).pausedAfterStop)
        await server.failReads(false)
        screen.desk.checkStop()
        try await sessionWait { !screen.desk.asksAboutStop }
        screen.sender.live = nil
        await screen.sender.drain()
        #expect(await server.stopAttempts == 0)
        #expect(await server.accepted.isEmpty)
        #expect(screen.desk.queue?.action == .resume)
    }

    @Test func stoppingInTheChatUsesTheOpeningAlreadyOnScreen() async throws {
        let done = SessionTestRow.said("First", more: #","turnSummary":{"status":"completed"}"#)
        let screen = try await screen([done])
        let scope = OrganizationStores(key: SessionTestServer.owner, generation: UUID(), transport: server,
                                       cache: screen.journal, isPersonal: false, now: Date.init)
        await scope.workspaces.openWorkspace(SessionTestServer.key.workspace)
        let model = SessionModel(store: screen.store, scope: scope)
        let rows = [done, .said("Already on screen", id: "next")].map { row in
            CloudJSONValue.object(["msgId": .string(row.id), "kind": .string(row.kind), "createdAt": 1,
                                   "payload": .string(row.payload)])
        }
        let feed: CloudJSONValue = ["epoch": "run", "sequence": 1]
        model.chat.newest = SessionNewestRows(window: try #require(TranscriptLiveWindow(
            .object(["messages": .array(rows), "messageFeed": feed]))), isHeard: true)
        screen.store.isVisible = true
        screen.sender.live = .working
        let showing = Task { await model.chat.follow(model) }
        defer { showing.cancel() }
        try await sessionWait { model.chat.page?.items.contains { $0.id == "next" } == true }
        await screen.sender.stopTurn()
        #expect(await server.stopAttempts == 1)
        #expect(screen.sender.queue.stopTarget?.id == "next")
        #expect(screen.sender.stopNote == nil && screen.sender.isStopping)
    }

    @Test func aCompletedOpeningBeatsTheWorkingIndicatorAtTheTap() async throws {
        let done = SessionTestRow.said("Read the issue", more: #","turnSummary":{"status":"completed"}"#)
        let screen = try await screen([done])
        screen.sender.live = .working
        await screen.sender.stopTurn()
        #expect(await server.stopAttempts == 0)
        #expect(screen.said == ["Already finished"])
        #expect(!screen.sender.isStopping && screen.sender.queue.stops == nil)
    }

    @Test func aLaterSummarySettlesTheStopOnce() async throws {
        let steer = SessionTestRow.said("Also run tests", id: "more", more: #","steeredTurnId":"yours""#)
        let screen = try await screen([.said("Read the issue"), steer])
        screen.sender.live = .working
        await screen.sender.stopTurn()
        let done = SessionTestRow.said("Read the issue", more: #","turnSummary":{"status":"completed"}"#)
        let snapshot = try SessionTestRow.snapshot([done, steer])
        screen.store.transcript.retain(TranscriptPage(read: ChatCacheRead(key: screen.store.key, generation: UUID(), snapshot: snapshot)))
        await screen.sender.chatRead()
        await screen.sender.chatRead()
        #expect(screen.said == ["Already finished"])
        #expect(screen.sender.queue.stops?.isEmpty != false)
    }

    @Test(.timeLimit(.minutes(1))) func anUnconfirmedStopGuardsTheQueueUntilChecked() async throws {
        let screen = try await screen([.said("Read the issue"), .signIn("linear")])
        screen.sender.live = .working
        try await screen.listen()
        try await screen.sender.send("later", options: SendOptions())
        #expect(screen.cards == [.error] && screen.desk.queue != nil)
        await server.loseNextStop()
        await screen.sender.stopTurn()
        #expect(screen.sender.stop == .unconfirmed(throughEpoch: "0") && screen.cards == [.error] && screen.desk.queue != nil)
        #expect(screen.desk.waitingBehindError == nil)
        worker.ask(.approval("a"))
        try await sessionWait { screen.desk.front != nil }
        #expect(screen.cards == [.ask] && screen.desk.asksAboutStop)
        worker.settle("a", nil)
        try await sessionWait { screen.desk.front == nil }
        screen.desk.checkStop()
        try await sessionWait { screen.sender.stop == .idle && !screen.sender.checkingStop }
        #expect(screen.cards == [.queue] && screen.desk.queue?.action == .resume)
        screen.desk.close(try trouble(screen))
        #expect(screen.cards == [.queue])
    }

    @Test(.timeLimit(.minutes(1))) func whoMayOnlyReadSeesNoAskNoTroubleAndNoStop() async throws {
        let screen = try await screen([.failed("Fix the login page")], writes: false)
        #expect(!screen.desk.canAct && screen.desk.trouble == nil && screen.cards.isEmpty)
        screen.sender.live = .waiting
        #expect(!screen.desk.showsStop && screen.desk.listening == nil)
        try await screen.listen()
        worker.ask(.question("q", .item("route")))
        try await sessionWait { !screen.asks.asks.isEmpty }
        #expect(screen.desk.front == nil && !screen.desk.takesWords && !screen.desk.take("the coast") && screen.cards.isEmpty)
        #expect(try await codex(writes: false).desk.front == nil)
    }

    @Test(.timeLimit(.minutes(1))) func thePhoneListensWhileSomethingCanBeAsked() async throws {
        let screen = try await screen([.said("Go")])
        #expect(screen.desk.listening == nil && !screen.desk.showsStop)
        screen.sender.live = .working
        #expect(screen.desk.listening == "claude" && screen.desk.showsStop)
        screen.sender.live = .waiting
        #expect(screen.desk.listening == "claude")
        // The stream is away: the agent it last knew at work may still ask.
        screen.sender.lastLive = .working
        screen.sender.live = nil
        #expect(screen.desk.listening == "claude")
        screen.sender.lastLive = nil
        #expect(screen.desk.listening == nil)
        await server.append(SessionTestRow(id: "asked", kind: "question", payload: #"{"kind":"question","questions":[{"prompt":"Which?"}]}"#))
        await screen.store.open()
        #expect(screen.desk.listening == "claude")
    }

    // MARK: Messages that wait

    /// A message that the server took and whose workspace didn't start.
    private func notStarted(state: String = "stopped") async throws -> SessionTestScreen {
        let screen = try await screen(state: state)
        try await screen.sender.send("one", options: SendOptions())
        try await sessionWait { screen.sender.queue.delivered != nil }
        await server.end(try #require(screen.sender.queue.delivered?.id), "cancelled", ["startFailed": true])
        await screen.sender.refreshDelivered()
        #expect(screen.desk.queue?.wait == .refused(ChatSendQueue.startFailed) && screen.desk.why == "The workspace didn’t start")
        return screen
    }

    @Test(.timeLimit(.minutes(1)), arguments: [("stopped", "start"), ("failed", "recover")])
    func aRetryStartsTheWorkspaceFirstAndThenSendsOnce(state: String, request: String) async throws {
        let screen = try await notStarted(state: state)
        let retry = try #require(screen.desk.queue?.action)
        screen.desk.act(retry)
        screen.desk.act(retry)
        #expect(screen.desk.queueBusy)
        try await sessionWait { await server.accepted.count == 2 && !screen.desk.queueBusy }
        await sessionSettle()
        #expect(await server.log == ["post one", request, "post one"])
        #expect(screen.said.isEmpty && screen.sender.queue.entries.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func aWorkspaceThatCanNotBeRecoveredLeavesTheMessageAndSaysSo() async throws {
        let screen = try await notStarted(state: "failed")
        await server.refuseRequests(CloudRefusal(status: 409, code: "workspace_not_recoverable"))
        screen.desk.act(try #require(screen.desk.queue?.action))
        try await sessionWait { !screen.said.isEmpty && !screen.desk.queueBusy }
        #expect(screen.said == ["This workspace can’t be started again"])
        #expect(await server.accepted.count == 1)
        #expect(screen.sender.queue.entries.map(\.text) == ["one"] && screen.desk.queue?.wait == .refused(ChatSendQueue.startFailed))
    }

    @Test(.timeLimit(.minutes(1))) func aStartThatFailsOtherwiseLetsTheMessageTryForItself() async throws {
        let screen = try await notStarted()
        await server.refuseRequests(CloudRefusal(status: 409, code: "workspace_already_running"))
        screen.desk.act(try #require(screen.desk.queue?.action))
        try await sessionWait { await server.accepted.count == 2 }
        #expect(screen.said.isEmpty)
    }

    @Test(.timeLimit(.minutes(1))) func aRetryForAnotherReasonStartsNothing() async throws {
        let screen = try await screen()
        await server.refuseNext(429, "rate_limited")
        try await screen.sender.send("one", options: SendOptions())
        try await sessionWait { screen.desk.queue?.wait == .refused("rate_limited") }
        screen.desk.act(try #require(screen.desk.queue?.action))
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.log == ["post one", "post one"])
    }

    @Test func aRetiredModelCardCanOutliveItsAgent() async throws {
        let screen = try await screen([.failed("Fix login"), .notice("model-unavailable")])
        let onlyCodex = try JSONDecoder().decode(CloudAgentOptions.self, from: Data(#"""
        {"workspaceId":"\#(screen.desk.key.workspaceID)","agents":[
         {"id":"codex","name":"Codex","available":true,"defaultModel":"gpt","models":[{"id":"gpt","label":"GPT","effortLevels":[]}]}],
         "permissionModes":[{"id":"plan","label":"Plan"}],"defaultPermissionMode":"plan"}
        """#.utf8))
        let list = try #require(screen.workspaces.agentOptions(screen.desk.key))
        list.retain(.options(onlyCodex))
        #expect(screen.desk.offers.agents.map(\.id) == ["codex"])
        let failed = screen.desk.models(for: try trouble(screen))
        #expect(failed.startsChat && failed.offers.agents.map(\.id) == ["codex"])
        var retries = 0
        screen.desk.hooks.retryInNewChat = { content, options in
            #expect(content.bubble?.retryText == "Fix login" && options.agent == .codex)
            retries += 1
            return true
        }
        failed.choose("gpt", "codex")
        failed.choose("gpt", "codex")
        try await sessionWait { !screen.desk.acting }
        #expect(retries == 1)
        try await screen.sender.send("Keep this", options: SendOptions(model: "retired"))
        await screen.sender.posting?.value
        let entry = try #require(screen.sender.queue.entries.first)
        screen.sender.choices = nil
        let menu = try #require(screen.desk.replacement(for: entry.id))
        #expect(menu.startsChat && menu.offers.agents.map(\.id) == ["codex"])
        var moves = 0
        screen.desk.hooks.moveToNewChat = { id, content, options in
            #expect(id == entry.id && content.text == "Keep this" && options.agent == .codex)
            moves += 1
        }
        menu.choose("gpt", "codex")
        menu.choose("gpt", "codex")
        await sessionSettle()
        #expect(moves == 1)
    }

    @Test func aSecondMessageDoesNotTakeAModelFromASummaryWithoutAnAgent() async throws {
        // The summary names Opus but no agent. Our first post pins Codex before the summary catches up.
        let screen = try await screen(agent: "")
        try await screen.sender.send("one", options: SendOptions(agent: .codex, model: "gpt"))
        await screen.sender.posting?.value
        let read = screen.workspaces.agentOptions(screen.store.key.workspace)?.value
        let next = try #require(screen.store.sendOptions(read))
        #expect(next.agent == .codex && next.model == "gpt")
        #expect(screen.store.sendOptions(nil) == SendOptions(agent: .codex))

        let id = try await screen.sender.send(SendContent(text: "two"), options: next)
        await screen.sender.posting?.value
        await screen.sender.sendNow(id)
        #expect(await server.accepted.map(\.said) == ["one", "two"])
        #expect(screen.desk.queue == nil)
    }

    @Test func anUnreadListPostsTheManualChoiceOnce() async throws {
        let screen = try await screen()
        screen.store.picked = AgentChoice(agent: "claude", model: "retired", permissionMode: "plan")
        await server.failReads(true)
        let options = try #require(screen.store.sendOptions(nil))
        try await screen.sender.send("Keep this choice", options: options)
        await screen.sender.posting?.value
        #expect(await server.log == ["post Keep this choice"])
        let sent = try #require(await server.accepted.first)
        #expect(sent.model == "retired" && sent.permissionMode == .plan)
    }

    @Test(.timeLimit(.minutes(1))) func aMissingModelWaitsForOneChoiceBeforeTheFirstPost() async throws {
        let screen = try await screen()
        let file = PromptAttachment(id: UUID().uuidString.lowercased(), name: "rows.txt", content: .text("Keep me"))
        screen.sender.live = .working
        let content = SendContent(text: "Check these", attachments: [file])
        let id = try await screen.sender.send(content, options: SendOptions(agent: .claude, model: "retired", permissionMode: .plan))
        await screen.sender.posting?.value
        screen.sender.live = nil
        await screen.sender.drain()
        try await sessionWait { screen.desk.queue?.action != nil || screen.sender.queue.delivered != nil }
        #expect(await server.log.isEmpty)
        let menu = try #require(screen.desk.replacement(for: id))
        #expect(menu.offers.agents.map(\.id) == ["claude"])
        #expect(screen.desk.messages.first?.attachments == ["rows.txt"])
        for _ in 0..<2 { menu.choose("sonnet", "claude") }
        try await sessionWait { screen.sender.queue.delivered != nil }
        await screen.sender.drain()
        #expect(await server.log.count == 1)
        let sent = try #require(await server.accepted.first)
        #expect(sent.userMessageId == id)
        #expect(sent.agentId == .claude && sent.model == "sonnet" && sent.permissionMode == .plan)
        let recovered = PromptAttachment.recover(sent)
        #expect(recovered.text == content.text)
        #expect(recovered.attachments.map(\.name) == [file.name])
        #expect(recovered.attachments.map(\.content) == [file.content])
    }

    @Test(.timeLimit(.minutes(1))) func anotherAgentTakesTheMessageOnceYouChoseIt() async throws {
        let screen = try await screen(agent: "")
        await server.failReads(true)
        await server.refuseNext(503, "agent_credentials_unavailable")
        try await screen.sender.send("one", options: SendOptions(agent: .cursor))
        try await sessionWait { screen.desk.queue?.wait == .refused("agent_credentials_unavailable") }
        await server.failReads(false)
        #expect(screen.desk.why == "Cursor isn’t set up")
        guard case .chooseAgent? = screen.desk.queue?.action else { Issue.record("No choice of agent"); return }
        let action = try #require(screen.desk.queue?.action)
        #expect(screen.desk.offers.agents.map(\.id) == ["claude", "codex"])
        for _ in 0..<2 {
            screen.desk.pick("gpt", of: "codex")
            screen.desk.act(action)
        }
        try await sessionWait { await server.accepted.count == 1 }
        await sessionSettle()
        #expect(await server.accepted.map(\.agentId) == [.codex])
    }

    @Test func aRefusedFirstMessageCanChangeAgentsAfterReopening() async throws {
        let screen = try await screen(agent: "")
        await server.refuseNext(503, "agent_credentials_unavailable")
        let id = try await screen.sender.send(SendContent(text: "Keep me"), options: SendOptions(agent: .claude))
        await screen.sender.posting?.value

        let chat = ChatStore(key: screen.store.key, cache: screen.journal, transport: server, metadata: { _ in nil })
        await chat.sender.load()
        let desk = SessionDesk(store: chat, workspaces: screen.workspaces, requests: server)
        let action = try #require(desk.queue?.action)
        try #require(action == .chooseAgent(id))
        desk.pick("gpt", of: "codex")
        desk.act(action)
        try await sessionWait { chat.sender.newest == id }
        #expect(await server.accepted.map(\.agentId) == [.codex])
        #expect(chat.savedAgent == "codex")
        #expect(desk.offers.agents.map(\.id) == ["codex"])
    }

    @Test(.timeLimit(.minutes(1))) func theRowsOfTheQueueDoWhatTheySay() async throws {
        let screen = try await screen()
        screen.sender.live = .working
        for text in ["one", "two", "three"] { try await screen.sender.send(text, options: SendOptions()) }
        func id(_ text: String) throws -> String { try #require(screen.sender.queue.entries.first { $0.text == text }?.id) }
        func texts() -> [String] { screen.desk.messages.map(\.text) }
        #expect(texts() == ["one", "two", "three"] && screen.desk.queue?.count == 3)
        screen.desk.act(.top(try id("three")))
        try await sessionWait { texts() == ["three", "one", "two"] }
        screen.desk.act(.move(try id("three"), to: 1))
        try await sessionWait { texts() == ["one", "three", "two"] }
        screen.desk.act(.delete(try id("one")))
        try await sessionWait { texts() == ["three", "two"] }
        screen.desk.act(.edit(try id("two")))
        let two = try id("two")
        #expect(screen.edited.map(\.said) == ["two"] && screen.sender.editing == two)
        await screen.sender.stopEditing()
        screen.desk.act(.sendNow(try id("two")))
        try await sessionWait { await server.accepted.count == 1 }
        #expect(await server.accepted.map(\.said) == ["two"])
        #expect(texts() == ["three"])
    }

    @Test(.timeLimit(.minutes(1))) func resumeAndCheckAreTheCardsButtons() async throws {
        let screen = try await screen()
        screen.sender.live = .working
        try await screen.sender.send("one", options: SendOptions())
        screen.desk.stop()
        try await sessionWait { screen.desk.queue?.action == .resume }
        screen.sender.live = nil
        await sessionSettle()
        #expect(await server.accepted.isEmpty)
        // Resume reads the Stop count before posting. The connection drops after the server saves the message.
        await server.disconnectAfterNextPost()
        screen.desk.act(.resume)
        // The phone looks for it by itself first, a few seconds later.
        try await sessionWait(6) { screen.desk.queue?.action == .check }
        await server.failReads(false)
        screen.desk.act(.check)
        try await sessionWait { screen.sender.queue.delivered != nil }
        #expect(await server.accepted.count == 1 && screen.desk.queue == nil)
    }
}

private extension CloudPromptRequest {
    /// The words the agent reads.
    var said: String {
        for part in prompt { if case .text(let text, _) = part { return text } }
        return ""
    }
}

private extension SendContent {
    static var picture: SendContent {
        SendContent(text: "", attachments: [PromptAttachment(id: "a", name: "a.md", content: .text("hello"))])
    }
}

private extension SessionTestItem {
    /// The question's one choice opens this page.
    func opening(_ page: String) -> Self {
        let choice = #""options":[{"id":"go","label":"Open","externalAction":{"kind":"open-url","url":"\#(page)"}}]"#
        return Self(json: json.replacingOccurrences(of: #""options":[]"#, with: choice))
    }
}

// MARK: - The screen, the server and the phone's own store

/// One chat's stores with a desk over them, and what the desk asked of the screen.
@MainActor final class SessionTestScreen {
    let store: ChatStore
    let workspaces: WorkspaceStore
    let journal = SessionTestJournal()
    private(set) var said: [String] = []
    private(set) var restored: [String] = []
    private(set) var opened: [URL] = []
    private(set) var edited: [CloudPromptRequest] = []
    private var shown: SessionDesk?
    private var run: Task<Void, Never>?

    init(_ server: SessionTestServer, settings: UserDefaults, agent: String, mode: String, messages: Int) throws {
        let summary = try JSONDecoder().decode(CloudChatSummary.self, from: Data(#"""
        {"id":"chat","agentId":"\#(agent)","model":"\#(agent == "codex" ? "gpt" : "opus")","permissionMode":"\#(mode)",
         "historyCache":{"revision":1,"messageCount":\#(messages)}}
        """#.utf8))
        let key = SessionTestServer.key
        store = ChatStore(key: key, cache: journal, transport: server, metadata: { _ in summary })
        workspaces = WorkspaceStore(owner: SessionTestServer.owner, transport: server, now: Date.init)
        openDesk(server, settings)
    }

    func openDesk(_ server: SessionTestServer, _ settings: UserDefaults) {
        let desk = SessionDesk(store: store, workspaces: workspaces, requests: server, settings: settings)
        shown = desk
        desk.hooks.say = { [weak self] in self?.said.append($0) }
        desk.hooks.restore = { [weak self] words, _ in self?.restored.append(words) }
        desk.hooks.open = { [weak self] in self?.opened.append($0) }
        desk.hooks.edit = { [weak self] in self?.edited.append($0) }
    }

    deinit { run?.cancel() }

    var desk: SessionDesk { shown! }
    /// The desk's cards from the top down, as the dock puts them.
    var cards: [SessionDockPlan.Slot] { SessionDockPlan(shown: desk.shown, writing: false, desk: desk).items.map(\.slot) }
    var sender: ChatSender { store.sender }
    var asks: LiveAskConnection { store.asks }

    func listen() async throws {
        run = Task { [asks] in await asks.run(SessionTestServer.key, agentId: "claude") }
        try await sessionWait { asks.session?.executionId != nil }
    }

    func stopListening() async {
        run?.cancel()
        await run?.value
    }

    /// The chat is left: nothing holds its desk any more.
    func closeDesk() { shown = nil }
}

nonisolated struct SessionTestRow: Sendable {
    let id: String
    let kind: String
    let payload: String

    static func said(_ text: String, id: String = "yours", more: String = "") -> Self {
        Self(id: id, kind: "text", payload: #"{"kind":"text","role":"user","text":"\#(text)"\#(more)}"#)
    }

    static func agent(_ text: String) -> Self {
        Self(id: "words", kind: "text", payload: #"{"kind":"text","role":"agent","text":"\#(text)"}"#)
    }

    static func codexPlan(_ id: String, _ text: String, more: String = "") -> Self {
        let words = text.replacingOccurrences(of: "\n", with: "\\n")
        return Self(id: id, kind: "text", payload: #"{"kind":"text","role":"agent","text":"\#(words)","codexPlanReady":true\#(more)}"#)
    }

    static func tool(_ id: String, _ fields: String) -> Self { Self(id: id, kind: "tool", payload: #"{"kind":"tool",\#(fields)}"#) }

    /// Your message, whose turn failed.
    static func failed(_ text: String, reason: String = "error") -> Self {
        said(text, more: #","turnSummary":{"agentId":"claude","status":"failed","stopReason":"\#(reason)","run":{"model":"opus"}}"#)
    }

    /// The error a turn ended with. `failure`: the worker's own word for why.
    static func notice(_ failure: String) -> Self {
        Self(id: "error", kind: "error_notice", payload: #"""
        {"kind":"error_notice","severity":"error","message":"The agent could not complete this request.","failureKind":"\#(failure)"}
        """#)
    }

    /// The agent's note that a connected tool needs you to sign in.
    static func signIn(_ tool: String) -> Self {
        Self(id: "note", kind: "error_notice", payload: #"""
        {"kind":"error_notice","severity":"warning","code":"mcp-tool-call","message":"Linear needs sign-in. Connect the server to continue.",
         "recoverable":true,"cloud":{"source":"mcp","reason":"sign-in-required","serverId":"\#(tool)"}}
        """#)
    }

    static func message(_ row: Self, at index: Int) throws -> CloudIndexedMessage {
        try JSONDecoder().decode(CloudIndexedMessage.self, from: JSONSerialization.data(withJSONObject: [
            "index": index, "msgId": row.id, "kind": row.kind, "payload": row.payload, "createdAt": 1_798_120_800_000 + index * 1000,
        ] as [String: Any]))
    }

    static func snapshot(_ rows: [Self]) throws -> TranscriptSnapshot {
        let stored = try rows.enumerated().map { try message($0.element, at: $0.offset) }
        return TranscriptSnapshot(revision: 1, messageCount: rows.count, rows: Dictionary(uniqueKeysWithValues: stored.map { ($0.index, $0) }),
                                  historyState: nil)
    }
}

extension SessionTestServer: ShellTransport {}

/// The control plane's part: the workspace, its chat's history, and receipts by id for the messages it saves.
actor SessionTestServer {
    static let owner = OrganizationKey(account: .init(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111"),
                                       organizationID: "22222222-2222-4222-8222-222222222222")
    static let key = ChatCacheKey(workspace: owner.workspace("44444444-4444-4444-8444-444444444444"), chatID: "chat")

    private struct Turn { let request: CloudPromptRequest, receipt: [String: String]; var state = "queued", extra: [String: Bool] = [:] }

    nonisolated let worker = SessionTestWorker()
    private var rows: [SessionTestRow] = []
    private var first = 0
    private var document = "{}"
    private var turns: [Turn] = []
    private var refusals: [CloudSendOutcome] = []
    private var disconnected = false
    func disconnectClaude(_ value: Bool) { disconnected = value }
    private var duplicate: String?
    func alreadySent(_ id: String) { duplicate = id }
    private var gone = false
    private var refusal: CloudRefusal?
    private var losesAnswer = false, losesStop = false, readsFail = false
    /// What was asked for, in order.
    private(set) var log: [String] = []
    /// Every message the server saved, in order.
    var accepted: [CloudPromptRequest] { turns.map(\.request) }

    func begin(_ rows: [SessionTestRow], writes: Bool = true, state: String = "running", more: String = "") {
        self.rows = rows
        first = rows.count
        document = #"""
        {"id":"\#(Self.key.workspace.workspaceID)","organizationId":"\#(Self.owner.organizationID)","creatorUserId":"someone",
         "canExecute":\#(writes),"name":"Project","repository":"example/project","branch":"b","baseBranch":"main","state":"\#(state)",
         "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","placement":"cloud","version":2,
         "capabilities":{"design":false,"browser":false,"simulators":false,"terminal":true,"files":true,"git":true,
         "agents":["codex","claude"]}\#(more)}
        """#
    }

    func append(_ row: SessionTestRow) { rows.append(row) }
    func requireCreator() { refusals.append(CloudSendOutcome(status: 409, code: "agent_login_required", waitsForCreator: true)) }
    func replaceCreator() { document = document.replacingOccurrences(of: "someone", with: "another") }
    func refuseNext(_ status: Int, _ code: String) { refusals.append(CloudSendOutcome(status: status, code: code)) }
    func refuseRequests(_ with: CloudRefusal?) { refusal = with }
    /// Nothing reaches the server.
    func goAway(_ on: Bool) { gone = on }
    /// The server saves the message, and its answer doesn't arrive.
    func disconnectAfterNextPost() { losesAnswer = true }
    /// The Stop doesn't reach the server.
    func loseNextStop() { losesStop = true }
    func failReads(_ on: Bool) { readsFail = on }
    private var promptReadsFail = false
    func failPromptReads() { promptReadsFail = true }
    func end(_ id: String, _ state: String, _ extra: [String: Bool] = [:]) {
        guard let index = turns.firstIndex(where: { $0.request.userMessageId == id }) else { return }
        (turns[index].state, turns[index].extra) = (state, extra)
    }

    private func decode<T: Decodable>(_ object: [String: Any]) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    private func messages(_ bounds: Range<Int>) throws -> [Any] {
        try bounds.map { try JSONSerialization.jsonObject(with: JSONEncoder().encode(SessionTestRow.message(rows[$0], at: $0))) }
    }

    // MARK: Messages

    func send(_ key: ChatCacheKey, body: Data) -> CloudSendOutcome {
        if gone { return .neverLeft }
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: body) else { return .refused("invalid_request") }
        log.append("post " + (request.prompt.lazy.compactMap { if case .text(let text, _) = $0 { text } else { nil } }.first ?? ""))
        if !refusals.isEmpty { return refusals.removeFirst() }
        if request.userMessageId == duplicate { return .refused("prompt_conflict") }
        let known = turns.first { $0.request.userMessageId == request.userMessageId }
        let receipt = known?.receipt ?? [
            "workspaceId": key.workspace.workspaceID, "chatId": key.chatID, "userMessageId": request.userMessageId,
            "sequence": String(turns.count + 1), "epoch": "0", "acceptedAt": "2026-01-01T00:00:00.000Z", "workspaceState": "running",
        ]
        if known == nil { turns.append(Turn(request: request, receipt: receipt)) }
        if losesAnswer {
            losesAnswer = false
            readsFail = true
            return .lost
        }
        return (try? .accepted(decode(receipt))) ?? .refused("invalid_receipt")
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse {
        if readsFail || promptReadsFail { throw URLError(.notConnectedToInternet) }
        let items = try turns.dropFirst(Int(query.after) ?? 0).prefix(query.limit).map { turn -> [String: Any] in
            var item: [String: Any] = ["receipt": turn.receipt, "state": turn.state, "payload": NSNull(), "cancelRequested": false]
            if query.includePayload == .included {
                item["payload"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(turn.request))
            }
            return item.merging(turn.extra) { $1 }
        }
        return try decode(["epoch": "0", "items": Array(items), "nextAfter": NSNull(), "queueRevision": 1])
    }

    private(set) var stopAttempts = 0
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) throws -> CloudPromptStopOutcome {
        stopAttempts += 1
        if losesStop { losesStop = false; throw URLError(.timedOut) }
        return .epochAdvanced
    }

    // MARK: The workspace and its chat

    func detail(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse {
        try JSONDecoder().decode(CloudWorkspaceResponse.self, from: Data(#"{"workspace":\#(document)}"#.utf8))
    }

    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        guard workspace == Self.key.workspace else { throw ShellError.mismatchedOwner }
        return try decode(["result": ["chats": [["id": Self.key.chatID]], "chatDeletions": []]])
    }

    private var offered: CloudAgentOptions?
    func offer(_ options: CloudAgentOptions) { offered = options }

    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? {
        if readsFail { throw URLError(.notConnectedToInternet) }
        if disconnected {
            return try decode(["workspaceId": key.workspaceID, "agents": [
                ["id": "claude", "name": "Claude", "available": false, "defaultModel": NSNull(), "models": []] as [String: Any]
            ], "permissionModes": [], "defaultPermissionMode": "bypass"] as [String: Any])
        }
        if let offered { return offered }
        return try JSONDecoder().decode(CloudAgentOptions.self, from: Data(#"""
        {"workspaceId":"\#(key.workspaceID)","agents":[
          {"id":"claude","name":"Claude","available":true,"defaultModel":"opus","models":[
            {"id":"opus","label":"Claude Opus 5.5","effortLevels":[]},{"id":"sonnet","label":"Claude Sonnet 5.5","effortLevels":[]}]},
          {"id":"codex","name":"Codex","available":true,"defaultModel":"gpt","models":[{"id":"gpt","label":"GPT","effortLevels":[]}]}],
         "permissionModes":[{"id":"bypass","label":"Full access"},{"id":"plan","label":"Plan"}],"defaultPermissionMode":"bypass"}
        """#.utf8))
    }

    /// The chat has one revision more with every row since the screen was opened.
    private var revision: Int { 1 + rows.count - first }

    private var losesOpening = false
    func loseNextOpening() { losesOpening = true }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) throws -> CloudHistoryReply<TranscriptRange> {
        guard case let .range(_, from, to) = request else { throw ShellError.missingFixture }
        if from == 0, losesOpening {
            losesOpening = false
            throw URLError(.networkConnectionLost)
        }
        let bounds = min(from, rows.count)..<min(to, rows.count)
        return try decode(["result": ["revision": revision, "messageCount": rows.count, "fromIndex": bounds.lowerBound,
                                      "toIndex": bounds.upperBound, "rows": try messages(bounds)] as [String: Any]])
    }

    private var historyFails = false
    func failNextHistory() { historyFails = true }
    private(set) var historyHold: AsyncStream<Void>?
    func holdNextHistory(until signal: AsyncStream<Void>) { historyHold = signal }

    func since(_ key: ChatCacheKey, revision from: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        if historyFails { historyFails = false; throw URLError(.timedOut) }
        let answer: CloudHistoryReply<CloudMessageDeltaResult> = try decode(["result": [
            "resync": false, "fromRevision": from, "revision": revision, "messageCount": rows.count,
            "rows": try messages((first + from - 1)..<rows.count),
        ] as [String: Any]])
        if let hold = historyHold {
            historyHold = nil
            for await _ in hold { break }
        }
        return answer
    }

    func openBridge(_ key: ChatCacheKey.Workspace) -> any BridgeSocket { worker.connect() }

    // MARK: What a card's button asks for

    private func ask(_ request: String) throws {
        log.append(request)
        if let refusal { throw refusal }
    }

    func startWorkspace(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { try ask("start"); return try detail(key) }
    func recoverWorkspace(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { try ask("recover"); return try detail(key) }
    func dismissLostWork(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { try ask("dismiss"); return try detail(key) }
    func toolSignIn(_ owner: OrganizationKey, server: String, repositories: [String]) throws -> URL {
        try ask("sign in")
        return URL(string: "https://example.com/" + server)!
    }

    // MARK: Not needed here

    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing { throw ShellError.missingFixture }
    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse { throw ShellError.missingFixture }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse {
        throw ShellError.missingFixture
    }
}

/// The phone's own store, whose saves of the queue can be held back or fail as on a full iPhone.
actor SessionTestJournal: AppCache {
    private let base = GRDBChatCache.inMemory()
    nonisolated var attachments: AttachmentFiles { base.attachments }
    private var full = false, holding = false
    private var held: [CheckedContinuation<Void, Never>] = []

    func fill(_ on: Bool) { full = on }
    func hold(_ on: Bool) {
        holding = on
        guard !on else { return }
        for one in held { one.resume() }
        held = []
    }

    func save(_ queue: ChatSendQueue, for chat: ChatCacheKey) async throws {
        if holding { await withCheckedContinuation { held.append($0) } }
        if full { throw CocoaError(.fileWriteOutOfSpace) }
        try await base.save(queue, for: chat)
    }

    func sendQueue(_ chat: ChatCacheKey) async throws -> ChatSendQueue { try await base.sendQueue(chat) }
    func chatsWithSends(_ account: ChatCacheKey.Account) async throws -> [ChatCacheKey] { try await base.chatsWithSends(account) }
    func read(_ key: ChatCacheKey) async throws -> ChatCacheRead { try await base.read(key) }
    func commit(_ next: TranscriptSnapshot, replacing base: ChatCacheRead) async throws -> ChatCacheCommit {
        try await self.base.commit(next, replacing: base)
    }
    func eraseTranscripts(_ ids: Set<String>, in workspace: ChatCacheKey.Workspace) async throws {
        try await base.eraseTranscripts(ids, in: workspace)
    }
    func purge(_ scope: ChatCacheKey.Workspace) async throws { try await base.purge(scope) }
    func activate(_ scope: ChatCacheKey.Workspace) async throws { try await base.activate(scope) }
    func purge(_ scope: ChatCacheKey.Account) async throws { try await base.purge(scope) }
    func activate(_ account: ChatCacheKey.Account) async throws { try await base.activate(account) }
    func purgeOrganizations(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) async throws {
        try await base.purgeOrganizations(of: account, keeping: organizationIDs)
    }
    func createIntent(_ account: ChatCacheKey.Account, organizationID: String) async throws -> CloudCreateIntent {
        try await base.createIntent(account, organizationID: organizationID)
    }
    func save(_ intent: CloudCreateIntent, account: ChatCacheKey.Account, organizationID: String) async throws {
        try await base.save(intent, account: account, organizationID: organizationID)
    }
    func preference(_ name: String, account: ChatCacheKey.Account) async throws -> Data? { try await base.preference(name, account: account) }
    func save(preference value: Data?, named name: String, account: ChatCacheKey.Account) async throws {
        try await base.save(preference: value, named: name, account: account)
    }
    func savedRead(_ name: String, in scope: SavedReadScope, of account: ChatCacheKey.Account) async throws -> SavedRead? {
        try await base.savedRead(name, in: scope, of: account)
    }
    func savedReads(_ name: String, inWorkspacesOf organizationID: String,
                    of account: ChatCacheKey.Account) async throws -> [String: SavedRead] {
        try await base.savedReads(name, inWorkspacesOf: organizationID, of: account)
    }
    func save(_ changes: [SavedReadChange], of account: ChatCacheKey.Account, at date: Date) async throws {
        try await base.save(changes, of: account, at: date)
    }
}
