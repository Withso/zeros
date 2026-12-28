import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What the queue card of the Session screen asks of the sender, on a server that keeps messages as the real one does: a
/// repeat of an id answers with the first receipt, other bytes under it are a conflict, and a message counts as run once.
/// Whatever goes wrong, each message you sent runs at most once and is never gone.
@MainActor struct SendRulesTests {
    private static let key = ChatCacheKey(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111",
                                          organizationID: "22222222-2222-4222-8222-222222222222",
                                          workspaceID: "44444444-4444-4444-8444-444444444444", chatID: "chat")
    private let journal = GRDBChatCache.inMemory()
    private let server: PromptServer
    private let clock = Clock()

    init() { server = PromptServer() }

    private func sender(_ journal: (any SendJournal)? = nil, retryDelay: Duration = .milliseconds(5)) -> ChatSender {
        let sender = ChatSender(key: Self.key, transport: server, journal: journal ?? self.journal, now: { [clock] in clock.now },
                                uuid: UUID.init, settleDelay: .zero, retryDelay: retryDelay)
        sender.pausesAfterError = true
        return sender
    }

    /// A sender with these messages waiting behind another turn.
    private func waiting(_ texts: String..., journal: (any SendJournal)? = nil) async throws -> ChatSender {
        let sender = sender(journal)
        await sender.load()
        sender.live = .working
        for text in texts { try await sender.send(text, options: SendOptions(model: "m")) }
        await sender.drain()
        return sender
    }

    private func id(_ sender: ChatSender, _ text: String) throws -> String {
        try #require(sender.queue.entries.first { $0.text == text }?.id)
    }

    /// Leave just a few bytes spare in the encoded first request. A heading in the oldest message is still its text.
    private func fullSideChat() throws -> SessionSideChat {
        func side(_ extra: Int) throws -> SessionSideChat {
            var items: [SessionItem] = (0..<7).map { i in
                let name = i == 0 ? "oldest\n\n## Assistant\n\nstill oldest" : "part \(i)"
                return .message(SessionMessage(id: "q\(i)", text: name + String(repeating: "x", count: 18_000),
                                               attachments: [], sentAt: nil, canEdit: true))
            }
            items.append(.words(SessionWords(id: "a", text: "Done" + String(repeating: "z", count: extra),
                                             blocks: [], turn: nil, isAnswer: true, isWriting: false)))
            return try #require(SessionSideChat(SessionPage(items: items, startsHere: true), title: "Chat", from: "a"))
        }
        // The quote is already capped at 600 characters, so each extra byte goes into prompt and retryText.
        let first = SendContent(text: "go").continued(try side(600).prefix, shown: "go")
        let request = CloudPromptRequest(chatId: Self.key.chatID, userMessageId: UUID().uuidString, agentId: .claude,
                                         prompt: first.prompt, startedAt: 1000, bubble: first.bubble)
        let room = PromptAttachment.maxRequestBytes - (try CloudPendingSend(request)).body.count
        return try side(600 + room / 2 - 5)
    }

    @Test func retryBeforeWorkKeepsTheSideChatForALaterContinuation() async throws {
        let sender = sender()
        sender.preamble = .sideChat(try fullSideChat())
        try await sender.send("go", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        let first = try #require(sender.queue.delivered)
        try #require(first.sideChatBreaks != nil)
        await server.end(first.id, "failed", ["begun": true])
        await sender.refreshDelivered()
        try await sender.tryAgain(continuing: false, original: nil, options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        let retry = try #require(sender.queue.delivered)
        #expect(retry.text == "Continue" && retry.sideChatBreaks == first.sideChatBreaks)
        let posts = await server.accepted
        #expect(posts.count == 2 && posts.first?.words == posts.last?.words)
    }

    @Test(arguments: [false, true])
    func aSideChatMakesRoomForAnEditOrContinue(continuing: Bool) async throws {
        let first = sender()
        first.live = .working
        first.preamble = .sideChat(try fullSideChat())
        try await first.send("go", options: SendOptions())
        let entry = try #require(first.queue.entries.first)
        try #require(entry.body.count > PromptAttachment.maxRequestBytes - 30)

        let next = sender()
        next.live = .working
        await next.load()
        let edit = "go" + String(repeating: "界", count: 100)
        if continuing {
            next.live = nil
            try await waitUntil { next.queue.delivered != nil }
            await server.end(entry.id, "cancelled", ["cancelCause": "idle_stop"])
            await next.refreshDelivered()
            #expect(next.queue.lastEnd?.body == entry.body)
            try await next.tryAgain(continuing: true, original: nil, options: SendOptions())
            try await waitUntil { await server.accepted.count == 2 }
            #expect(await server.posts.first == entry.body)
        } else {
            _ = try #require(next.edit(entry.id))
            try await next.change(entry.id, to: SendContent(text: edit))
            next.live = nil
            try await waitUntil { await server.accepted.count == 1 }
        }
        let sent = try #require(await server.accepted.last)
        #expect(sent.words.hasPrefix(continuing ? ChatSender.continuation + SessionSideChat.opening : SessionSideChat.opening))
        #expect(!sent.words.contains("oldest") && sent.words.contains("part 1") && sent.words.contains("part 6"))
        #expect(sent.words.hasSuffix(continuing ? "go" : edit))
        #expect(sent.bubble?.displayText == (continuing ? "Continue" : edit))
        #expect(sent.bubble?.retryText == sent.words)
    }

    @Test func theFieldLetsTheActualSideChatRequestDecideWhatFits() async throws {
        let store = ChatStore(key: Self.key, cache: journal, transport: server, metadata: { _ in nil })
        let composer = store.composer
        await composer.load()
        store.sender.live = .working
        store.sender.preamble = .sideChat(try fullSideChat())
        func send(_ count: Int) async throws {
            composer.text = ComposerText(String(repeating: "文", count: count))
            composer.send { content in _ = try await store.sender.send(content, options: SendOptions()) }
            try await waitUntil { !composer.isLeaving }
        }
        try await send(90_000)
        #expect(composer.note == .words("This message is too long to send.") && !composer.isEmpty)
        try await send(84_000)
        #expect(composer.note == nil && composer.isEmpty)
        let entry = try #require(store.sender.queue.entries.first)
        let sent = try JSONDecoder().decode(CloudPromptRequest.self, from: entry.body)
        var expected = String(repeating: "文", count: 84_000)
        #expect(sent.words == expected)

        // There is no history left to trim. Each edit must still reach the actual request check.
        for letter in ["a", "b"] {
            let queued = try #require(store.sender.edit(entry.id))
            await composer.beginEditing(queued)
            expected += letter
            composer.text = ComposerText(composer.text.sent + letter)
            composer.send { content in
                try await store.sender.change(entry.id, to: content)
                composer.endEditing()
            }
            try await waitUntil { !composer.isLeaving }
            try #require(composer.note == nil && !composer.isChanging)
            let changed = try #require(store.sender.queue.entries.first)
            #expect(changed.body.count == entry.body.count + expected.utf8.count - sent.words.utf8.count)
        }
        store.sender.live = nil
        try await waitUntil { await server.accepted.count == 1 }
        let posted = try #require(await server.accepted.first)
        #expect(posted.userMessageId == entry.id && posted.words == expected)
    }

    /// Lets every queued message run, one turn after the other.
    private func runAll(_ sender: ChatSender) async throws {
        for _ in 0..<40 {
            sender.live = nil
            await sender.drain()
            for taken in sender.queue.unsettled { await server.end(taken.id, "completed") }
            await sender.refreshDelivered()
            if sender.queue.isEmpty { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        Issue.record("The queue never got empty: \(sender.queue.entries.map { ($0.text, $0.state, $0.reason ?? "") })")
    }

    private func speedChoice(_ fast: Bool) throws -> SendOptions {
        let options = try FixtureTransport.fieldOptions(Self.key.workspace.workspaceID, scenario: "fast")
        let agent = AgentChoice(agent: "claude", model: "claude-opus-5-5", permissionMode: "bypass")
        let menu = try #require(ComposerAgentMenu(options, wanted: agent, savedAgent: "claude"))
        return try #require(SendOptions(menu.pick(.fast(fast))))
    }

    private func speed(_ body: Data) throws -> String? {
        let fields = try JSONSerialization.jsonObject(with: body) as? [String: Any]
        return fields?["speed"] as? String
    }

    @Test func resumeKeepsTheSpeedOfEachWaitingMessage() async throws {
        let phone = sender()
        await phone.load()
        phone.live = .working
        try await phone.send("one", options: speedChoice(true))
        try await phone.send("two", options: speedChoice(false))
        await phone.drain()
        #expect(try phone.queue.entries.map { try speed($0.plainBody) } == ["fast", "off"])
        phone.inChat = { [server] in server.chat.shows($0) }
        phone.live = nil
        try await waitUntil { phone.queue.delivered?.text == "one" }
        await phone.stopTurn()
        await phone.resume()
        try await runAll(phone)
        let posts = await server.posts
        #expect(try posts.map(speed) == ["fast", "fast", "off"])
    }

    @Test func aFailedTurnRetriesAtTheSpeedChosenForIt() async throws {
        let phone = sender()
        try await phone.send("first", options: speedChoice(true))
        try await waitUntil { phone.queue.delivered != nil }
        await server.end(try #require(phone.queue.delivered?.id), "failed", ["begun": true])
        await phone.refreshDelivered()
        try await phone.tryAgain(continuing: false, original: nil, options: speedChoice(false))
        try await waitUntil { await server.accepted.count == 2 }
        let posts = await server.posts
        #expect(try posts.map(speed) == ["fast", "fast"])
    }

    @Test func anotherModelDoesNotChangeTheSpeedOfARetry() async throws {
        let phone = sender()
        try await phone.send("first", options: speedChoice(false))
        try await waitUntil { phone.queue.delivered != nil }
        await server.end(try #require(phone.queue.delivered?.id), "failed", ["begun": true])
        await phone.refreshDelivered()
        try await phone.tryAgain(continuing: false, original: nil, options: SendOptions(model: "other", speed: .fast))
        try await waitUntil { await server.accepted.count == 2 }
        let posts = await server.posts
        #expect(try posts.map(speed) == ["off", "off"])
    }

    @Test func anUnavailableSpeedNeedsAnExplicitRetry() async throws {
        let phone = sender()
        await server.refuseNext(503, "prompt_speed_unavailable")
        try await phone.send("first", options: speedChoice(true))
        await phone.posting?.value
        let entry = try #require(phone.queue.entries.first)
        #expect(entry.state == .notSent && entry.reason == "prompt_speed_unavailable")
        #expect(await server.posts.count == 1)
        await phone.retry(entry.id)
        try await waitUntil { await server.accepted.count == 1 }
        let posts = await server.posts
        #expect(try posts.map(speed) == ["fast", "fast"])
    }

    // MARK: Changing a waiting message

    @Test func aChangedMessageKeepsItsPlaceAndGoesOnceWithTheNewWords() async throws {
        let sender = try await waiting("one", "two", "three")
        let two = try id(sender, "two")
        let held = try #require(sender.edit(two))
        #expect(held.words == "two" && held.model == "m")
        #expect(sender.editing == two)
        // The chat is free, and still nothing goes while you write: not even the message before it.
        sender.live = nil
        await sender.drain()
        #expect(await server.posts.isEmpty)
        try await sender.change(two, to: SendContent(text: "two, better"))
        #expect(sender.editing == nil && sender.queue.entries.map(\.text) == ["one", "two, better", "three"]
            || sender.queue.delivered?.text == "one")
        try await runAll(sender)
        #expect(await server.ran == ["one", "two, better", "three"])
    }

    @Test func leavingAChangeSendsTheMessageAsItWas() async throws {
        let sender = try await waiting("one")
        let before = sender.queue.entries
        _ = sender.edit(try id(sender, "one"))
        sender.live = nil
        await sender.drain()
        #expect(sender.queue.entries == before)
        await sender.stopEditing()
        try await runAll(sender)
        #expect(await server.ran == ["one"])
    }

    @Test func aMessageThatLeftCanNotBeChangedAnyMore() async throws {
        let sender = try await waiting("one")
        let one = try id(sender, "one")
        await server.hold()
        sender.live = nil
        try await waitUntil { await server.posts.count == 1 }
        #expect(sender.edit(one) == nil)
        await #expect(throws: SendError.gone) { try await sender.change(one, to: SendContent(text: "other")) }
        await server.release()
        try await runAll(sender)
        #expect(await server.ran == ["one"])
    }

    /// You tap Edit in the moment the message is saved as leaving: it stays with you, and goes only with the new words.
    @Test func editingInTheMomentItIsSavedAsLeavingHoldsIt() async throws {
        let gate = Gate(journal)
        let sender = try await waiting("one", journal: gate)
        await gate.hold { $0.entries.contains { $0.state == .sending } }
        sender.live = nil
        try await waitUntil { await gate.held == 1 }
        // On its way to the disk as leaving: it can't be opened now, so the tap does nothing and the message goes once.
        #expect(sender.edit(try id(sender, "one")) == nil)
        await gate.release()
        try await runAll(sender)
        #expect(await server.ran == ["one"])
    }

    /// The first message is on its way when you begin to change the second: the first still settles, the second waits.
    @Test func aMessageOnItsWaySettlesWhileYouChangeAnother() async throws {
        let sender = try await waiting("one", "two")
        await server.hold()
        sender.live = nil
        try await waitUntil { await server.posts.count == 1 }
        #expect(sender.edit(try id(sender, "two")) != nil)
        await server.release()
        try await waitUntil { sender.queue.delivered?.text == "one" }
        let running = try #require(sender.queue.delivered?.id)
        await server.end(running, "completed")
        await sender.refreshDelivered()
        await sender.drain()
        #expect(await server.posts.count == 1)
        try await sender.change(try id(sender, "two"), to: SendContent(text: "second"))
        try await runAll(sender)
        #expect(await server.ran == ["one", "second"])
    }

    @Test func aChangeThatCanNotBeSavedKeepsTheOldWordsHereAndOnDisk() async throws {
        let gate = Gate(journal)
        let sender = try await waiting("one", journal: gate)
        let one = try id(sender, "one"), before = sender.queue.entries
        await gate.failNext()
        await #expect(throws: SendError.notSaved) { try await sender.change(one, to: SendContent(text: "other")) }
        #expect(sender.queue.entries == before)
        #expect(try await journal.sendQueue(Self.key).entries == before)
    }

    /// Words the server may have under an id never go out a second time with other words under the same id.
    @Test func aLostMessageCanNotBeChangedBeforeItIsKnownWhatBecameOfIt() async throws {
        let sender = try await waiting("one")
        await server.loseNextAnswer(saved: true)
        await server.failReads(true)
        sender.live = nil
        try await waitUntil { sender.queue.entries.first?.state == .unconfirmed && !sender.confirming }
        let one = try id(sender, "one")
        #expect(sender.edit(one) == nil)
        await #expect(throws: SendError.gone) { try await sender.change(one, to: SendContent(text: "other")) }
        #expect(await sender.remove(one) == nil)
        await server.failReads(false)
        await sender.check()
        try await runAll(sender)
        #expect(await server.ran == ["one"])
    }

    /// The check said it never arrived, you change it, and it had arrived after all: the server has one message, not two.
    @Test func aChangedMessageThatHadArrivedAfterAllRunsOnce() async throws {
        let sender = try await waiting("one")
        await server.loseNextAnswer(saved: true)
        await server.hideReceipts(true)
        sender.live = nil
        try await waitUntil { sender.queue.entries.first?.reason == "not_received" }
        await server.hideReceipts(false)
        try await sender.change(try id(sender, "one"), to: SendContent(text: "one, other words"))
        try await waitUntil { sender.queue.delivered != nil }
        // The turn that runs is the one with the earlier words. Yours wait here, for you to say whether they still go.
        #expect(sender.queue.delivered?.text == "one")
        #expect(await server.accepted.count == 1)
        #expect(sender.queue.entries.map(\.text) == ["one, other words"])
        #expect(sender.queue.entries.first?.reason == ChatSendQueue.changedTooLate)
        let again = self.sender()
        await again.load()
        #expect(again.queue.entries.map(\.text) == ["one, other words"] && again.queue.delivered?.text == "one")
        await again.retry(try id(again, "one, other words"))
        try await runAll(again)
        #expect(await server.ran == ["one", "one, other words"])
        #expect(Set(await server.accepted.map(\.userMessageId)).count == 2)
    }

    /// The changed message arrives, and only the answer is lost: the read finds the new words, so nothing is left over.
    @Test func aChangedMessageWhoseAnswerWasLostIsNotTakenForTheEarlierOne() async throws {
        let sender = try await waiting("one")
        await server.loseNextAnswer(saved: false)
        sender.live = nil
        try await waitUntil { sender.queue.entries.first?.reason == "not_received" }
        await server.loseNextAnswer(saved: true)
        try await sender.change(try id(sender, "one"), to: SendContent(text: "one, other words"))
        try await waitUntil { sender.queue.delivered != nil }
        #expect(sender.queue.delivered?.text == "one, other words" && sender.queue.entries.isEmpty)
        try await runAll(sender)
        #expect(await server.ran == ["one, other words"])
    }

    // MARK: Send now into a turn that never began

    /// The workspace starts while two messages are on the server, the second by Send now. It fails: neither ran, and both are
    /// back in their order, also after a relaunch.
    @Test(arguments: [false, true]) func aSendNowComesBackWithTheMessageItJoined(relaunch: Bool) async throws {
        var sender = try await waiting("one", "two", "three")
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        await sender.sendNow(try id(sender, "two"))
        try await waitUntil { await server.accepted.count == 2 }
        #expect(sender.queue.joined?.map(\.text) == ["two"] && sender.queue.entries.map(\.text) == ["three"])
        if relaunch {
            sender.invalidate()
            sender = self.sender()
            await sender.load()
        }
        for taken in sender.queue.unsettled { await server.end(taken.id, "cancelled", ["startFailed": true]) }
        await sender.refreshDelivered()
        #expect(sender.queue.entries.map(\.text) == ["one", "two", "three"])
        #expect(sender.queue.entries.map(\.reason) == [ChatSendQueue.startFailed, ChatSendQueue.startFailed, nil])
        #expect(sender.queue.unsettled.isEmpty)
        await sender.retry(try id(sender, "one"))
        await sender.retry(try id(sender, "two"))
        try await runAll(sender)
        #expect(await server.ran == ["one", "two", "three"])
    }

    @Test func aSendNowThatTheAgentTookIsForgotten() async throws {
        let sender = try await waiting("one", "two")
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        await sender.sendNow(try id(sender, "two"))
        try await waitUntil { sender.queue.joined != nil }
        await server.end(try #require(sender.queue.joined?.first?.id), "completed")
        await sender.refreshDelivered()
        // The turn goes on; only it still decides when the queue does.
        #expect(sender.queue.joined == nil && sender.queue.delivered?.text == "one")
        try await runAll(sender)
        #expect(await server.ran == ["one", "two"])
    }

    /// While the workspace starts both stand in the card, which counts them.
    @Test func bothWaitForTheWorkspaceInTheCard() async throws {
        await server.starts(true)
        let sender = try await waiting("one", "two")
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        await sender.sendNow(try id(sender, "two"))
        try await waitUntil { sender.queue.joined != nil }
        let now = sender.surroundings(inChat: false, running: false), face = try #require(SendQueueFace(sender.queue, now))
        #expect(face.wait == .workspace && face.count == 2)
        #expect(SessionQueuedMessage.waiting(in: sender.queue, now).map(\.text) == ["one", "two"])
        #expect(SendQueueFace.outgoing(sender.queue, now).isEmpty)
        // Once it runs, both stand in the chat until it has them.
        let running = sender.surroundings(inChat: true)
        #expect(SendQueueFace(sender.queue, running) == nil)
        #expect(SendQueueFace.outgoing(sender.queue, running).map(\.text) == ["one", "two"])
    }

    // MARK: Stopped before the agent had it

    @Test func aMessageStoppedBeforeItBeganComesBackAndGoesWithResume() async throws {
        let sender = try await waiting("one", "two")
        sender.inChat = { [server] in server.chat.shows($0) }
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        await sender.stopTurn()
        #expect(sender.queue.entries.map(\.text) == ["one", "two"] && sender.queue.pause == .stop && sender.queue.stopping == nil)
        #expect(SendQueueFace(sender.queue, sender.surroundings(inChat: false))?.wait == .pausedByStop)
        #expect(sender.card(inChat: false) == .pausedAfterStop(count: 2))
        await sender.drain()
        #expect(await server.accepted.count == 1)
        await sender.resume()
        try await runAll(sender)
        #expect(await server.ran == ["one", "two"])
        #expect(Set(await server.accepted.map(\.userMessageId)).count == 3)
    }

    /// You stop it to write something else instead: only that goes. The first stays in the card until you decide.
    @Test func whatYouWriteAfterTheStopDoesNotSendTheStoppedMessage() async throws {
        let sender = try await waiting("one")
        sender.inChat = { [server] in server.chat.shows($0) }
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        await sender.stopTurn()
        #expect(sender.queue.entries.map(\.text) == ["one"] && sender.queue.pause == .stop)
        try await sender.send("other", options: SendOptions())
        try await waitUntil { sender.queue.delivered?.text == "other" }
        #expect(sender.queue.entries.map(\.wasStopped) == [true])
        let face = try #require(SendQueueFace(sender.queue, sender.surroundings(inChat: true)))
        #expect(face.wait == .refused(ChatSendQueue.stoppedEarly) && face.action == .retry(sender.queue.entries[0].id))
        await server.end(try #require(sender.queue.delivered?.id), "completed")
        await sender.refreshDelivered()
        #expect(await server.accepted.map(\.words) == ["one", "other"])
        #expect(await sender.remove(try id(sender, "one"))?.text == "one")
        #expect(sender.queue.isEmpty)
    }

    /// The turn is over before the phone has read the chat again: the message stays in sight until it has.
    @Test func aMessageStaysUntilTheChatIsReadAgain() async throws {
        let sender = try await waiting("one")
        sender.inChat = { [server] in server.chat.shows($0) }
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        let one = try #require(sender.queue.delivered?.id)
        await server.end(one, "completed")
        await sender.refreshDelivered()
        #expect(sender.queue.isEmpty && sender.unread.map(\.id) == [one])
        await sender.chatRead(toItsEnd: false)
        #expect(sender.unread.count == 1)
        await sender.chatRead()
        #expect(sender.unread.isEmpty)
    }

    /// The chat is read later than the Stop is answered. It shows the message, so the agent had it: nothing is left over.
    @Test(arguments: [true, false]) func theChatSaysWhetherTheAgentHadIt(known: Bool) async throws {
        let sender = try await waiting("one")
        var read = known
        sender.inChat = { [server] in read ? server.chat.shows($0) : nil }
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        let one = try #require(sender.queue.delivered?.id)
        await sender.stopTurn()
        if known { #expect(sender.queue.entries.count == 1) } else { #expect(sender.queue.entries.isEmpty && sender.queue.stopping?.count == 1) }
        #expect(try await journal.chatsWithSends(Self.key.workspace.account).count == 1)
        read = true
        server.chat.add(one)
        await sender.chatRead()
        #expect(sender.queue.isEmpty && sender.queue.pause == nil)
        #expect(try await journal.chatsWithSends(Self.key.workspace.account).isEmpty)
    }

    @Test func aMessageTheAgentWorkedOnStaysStopped() async throws {
        let sender = try await waiting("one")
        // Its row isn't read yet, and still the account stream showed the agent at work on it.
        sender.inChat = { _ in false }
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        sender.live = .working
        await sender.stopTurn()
        #expect(sender.queue.entries.isEmpty && sender.queue.unsettled.isEmpty && sender.queue.stops?.count == 1)
    }

    @Test func aMessageStoppedOnAnotherDeviceBeforeItBeganComesBackToo() async throws {
        let sender = try await waiting("one")
        sender.inChat = { [server] in server.chat.shows($0) }
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        let one = try #require(sender.queue.delivered?.id)
        await server.stopElsewhere()
        await sender.refreshDelivered()
        #expect(sender.queue.stopsElsewhere == [one] && sender.queue.entries.map(\.wasStopped) == [true])
        #expect(sender.queue.pause == .stop)
        await sender.resume()
        try await runAll(sender)
        #expect(await server.ran == ["one"])
    }

    // MARK: The order

    @Test func messagesGoInTheOrderYouPutThem() async throws {
        let sender = try await waiting("one", "two", "three")
        await sender.move(try id(sender, "three"), to: 0)
        await sender.move(try id(sender, "one"), to: 2)
        #expect(sender.queue.entries.map(\.text) == ["three", "two", "one"])
        #expect(try await journal.sendQueue(Self.key).entries.map(\.text) == ["three", "two", "one"])
        try await runAll(sender)
        #expect(await server.ran == ["three", "two", "one"])
    }

    @Test func nothingIsMovedAheadOfAMessageOnItsWay() async throws {
        let sender = try await waiting("one", "two", "three")
        await server.hold()
        sender.live = nil
        try await waitUntil { await server.posts.count == 1 }
        await sender.move(try id(sender, "three"), to: 0)
        await sender.move(try id(sender, "one"), to: 2)
        #expect(sender.queue.entries.map(\.text) == ["one", "three", "two"])
        await server.release()
        try await runAll(sender)
        #expect(await server.ran == ["one", "three", "two"])
    }

    // MARK: Refused

    @Test func anotherAgentTakesARefusedMessageOnceInItsPlace() async throws {
        let sender = try await waiting("one", "two")
        await server.refuseNext(503, "agent_credentials_unavailable")
        sender.live = nil
        try await waitUntil { sender.queue.entries.first?.state == .notSent }
        #expect(sender.queue.entries.first?.reason == "agent_credentials_unavailable")
        await sender.retry(try id(sender, "one"), with: SendOptions(agent: .codex, model: "gpt-5"))
        try await runAll(sender)
        #expect(await server.ran == ["one", "two"])
        let first = try #require(await server.accepted.first)
        #expect(first.agentId == .codex && first.model == "gpt-5")
    }

    @Test func aRefusedSendNowCanBeChangedMovedAndSentAsAnOrdinaryMessage() async throws {
        let sender = try await waiting("one", "two")
        await server.refuseNext(422, "invalid_request")
        let two = try id(sender, "two")
        await sender.sendNow(two)
        try await waitUntil { sender.queue.entries.last?.state == .notSent }
        #expect(sender.edit(two)?.mode == nil)
        try await sender.change(two, to: SendContent(text: "second"))
        #expect(sender.queue.entries.allSatisfy { !$0.steer })
        try await runAll(sender)
        #expect(await server.ran == ["one", "second"])
        #expect(await server.accepted.allSatisfy { $0.mode == nil })
    }

    @Test func aConflictIsSettledByReadingAndNeverPostedAgain() async throws {
        let sender = try await waiting("one")
        await server.conflictNext()
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        #expect(await server.posts.count == 1)
        try await runAll(sender)
        #expect(await server.ran == ["one"])
    }

    // MARK: The workspace didn't start

    @Test func aMessageTheAgentWasAtWorkOnDoesNotComeBackWhenItsWorkspaceFails() async throws {
        let sender = try await waiting("one", "two")
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        let old = try #require(sender.queue.delivered?.id)
        sender.live = .working
        #expect(sender.queue.delivered?.began == true)
        // The server says "didn't start" for every turn of a workspace that failed.
        await server.end(old, "cancelled", ["startFailed": true])
        await sender.refreshDelivered()
        // It may have done half its work: the turn ended with an error, and nothing offers to send it as if it never ran.
        #expect(!sender.queue.entries.contains { $0.text == "one" })
        #expect(sender.queue.lastEnd?.id == old && sender.queue.lastEnd?.kind == .failed)
        #expect(await server.accepted.filter { $0.words == "one" }.count == 1)
    }

    @Test func aMessageWhoseWorkspaceDidNotStartComesBackFirstAndGoesUnderANewID() async throws {
        let sender = try await waiting("one", "two")
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        let old = try #require(sender.queue.delivered?.id)
        await server.end(old, "cancelled", ["startFailed": true])
        await sender.refreshDelivered()
        // First in the queue again, with the reason; what waits behind it doesn't overtake it.
        #expect(sender.queue.entries.map(\.text) == ["one", "two"] && sender.queue.entries[0].reason == ChatSendQueue.startFailed)
        await sender.drain()
        #expect(await server.accepted.count == 1)
        // Kept over a relaunch.
        let again = self.sender()
        await again.load()
        #expect(again.queue.entries.map(\.text) == ["one", "two"] && again.queue.entries[0].reason == ChatSendQueue.startFailed)
        await again.retry(old)
        try await waitUntil { again.queue.delivered?.text == "one" }
        // Under the old id the server would answer with the message that never ran.
        #expect(again.queue.delivered?.id != old)
        try await runAll(again)
        #expect(await server.ran == ["one", "two"])
    }

    @Test func aTapOnTryAgainTwiceSendsOnce() async throws {
        let sender = try await waiting("one")
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        let old = try #require(sender.queue.delivered?.id)
        // Turned away by the workspace before an agent ran it: the server says "failed" and not that it began.
        await server.end(old, "failed")
        await sender.refreshDelivered()
        #expect(sender.queue.entries.first?.reason == ChatSendQueue.notDelivered && sender.queue.lastEnd == nil)
        async let first: Void = sender.retry(old)
        async let second: Void = sender.retry(old)
        _ = await (first, second)
        try await runAll(sender)
        #expect(await server.ran == ["one"])
    }

    // MARK: Errors and Resume

    @Test func whatWaitsBehindAFailedTurnWaitsForResume() async throws {
        let sender = try await waiting("one", "two")
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        await server.end(try #require(sender.queue.delivered?.id), "failed", ["begun": true])
        await sender.refreshDelivered()
        #expect(sender.queue.pause == .error && sender.queue.lastEnd?.kind == .failed)
        #expect(SendQueueFace(sender.queue, sender.surroundings(inChat: true))?.wait == .pausedByError)
        await sender.drain()
        #expect(await server.accepted.count == 1)
        // Also after a relaunch.
        let again = self.sender()
        await again.load()
        #expect(again.queue.pause == .error)
        await again.drain()
        #expect(await server.accepted.count == 1)
        await again.resume()
        try await runAll(again)
        #expect(await server.accepted.map(\.words) == ["one", "two"])
    }

    @Test func tryAgainSendsTheFailedMessageOnceMoreAsANewOne() async throws {
        let sender = try await waiting("one")
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        await server.end(try #require(sender.queue.delivered?.id), "failed", ["begun": true])
        await sender.refreshDelivered()
        try await sender.tryAgain(continuing: false, original: nil, options: SendOptions(model: "other"))
        // A second tap while the first is still saving, or after it: the card is gone, and nothing is sent twice.
        #expect(sender.queue.lastEnd == nil)
        try await waitUntil { await server.accepted.count == 2 }
        let posts = await server.accepted
        #expect(posts.map(\.words) == ["one", "one"] && posts[0].userMessageId != posts[1].userMessageId && posts[1].model == "other")
    }

    @Test(arguments: ["Check this photo", ""]) func retryKeepsPhotosAcrossRelaunchAndALostReply(words: String) async throws {
        let photo = ComposerItem(id: "photo", kind: .photo, name: "view.jpg", detail: "", mimeType: "image/jpeg",
                                 size: 123, state: .uploaded(path: "view.jpg", absolutePath: "/project/view.jpg"))
        let composed = ComposerMessage(ComposerText(words), items: [photo])
        let first = sender()
        let message = SendContent(text: composed.text, prompt: composed.prompt, bubble: composed.bubble, names: [photo.name])
        let id = try await first.send(message, options: SendOptions())
        try await waitUntil { first.queue.delivered != nil }
        await server.end(id, "failed", ["begun": true])
        await first.refreshDelivered()

        let again = sender()
        await again.load()
        await server.loseNextAnswer(saved: true)
        try await again.tryAgain(continuing: false, original: words, options: SendOptions(model: "other"))
        try await waitUntil { again.queue.delivered != nil && !again.confirming }
        let retry = try #require(again.queue.delivered)
        #expect(retry.text == "Continue" && retry.id != id)
        #expect(await server.posts.count == 2)
        await server.end(retry.id, "failed", ["begun": true])
        await again.refreshDelivered()
        try await again.tryAgain(continuing: false, original: words, options: SendOptions(model: "other"))
        try await waitUntil { again.queue.delivered != nil }

        let sent = await server.accepted
        #expect(sent.count == 3 && Set(sent.map(\.userMessageId)).count == 3)
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        for request in sent.dropFirst() {
            #expect(try encoder.encode(request.prompt) == encoder.encode(message.prompt))
            #expect(request.bubble?.displayText == "Continue" && request.bubble?.retryText == words)
            #expect(request.bubble?.segments == nil)
            #expect(PromptAttachment.recover(request).attachments == composed.attachments)
        }
    }

    @Test func aLongRequestStillFitsOnRetry() async throws {
        let words = String(repeating: "a", count: 135_000)
        let sender = sender()
        try await sender.tryAgain(continuing: false, original: words, options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        let request = try #require(await server.accepted.first)
        #expect(request.words == words && request.bubble == nil)
        #expect(sender.queue.delivered?.text == words)
    }

    @Test func goingOnTellsTheAgentNotToRepeatItsWorkAndShowsOneWord() async throws {
        let sender = try await waiting("fix the loader")
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        await server.end(try #require(sender.queue.delivered?.id), "cancelled", ["cancelCause": "idle_stop"])
        await sender.refreshDelivered()
        #expect(sender.queue.lastEnd?.kind == .workspaceAsleep)
        try await sender.tryAgain(continuing: true, original: nil, options: SendOptions())
        try await waitUntil { await server.accepted.count == 2 }
        let sent = try #require(await server.accepted.last)
        #expect(sent.words == ChatSender.continuation + "fix the loader" && sent.bubble?.displayText == "Continue")
        // Going on a second time doesn't put the words before it twice.
        await server.end(sent.userMessageId, "cancelled", ["cancelCause": "worker_silent"])
        await sender.refreshDelivered()
        #expect(sender.queue.lastEnd?.kind == .workspaceSilent)
        try await sender.tryAgain(continuing: true, original: nil, options: SendOptions())
        try await waitUntil { await server.accepted.count == 3 }
        #expect(await server.accepted.last?.words == ChatSender.continuation + "fix the loader")
    }

    @Test func aRetryThatCanNotBeSavedKeepsItsCard() async throws {
        let gate = Gate(journal)
        let sender = try await waiting("one", journal: gate)
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        await server.end(try #require(sender.queue.delivered?.id), "failed", ["begun": true])
        await sender.refreshDelivered()
        await gate.failNext()
        await #expect(throws: SendError.notSaved) {
            try await sender.tryAgain(continuing: false, original: nil, options: SendOptions())
        }
        #expect(sender.queue.lastEnd?.kind == .failed && sender.queue.entries.isEmpty)
        #expect(await server.accepted.count == 1)
    }

    /// The card about the turn stays after a relaunch, and the chat isn't opened for it at the start.
    @Test func howATurnEndedIsKept() async throws {
        let sender = try await waiting("one")
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        await server.end(try #require(sender.queue.delivered?.id), "interrupted")
        await sender.refreshDelivered()
        #expect(sender.queue.lastEnd?.kind == .interrupted)
        let again = self.sender()
        await again.load()
        #expect(again.queue.lastEnd?.kind == .interrupted && again.queue.isEmpty)
        #expect(try await journal.chatsWithSends(Self.key.workspace.account).isEmpty)
        try await again.tryAgain(continuing: false, original: nil, options: SendOptions())
        try await runAll(again)
        #expect(await server.accepted.map(\.words) == ["one", "one"])
    }

    @Test func aRetryGoesBeforeWhatWaited() async throws {
        let sender = try await waiting("one", "two", "three")
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        await server.end(try #require(sender.queue.delivered?.id), "failed", ["begun": true])
        await sender.refreshDelivered()
        #expect(sender.queue.pause == .error)
        try await sender.tryAgain(continuing: false, original: nil, options: SendOptions())
        try await runAll(sender)
        #expect(await server.ran == ["one", "one", "two", "three"])
    }

    // MARK: A message with a time

    @Test func aMessageForLaterGoesOnceAtItsTimeAlsoAfterARelaunch() async throws {
        let sender = try await waiting("one", "two")
        sender.live = nil
        try await waitUntil { sender.queue.delivered?.text == "one" }
        await server.end(try #require(sender.queue.delivered?.id), "failed", ["begun": true])
        await sender.refreshDelivered()
        let time = clock.now.addingTimeInterval(3600)
        try await sender.tryAgain(continuing: true, original: nil, options: SendOptions(), at: time)
        await sender.drain()
        // It stands first, what waited stays behind it, and nothing goes.
        #expect(sender.queue.entries.map(\.text) == ["Continue", "two"] && sender.queue.lastEnd == nil)
        #expect(SendQueueFace(sender.queue, sender.surroundings(inChat: true))?.wait == .until(time))
        #expect(SendQueueFace.outgoing(sender.queue, sender.surroundings(inChat: true)).isEmpty)
        #expect(await server.accepted.count == 1)
        let again = self.sender()
        await again.load()
        #expect(again.queue.wakes(after: clock.now) == time)
        #expect(await server.accepted.count == 1)
        // Words sent now don't wait for it.
        try await again.send("three", options: SendOptions())
        try await waitUntil { again.queue.delivered?.text == "three" }
        clock.skip(3600)
        try await runAll(again)
        #expect(await server.ran == ["one", "three", ChatSender.continuation + "one", "two"])
    }

    @Test func aMessageForLaterGoesByItselfWhenItsTimeHasCome() async throws {
        let sender = sender()
        await sender.load()
        clock.steps = 0.001
        try await sender.send(SendContent(text: "later"), options: SendOptions(), at: clock.now.addingTimeInterval(0.05))
        await sender.posting?.value
        #expect(await server.posts.isEmpty)
        clock.skip(1)
        try await waitUntil { await server.accepted.count == 1 }
    }

    @Test func aMessageForLaterCanGoNow() async throws {
        let sender = sender()
        await sender.load()
        try await sender.send(SendContent(text: "later"), options: SendOptions(), at: clock.now.addingTimeInterval(3600))
        await sender.posting?.value
        #expect(await server.posts.isEmpty)
        await sender.sendNow(try id(sender, "later"))
        try await runAll(sender)
        #expect(await server.ran == ["later"])
    }

    // MARK: No connection, and Zeros being updated

    @Test func aMessageThatNeverLeftGoesByItselfOnceTheServerIsBack() async throws {
        let sender = try await waiting("one", "two")
        await server.unreachable(3)
        sender.live = nil
        try await waitUntil { sender.unreachable }
        #expect(SendQueueFace(sender.queue, sender.surroundings(inChat: false))?.wait == .connection)
        try await waitUntil { await server.accepted.count == 1 }
        #expect(!sender.unreachable)
        try await runAll(sender)
        #expect(await server.ran == ["one", "two"])
    }

    @Test func anUpdateOfZerosIsWaitedForAndSaysSo() async throws {
        let sender = try await waiting("one")
        await server.refuseNext(503, "maintenance", times: 2)
        sender.live = nil
        // Read in one go with the state: the next try is only a moment away.
        var wait: SendQueueFace.Wait?
        try await waitUntil {
            wait = SendQueueFace(sender.queue, sender.surroundings(inChat: false))?.wait
            return sender.maintenance
        }
        #expect(wait == .maintenance)
        try await waitUntil { sender.queue.delivered != nil }
        #expect(!sender.maintenance)
        try await runAll(sender)
        #expect(await server.ran == ["one"])
    }

    // MARK: Stop

    @Test func aStopForThePreviousEpochCannotReachTheNextTurn() async throws {
        let phone = sender()
        try await phone.send("one", options: SendOptions())
        await phone.posting?.value
        phone.live = .working
        await server.stopElsewhere()
        let other = sender(GRDBChatCache.inMemory())
        try await other.send("two", options: SendOptions())
        await other.posting?.value
        await phone.stopTurn()
        #expect(await server.stops == 0)
        #expect(phone.stopNote == .newerTurn && phone.queue.pendingStop == nil)
        #expect(phone.queue.stops == nil && phone.queue.delivered == nil)
        #expect(phone.canStop && !phone.isStopping)
    }

    @Test func anAcknowledgedStopWaitsForItsReceiptAndDoesNotStopTheNextTurn() async throws {
        let sender = sender()
        try await sender.send("one", options: SendOptions())
        await sender.posting?.value
        let id = try #require(sender.queue.delivered?.id)
        await server.end(id, "accepted")
        await sender.stopTurn()
        #expect(sender.canStop)
        #expect(sender.queue.stops?.isEmpty != false)
        await sender.connectivityReturned()
        await sender.stopTurn()
        #expect(await server.stops == 1)
        await server.end(id, "completed")
        await sender.refreshDelivered()
        #expect(sender.stopNote == .alreadyFinished)
        #expect(sender.queue.stops?.isEmpty != false)
        try await sender.send("two", options: SendOptions())
        await sender.posting?.value
        #expect(sender.stopNote == nil && sender.canStop)
        await sender.stopTurn()
        #expect(await server.stops == 2)
    }

    @Test func theFirstReadCanFindTheIntendedMessageAlreadyFinished() async throws {
        let sender = sender()
        try await sender.send("one", options: SendOptions())
        await sender.posting?.value
        let id = try #require(sender.queue.delivered?.id)
        await server.end(id, "completed")
        await sender.stopTurn()
        #expect(sender.stopNote == .alreadyFinished && sender.queue.stops == nil)
        #expect(await server.stops == 0)
    }

    @Test func stopPressedAgainAfterALostAnswerDoesNotStopANewerTurnUnread() async throws {
        let sender = try await waiting("one")
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        sender.live = .working
        await server.loseNextStop(taken: true)
        await sender.stopTurn()
        #expect(sender.stop == .unconfirmed(throughEpoch: "0"))
        // The first Stop had taken: the second press only finds that out.
        sender.live = nil
        await sender.stopTurn()
        #expect(sender.stop == .idle && !sender.checkingStop)
        #expect(await server.stops == 1)
        #expect(sender.queue.stops?.count == 1)
    }

    @Test func stopPressedAgainStopsWhenTheFirstNeverArrived() async throws {
        let sender = try await waiting("one")
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        sender.live = .working
        await server.loseNextStop(taken: false)
        await sender.stopTurn()
        #expect(await server.stops == 0)
        await sender.stopTurn()
        #expect(sender.stop == .idle)
        #expect(await server.stops == 1)
    }

    @Test func aStopFromAnotherDeviceIsToldApartFromYours() async throws {
        let sender = try await waiting("one", "two")
        sender.live = nil
        try await waitUntil { sender.queue.delivered != nil }
        let one = try #require(sender.queue.delivered?.id)
        await server.stopElsewhere()
        await sender.refreshDelivered()
        #expect(sender.queue.stopsElsewhere == [one] && sender.queue.stops == nil)
        #expect(sender.queue.pause == .stop && sender.queue.entries.map(\.text) == ["two"])
    }

    // MARK: Everything at once

    /// Lost answers, no connection, refusals, changes, another order and relaunches, in many mixes: each message runs once
    /// with its last words, and none is gone.
    @Test(arguments: 0..<60) func eachMessageRunsOnceWhateverGoesWrong(seed: Int) async throws {
        var random = Seeded(UInt64(seed) &* 0x9E37_79B9 &+ 1)
        var sender = try await waiting("a", "b", "c", "d")
        let chat = server.chat
        sender.inChat = { chat.shows($0) }
        var words = ["a": "a", "b": "b", "c": "c", "d": "d"], sent = 0
        for _ in 0..<14 {
            switch Int.random(in: 0..<11, using: &random) {
            case 0: await server.loseNextAnswer(saved: Bool.random(using: &random))
            case 1: await server.unreachable(1)
            case 2: await server.refuseNext(429, "rate_limited")
            case 3:
                if let entry = sender.queue.entries.randomElement(using: &random) {
                    let old = entry.text, new = old.prefix(1) + String(sent)
                    if (try? await sender.change(entry.id, to: SendContent(text: String(new)))) != nil {
                        words[String(old.prefix(1))] = String(new)
                    }
                }
            case 4:
                if let entry = sender.queue.entries.randomElement(using: &random) {
                    await sender.move(entry.id, to: Int.random(in: 0..<4, using: &random))
                }
            case 5:
                if let entry = sender.queue.entries.randomElement(using: &random) { await sender.sendNow(entry.id) }
            case 6:
                // The app is closed, and opened again from what it saved.
                sender.invalidate()
                sender = self.sender()
                sender.inChat = { chat.shows($0) }
                await sender.load()
            case 7:
                // The agent may have it by then, and the chat shows that.
                if Bool.random(using: &random), let taken = sender.queue.unsettled.randomElement(using: &random) {
                    await server.beginTurn(taken.id)
                }
                await sender.stopTurn()
            case 8:
                if let running = sender.queue.unsettled.randomElement(using: &random)?.id, !chat.shows(running) {
                    switch Int.random(in: 0..<3, using: &random) {
                    case 0: await server.end(running, "cancelled", ["startFailed": true])
                    case 1: await server.end(running, "failed")
                    default: await server.end(running, "failed", ["begun": true])
                    }
                    await sender.refreshDelivered()
                }
            case 9: await sender.check()
            default:
                if let running = sender.queue.delivered?.id { await server.end(running, "completed") }
                await sender.refreshDelivered()
            }
            sent += 1
            sender.live = nil
            await sender.drain()
        }
        await server.calm()
        for _ in 0..<60 where !sender.queue.isEmpty {
            await sender.connectivityReturned()
            await sender.check()
            for entry in sender.queue.entries where entry.state == .notSent { await sender.retry(entry.id) }
            await sender.resume()
            for taken in sender.queue.unsettled { await server.end(taken.id, "completed") }
            await sender.refreshDelivered()
        }
        #expect(sender.queue.isEmpty)
        let ran = await server.ran
        #expect(ran.sorted() == words.values.sorted(), "seed \(seed)")
        #expect(Set(await server.accepted.map(\.userMessageId)).count == (await server.accepted.count))
    }

    private func waitUntil(_ condition: @MainActor () async -> Bool) async throws {
        for _ in 0..<300 {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("Timed out")
    }
}

private final class Clock {
    private var time = 1.0
    var steps = 1.0
    var now: Date { time += steps; return Date(timeIntervalSince1970: time) }
    func skip(_ seconds: Double) { time += seconds }
}

private struct Seeded: RandomNumberGenerator {
    private var state: UInt64
    init(_ seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

private extension CloudPromptRequest {
    var words: String {
        guard case .text(let text, _)? = prompt.first else { return "" }
        return text
    }
}

private nonisolated struct PromptTurn: Sendable {
    let request: CloudPromptRequest, body: Data, receipt: CloudPromptReceipt
    var state = "queued", extra: [String: Bool] = [:], cause: String?
    /// The agent had it.
    var began = false
}

/// The messages the chat shows: those the agent has begun.
private nonisolated final class Shown: @unchecked Sendable {
    private let lock = NSLock()
    private var ids: Set<String> = []
    /// A test asked, so a turn that was stopped before it began counts as one that never ran.
    private var asked = false
    func add(_ id: String) { lock.withLock { _ = ids.insert(id) } }
    func shows(_ id: String) -> Bool { lock.withLock { asked = true; return ids.contains(id) } }
    var isAsked: Bool { lock.withLock { asked } }
}

/// The control plane's part in sending: receipts by id, an epoch that a Stop moves, and turns whose end a test decides.
private actor PromptServer: ShellTransport {
    private var turns: [PromptTurn] = []
    private(set) var posts: [Data] = []
    private(set) var stops = 0
    private var epoch = 0
    private var lost: Bool?
    private var refusals: [CloudSendOutcome] = []
    private var conflict = false
    private var away = 0
    private var readsFail = false
    private var hidden = false
    private var lostStop: Bool?
    private var holding = false
    private var held: [CheckedContinuation<Void, Never>] = []

    nonisolated let chat = Shown()
    private var starting = false

    /// Every message the server saved, in order.
    var accepted: [CloudPromptRequest] { turns.map(\.request) }
    /// The words of the messages an agent got, in order. One whose workspace didn't start, or turned it away, never ran.
    var ran: [String] {
        turns.filter {
            $0.extra["startFailed"] != true && ($0.state != "failed" || $0.extra["begun"] == true)
                && ($0.state != "cancelled" || $0.began || !chat.isAsked)
        }.map(\.request.words)
    }

    func beginTurn(_ id: String) {
        guard let index = turns.firstIndex(where: { $0.request.userMessageId == id }), turns[index].state == "queued" else { return }
        turns[index].began = true
        chat.add(id)
    }
    /// The workspace still starts when it takes a message.
    func starts(_ on: Bool) { starting = on }

    func loseNextAnswer(saved: Bool) { lost = saved }
    func refuseNext(_ status: Int, _ code: String, times: Int = 1) {
        refusals += Array(repeating: CloudSendOutcome(status: status, code: code), count: times)
    }
    /// The server has the message already, from a post whose answer never came.
    func conflictNext() { conflict = true }
    func unreachable(_ times: Int) { away = times }
    func failReads(_ on: Bool) { readsFail = on }
    /// Reads don't show the newest message yet.
    func hideReceipts(_ on: Bool) { hidden = on }
    func hold() { holding = true }
    func release() {
        holding = false
        for one in held { one.resume() }
        held = []
    }
    func calm() { (lost, refusals, away, readsFail, hidden) = (nil, [], 0, false, false) }
    func end(_ id: String, _ state: String, _ extra: [String: any Sendable] = [:]) {
        guard let index = turns.firstIndex(where: { $0.request.userMessageId == id }),
              ["queued", "accepted"].contains(turns[index].state) else { return }
        turns[index].state = state
        turns[index].extra = extra.compactMapValues { $0 as? Bool }
        turns[index].cause = extra["cancelCause"] as? String
    }
    func loseNextStop(taken: Bool) { lostStop = taken }
    func stopElsewhere() { advance() }

    private func advance() {
        epoch += 1
        for index in turns.indices where turns[index].state == "queued" { (turns[index].state, turns[index].cause) = ("cancelled", "user") }
    }

    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        if away > 0 { away -= 1; return .neverLeft }
        posts.append(body)
        if holding { await withCheckedContinuation { held.append($0) } }
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: body) else { return .refused("invalid_request") }
        if let known = turns.first(where: { $0.request.userMessageId == request.userMessageId }) {
            return known.body == body ? .accepted(known.receipt) : CloudSendOutcome(status: 409, code: "prompt_conflict")
        }
        if !refusals.isEmpty { return refusals.removeFirst() }
        if lost == false { lost = nil; return .lost }
        let receipt = try! JSONDecoder().decode(CloudPromptReceipt.self, from: JSONSerialization.data(withJSONObject: [
            "workspaceId": key.workspace.workspaceID, "chatId": key.chatID, "userMessageId": request.userMessageId,
            "sequence": String(turns.count + 1), "epoch": String(epoch), "acceptedAt": "2026-01-01T00:00:00.000Z",
            "workspaceState": starting ? "provisioning" : "running",
        ]))
        turns.append(PromptTurn(request: request, body: body, receipt: receipt))
        if lost == true { lost = nil; return .lost }
        if conflict { conflict = false; return CloudSendOutcome(status: 409, code: "prompt_conflict") }
        return .accepted(receipt)
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        if readsFail { throw URLError(.notConnectedToInternet) }
        let after = Int(query.after) ?? 0
        let items = try turns.dropLast(hidden ? 1 : 0).filter { (Int($0.receipt.sequence) ?? 0) > after }.prefix(query.limit).map { turn in
            var item: [String: Any] = ["receipt": try JSONSerialization.jsonObject(with: JSONEncoder().encode(turn.receipt)),
                                       "state": turn.state, "payload": NSNull(), "cancelRequested": turn.state == "cancelled"]
            if query.includePayload == .included { item["payload"] = try JSONSerialization.jsonObject(with: turn.body) }
            item.merge(turn.extra) { $1 }
            if let cause = turn.cause { item["cancelCause"] = cause }
            return item
        }
        let page: [String: Any] = ["epoch": String(epoch), "items": Array(items), "nextAfter": NSNull(), "queueRevision": 1]
        return try JSONDecoder().decode(CloudPromptListResponse.self, from: JSONSerialization.data(withJSONObject: page))
    }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        if let taken = lostStop {
            lostStop = nil
            if taken { stops += 1; advance() }
            throw URLError(.timedOut)
        }
        stops += 1
        advance()
        return .epochAdvanced
    }

    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? { nil }
    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) throws -> CloudHistoryReply<TranscriptRange> { throw ShellError.missingFixture }
    func since(_ key: ChatCacheKey, revision: Int) throws -> CloudHistoryReply<CloudMessageDeltaResult> { throw ShellError.missingFixture }
    func detail(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { throw ShellError.missingFixture }
    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing { throw ShellError.missingFixture }
    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse { throw ShellError.missingFixture }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse { throw ShellError.missingFixture }
    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> { throw ShellError.missingFixture }
}

/// Saves that can be held or made to fail.
private actor Gate: SendJournal {
    private let base: any SendJournal
    private var which: (@Sendable (ChatSendQueue) -> Bool)?
    private var failing = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    var held: Int { waiting.count }

    init(_ base: any SendJournal) { self.base = base }

    func hold(_ which: @escaping @Sendable (ChatSendQueue) -> Bool) { self.which = which }
    func release() {
        which = nil
        for one in waiting { one.resume() }
        waiting = []
    }
    func failNext() { failing = true }

    func sendQueue(_ chat: ChatCacheKey) async throws -> ChatSendQueue { try await base.sendQueue(chat) }
    func save(_ queue: ChatSendQueue, for chat: ChatCacheKey) async throws {
        if which?(queue) == true { await withCheckedContinuation { waiting.append($0) } }
        if failing { failing = false; throw CocoaError(.fileWriteOutOfSpace) }
        try await base.save(queue, for: chat)
    }
    func chatsWithSends(_ account: ChatCacheKey.Account) async throws -> [ChatCacheKey] { try await base.chatsWithSends(account) }
}
