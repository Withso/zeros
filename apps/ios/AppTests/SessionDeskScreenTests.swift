import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The cards of the real screen: each sample that the UI tests open brings its card, and what a card asks of the screen
/// goes through the session's model.
@MainActor struct SessionDeskScreenTests {
    @Test(.timeLimit(.minutes(1)), arguments: [
        "45", "46", "48", "49", "50", "51", "52", "53", "54", "55", "56", "57", "58", "62", "66", "composer-83", "composer-84",
    ])
    func anAskStandsThere(_ name: String) async throws {
        let screen = try await SessionTestPhone(name)
        try await sessionWait { screen.cards == [.ask] }
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1)), arguments: ["116", "117", "119", "120", "121", "122", "126", "128"])
    func whatWentWrongStandsThere(_ name: String) async throws {
        let screen = try await SessionTestPhone(name)
        try await sessionWait { screen.cards == [.error] }
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1)), arguments: ["87", "89", "90", "91", "96", "97", "98", "99", "125", "148", "composer-82"])
    func whatWaitsStandsThere(_ name: String) async throws {
        let screen = try await SessionTestPhone(name)
        try await sessionWait { screen.cards == [.queue] }
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1))) func aQuestionHidesButKeepsTheQueue() async throws {
        let screen = try await SessionTestPhone("composer-86")
        try await sessionWait { screen.cards == [.ask] && screen.model.desk.queue != nil }
        #expect(screen.plan.items.map(\.form) == [.full])
        await screen.close()
    }

    // MARK: Words that answer

    @Test(.timeLimit(.minutes(1))) func sendAnswersTheQuestionAndFilesFollowIt() async throws {
        let screen = try await SessionTestPhone("composer-83"), model = screen.model
        try await sessionWait { screen.cards == [.ask] }
        #expect(SessionAnswering.placeholder(model) == "Your answer")
        #expect(SessionAnswering.take(model.store.draft, files: SendContent(text: "", attachments: [SessionAsksRoom.picture]), in: model))
        #expect(SessionAnswering.placeholder(model) == nil, "The empty field doesn't ask again while the answer is on its way")
        try await sessionWait { screen.cards.contains(.ask) == false && !model.desk.outgoing.isEmpty }
        #expect(model.desk.outgoing.count == 1)
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1))) func aQuestionThatIsGoneNeverGetsAnOrdinaryMessage() async throws {
        let screen = try await SessionTestPhone("composer-83"), model = screen.model
        try await sessionWait { model.desk.answering != nil }
        var picture = ComposerItem(id: "one", kind: .photo, name: "one.png", detail: "1 KB", mimeType: "image/png", size: 4,
                                   file: "one", state: .uploading(sent: 2))
        model.composer.show(ComposerText("my answer"), [picture])
        model.send()
        try #require(model.composer.isLeaving)
        await screen.close()
        try #require(model.desk.answering == nil)
        picture.state = .uploaded(path: "a/one.png", absolutePath: "/w/a/one.png")
        model.composer.place(picture)
        try await sessionWait { !model.composer.isLeaving }
        #expect(model.composer.text.copied == "my answer" && model.composer.items.count == 1)
        #expect(model.desk.outgoing.isEmpty)
    }

    /// A message that waits for its picture answers nothing that the agent asked after you sent it.
    @Test(.timeLimit(.minutes(1))) func aLaterQuestionTakesNoMessageThatWaitedForItsPicture() async throws {
        let screen = try await SessionTestPhone("composer-83"), model = screen.model
        var picture = ComposerItem(id: "one", kind: .photo, name: "one.png", detail: "1 KB", mimeType: "image/png", size: 4,
                                   file: "one", state: .uploading(sent: 2))
        model.composer.show(ComposerText("this one too"), [picture])
        try #require(model.desk.answering == nil, "It asks later")
        model.send()
        #expect(model.composer.isLeaving)
        try await sessionWait { model.desk.answering != nil }
        picture.state = .uploaded(path: "a/one.png", absolutePath: "/w/a/one.png")
        model.composer.place(picture)
        try await sessionWait { !model.composer.isLeaving }
        #expect(model.composer.isEmpty && model.desk.answering != nil && model.desk.state == nil, "The question still waits")
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1))) func anApprovalTakesNoWords() async throws {
        let screen = try await SessionTestPhone("composer-84"), model = screen.model
        try await sessionWait { screen.cards == [.ask] }
        #expect(!SessionAnswering.take(model.store.draft, in: model))
        #expect(SessionAnswering.placeholder(model) == nil)
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1))) func theEmptyFieldSaysWhatAPlanTakes() async throws {
        let screen = try await SessionTestPhone("58"), model = screen.model
        try await sessionWait { screen.cards == [.ask] }
        #expect(SessionAnswering.placeholder(model) == "Say what to change")
        #expect(!SessionStopButton.isShown(model), "A plan that waits is ended by its answer")
        await screen.close()
    }

    // MARK: Small and whole

    /// Composer 84: "Answer" brings the whole card, and your words stay in the field until you write on.
    @Test(.timeLimit(.minutes(1))) func aSmallCardComesWholeAndKeepsYourWords() async throws {
        let screen = try await SessionTestPhone("composer-84"), model = screen.model
        try await sessionWait { screen.cards == [.ask] }
        #expect(screen.plan.items.map(\.form) == [.small])
        model.desk.hooks.fold()
        #expect(screen.plan.items.map(\.form) == [.full] && model.store.draft == "and tell me what changed")
        model.fieldFocused = true
        #expect(screen.plan.items.map(\.form) == [.small])
        model.fieldFocused = false
        #expect(screen.plan.items.map(\.form) == [.small])
        await screen.close()
    }

    // MARK: Changing a message that waits

    @Test(.timeLimit(.minutes(1))) func aMessageIsChangedInTheFieldAndWhatStoodThereComesBack() async throws {
        let screen = try await SessionTestPhone("91"), model = screen.model
        try await sessionWait { model.desk.messages.count == 3 }
        await model.composer.load()
        model.composer.text = ComposerText("half a thought")
        model.composer.restore("", [SessionAsksRoom.picture])
        try await sessionWait { model.composer.items.count == 1 }
        let picture = model.composer.items.map(\.id)
        let second = model.desk.messages[1].id
        model.desk.act(.edit(second))
        #expect(model.editing?.message == .queued(id: second) && model.fieldFocused)
        #expect(screen.cards.isEmpty, "Only the field shows the message you change")
        try await sessionWait { model.composer.text.copied == "then open a pull request" }
        #expect(model.composer.items.isEmpty)

        // The screen is made again while you change it, as when you go back and come again.
        #expect(SessionModel(store: model.store, scope: model.scope).editing?.message == .queued(id: second))

        await model.desk.sender.stopEditing()
        model.endEditing()
        #expect(screen.cards == [.queue])
        #expect(model.editing == nil && model.composer.text.copied == "half a thought")
        #expect(model.composer.items.map(\.id) == picture)
        await screen.close()
    }

    /// Session 98: twenty wait, so no other goes until there is room. A change to one of them still does.
    @Test(.timeLimit(.minutes(1))) func aFullQueueTakesNoOtherMessage() async throws {
        let screen = try await SessionTestPhone("98"), model = screen.model
        try await sessionWait { model.desk.messages.count == ChatSendQueue.limit }
        await model.composer.load()
        model.composer.text = ComposerText("one more")
        #expect(model.composer.canSend && !model.canSendMessage)
        model.desk.act(.edit(model.desk.messages[1].id))
        try await sessionWait { model.canSendMessage }
        await model.desk.sender.stopEditing()
        model.endEditing()
        try await sessionWait { model.composer.text == ComposerText("one more") }
        #expect(!model.canSendMessage)
        model.desk.act(.delete(model.desk.messages[1].id))
        try await sessionWait { model.canSendMessage }
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1))) func sendingClosesThePhotosAndTakesTheUndoAway() async throws {
        let screen = try await SessionTestPhone("91"), model = screen.model
        try await sessionWait { model.desk.messages.count == 3 }
        await model.composer.load()
        model.composer.text = ComposerText("and this")
        model.field.showsPhotos = true
        model.say(SessionNotice(id: "removed-picture", words: "Removed"))
        model.send()
        #expect(!model.field.showsPhotos && model.said == nil)
        try await sessionWait { model.desk.messages.count == 4 }
        await screen.close()
    }

    @Test func aFieldAsHighAsTheChatStaysBetweenTheTitleAndTheKeyboard() {
        let field = SessionField()
        for (bottom, safeBottom) in [(CGFloat(840), CGFloat(34)), (538, 336)] {
            field.room = .init(top: 116, bottom: bottom, safeBottom: safeBottom)
            #expect(field.room.top + SessionField.edge + field.tall + field.gap(safeBottom) == bottom)
        }
    }

    /// Without a height for its first moment it had the whole chat at once, and its words came back from below.
    @Test func aFieldGrowsFromTheHeightItHas() {
        let field = SessionField()
        field.room = .init(top: 116, bottom: 538, safeBottom: 336)
        field.small = 240
        #expect(field.height(grown: 0) == nil)
        field.isFull = true
        #expect([0, 1, 1.1].map { field.height(grown: $0) } == [240, field.tall, field.tall])
        field.isFull = false
        #expect([1, 0, -0.1].map { field.height(grown: $0) } == [field.tall, nil, nil])
    }

    // MARK: What the buttons do

    @Test(.timeLimit(.minutes(1))) func aPlanGoesToANewChatAndTheScreenFollows() async throws {
        let screen = try await SessionTestPhone("58"), model = screen.model
        try await sessionWait { screen.cards == [.ask] }
        guard case .plan(let plan) = model.desk.front else { Issue.record("No plan"); return }
        let start = try #require(model.desk.newChat)
        guard case .live = plan.source else { Issue.record("Expected a live approval"); return }
        #expect(screen.opened.isEmpty)
        start(plan)
        try await sessionWait { screen.opened.count == 1 }
        let next = try #require(screen.opened.first.flatMap { model.scope.chats.store(for: $0) })
        #expect(next.key != model.key && !next.sender.queue.isEmpty)
        let transfer = try #require(await NewChatPlan.read(next.key, cache: model.scope.cache))
        #expect(transfer.sourceChatID == model.key.chatID && transfer.markdown == plan.plan.markdown)
        await next.sender.posting?.value
        #expect(next.sender.queue.delivered?.id == transfer.id)
        #expect(screen.opened == [next.key])
        // Only a written plan is marked handed off. A live approval still needs an answer.
        #expect(transfer.planID == nil)
        #expect(model.desk.front == .plan(plan))
        #expect(screen.cards == [.ask], "The plan still waits here")
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1))) func anotherModelIsPickedOnTheCard() async throws {
        let screen = try await SessionTestPhone("120"), model = screen.model
        try await sessionWait { screen.cards == [.error] }
        #expect(model.desk.offers.agents.map(\.id) == ["claude"], "A chat keeps its agent")
        #expect(model.desk.offers.agents.first?.models.map(\.name) == ["Opus 5.5", "Sonnet 5.5"])
        let trouble = try #require(model.desk.trouble)
        SessionModelChoice(model.desk) { model.desk.act(.chooseModel, on: trouble) }.choose("claude-sonnet-5-5", "claude")
        #expect(model.store.picked?.model == "claude-sonnet-5-5")
        try await sessionWait { screen.cards.contains(.error) == false }
        await screen.close()
    }

    @Test(.timeLimit(.minutes(1))) func anotherAgentTakesAMessageThatWasRefused() async throws {
        let screen = try await SessionTestPhone("97"), model = screen.model
        try await sessionWait { screen.cards == [.queue] }
        #expect(model.desk.offers.agents.map(\.id) == ["claude", "codex"])
        guard case .chooseAgent? = model.desk.queue?.action, let action = model.desk.queue?.action else {
            Issue.record("No choice of an agent")
            return
        }
        SessionModelChoice(model.desk) { model.desk.act(action) }.choose("gpt-5.5", "codex")
        try await sessionWait { screen.cards.isEmpty && !model.desk.outgoing.isEmpty }
        await screen.close()
    }

    /// "Compact and go on" needs the open session, though no turn runs.
    @Test(.timeLimit(.minutes(1))) func aChatThatIsTooLongListens() async throws {
        let long = try await SessionTestPhone("121"), other = try await SessionTestPhone("116")
        try await sessionWait { long.cards == [.error] && other.cards == [.error] }
        #expect(long.model.listensTo == "claude" && other.model.listensTo == nil)
        await long.close()
        await other.close()
    }

    @Test(.timeLimit(.minutes(1))) func lostWorkIsPutAway() async throws {
        let screen = try await SessionTestPhone("128"), model = screen.model
        try await sessionWait { screen.cards == [.error] }
        let trouble = try #require(model.desk.trouble)
        model.desk.act(.gotIt, on: trouble)
        try await sessionWait { screen.cards.isEmpty }
        await screen.close()
    }
}

/// The phone with a sample's chat open, as the shell and the screen open it.
@MainActor private final class SessionTestPhone {
    let model: SessionModel
    private(set) var opened: [ChatCacheKey] = []
    private var listening: Task<Void, Never>?

    init(_ name: String) async throws {
        let sample = try #require(SessionSample.asks("asks-" + name))
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let scope = OrganizationStores(key: owner, generation: UUID(),
                                       transport: SessionSampleTransport(sample, base: FixtureTransport()),
                                       cache: GRDBChatCache.inMemory(), isPersonal: false, now: Date.init)
        let organization = try await FixtureTransport().identity(for: owner.account).organizations[0]
        scope.organization = { organization }
        let workspace = owner.workspace(SessionSampleTransport.workspaceID)
        let chat = ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)
        await scope.workspaces.openWorkspace(workspace)
        scope.apply(.live([workspace.workspaceID: [chat.chatID: sample.live]]), visibleChat: nil)
        let store = try #require(scope.chats.store(for: chat))
        store.composer.adopt(sample.draft)
        var select: (ChatCacheKey) -> Void = { _ in }
        model = SessionModel(store: store, scope: scope, select: { select($0) })
        select = { [weak self] in self?.opened.append($0) }
        await store.shown()
        await store.open()
        await scope.workspaces.loadAgentOptions(workspace)
        await store.sender.load()
        for text in sample.queued {
            try await store.sender.send(text, options: SendOptions(continuing: scope.workspaces.session(chat)))
        }
        if !sample.online { scope.chats.connectivity(online: false) }
        listening = Task { [model] in
            if let agent = model.listensTo { await store.asks.run(store.key, agentId: agent) }
        }
    }

    func close() async {
        model.store.isVisible = false
        listening?.cancel()
        await listening?.value
    }

    /// What the dock shows, with the cards of this part only.
    var plan: SessionDockPlan {
        var shown: Set<SessionDockPlan.Slot> = []
        if SessionAskCards.isShown(model) { shown.insert(.ask) }
        if SessionErrorCard.isShown(model) { shown.insert(.error) }
        if SessionQueueCard.isShown(model) { shown.insert(.queue) }
        return SessionDockPlan(shown: shown, writing: model.isWriting, desk: model.desk)
    }

    var cards: [SessionDockPlan.Slot] { plan.items.map(\.slot) }
}
