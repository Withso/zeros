import Foundation
import Testing
@testable import ZerosCore
@testable import Zeros

@MainActor
struct SendTests {
    private static let key = ChatCacheKey(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111",
                                          organizationID: "22222222-2222-4222-8222-222222222222",
                                          workspaceID: "44444444-4444-4444-8444-444444444444", chatID: "chat")

    private func sender(_ transport: SendScript, journal: any SendJournal, settleDelay: Duration = .zero,
                        now: Date = Date(timeIntervalSince1970: 1)) -> ChatSender {
        var counter: UInt8 = 0
        return ChatSender(key: Self.key, transport: transport, journal: journal, now: { now },
                          uuid: {
                              counter += 1
                              return UUID(uuid: (0, 0, 0, 0, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0, counter))
                          }, settleDelay: settleDelay)
    }

    @Test func aWaitingFileKeepsFastAndTheStopCountThroughEditingAndDelivery() async throws {
        let journal = GRDBChatCache.inMemory()
        let server = SendScript(journal: journal, key: Self.key)
        await server.stopsAt("0.24.0")
        let sender = sender(server, journal: journal)
        let item = ComposerItem(id: "photo", kind: .photo, name: "one.png", detail: "1 KB", mimeType: "image/png",
                                size: 4, file: "photo", state: .waiting)
        var upload = WaitingUpload(target: .message, text: ComposerText("first"), items: [item], agent: .claude,
                                   model: "opus", effort: "high", speed: .fast, permissionMode: .plan, preamble: nil)
        upload.stopCountAtTap = await sender.readStopCount()
        try await sender.enqueue(upload)
        await sender.drain()
        #expect(sender.edit(upload.id)?.speed == .fast)
        await sender.stopEditing()
        #expect(sender.fileChanged("photo", state: .uploaded(path: "a/one.png", absolutePath: "/w/a/one.png"), wait: nil))
        try await waitUntil { sender.queue.delivered?.id == upload.id }
        await sender.connectivityReturned()
        let posts = await server.posts
        #expect(posts.map(\.savedID) == [upload.id])
        let body = try #require(posts.first?.body)
        let request = try JSONDecoder().decode(CloudPromptRequest.self, from: body)
        #expect(request.speed == .fast && request.model == "opus" && request.effort == "high")
        #expect(request.permissionMode == .plan && request.bubble?.displayText == "first")
        #expect(request.bubble?.attachments?.first?.name == "one.png")
        let fields = try JSONSerialization.jsonObject(with: body) as? [String: Any]
        #expect(fields?["expectedStopCount"] as? String == "0.24.0")
    }

    @Test func theFirstCountAfterAnOfflineTapCannotAuthorizeTheMessage() async throws {
        let journal = GRDBChatCache.inMemory()
        let server = SendScript(journal: journal, key: Self.key)
        let first = sender(server, journal: journal)
        first.pathOnline = false
        try await first.send("wait", options: SendOptions())
        await first.posting?.value
        await server.stopsAt("0.25.0")
        let next = sender(server, journal: journal)
        await next.load()
        #expect(await server.posts.isEmpty)
        #expect(next.queue.pausedAfterStop)
        #expect(try await journal.sendQueue(Self.key).pausedAfterStop)
        await next.resume()
        #expect(await server.posts.count == 1)
        #expect(next.queue.delivered?.text == "wait")
    }

    /// Written without a connection for a workspace that is gone by then: the message says so and keeps its words.
    @Test func aMessageWhoseCountIsRefusedForGoodSaysSo() async throws {
        let journal = GRDBChatCache.inMemory()
        let server = SendScript(journal: journal, key: Self.key)
        let sender = sender(server, journal: journal)
        sender.pathOnline = false
        try await sender.send("one", options: SendOptions())
        try await sender.send("two", options: SendOptions())
        await sender.posting?.value
        await server.refuseReads(CloudRefusal(status: 404, code: "not_found"))
        sender.pathOnline = true
        await sender.drain()
        #expect(sender.queue.entries.map(\.state) == [.notSent, .notSent])
        #expect(sender.queue.entries.map(\.reason) == ["not_found", "not_found"])
        #expect(try await journal.sendQueue(Self.key).entries.map(\.text) == ["one", "two"])
        #expect(await server.posts.isEmpty)
        // Back in the workspace: Retry asks for the count first, as before.
        await server.refuseReads(nil)
        await server.stopsAt("0.24.0")
        await sender.retry(sender.queue.entries[0].id)
        #expect(await server.posts.isEmpty)
        #expect(sender.queue.pausedAfterStop)
    }

    /// While the server is being replaced, something before it can answer 404, and that names no reason. The message waits,
    /// and goes once the server itself answers.
    @Test func aMessageWhoseCountIsRefusedWithoutAReasonWaits() async throws {
        let journal = GRDBChatCache.inMemory()
        let server = SendScript(journal: journal, key: Self.key)
        let sender = sender(server, journal: journal)
        sender.pathOnline = false
        try await sender.send("one", options: SendOptions())
        await sender.posting?.value
        let url = try #require(URL(string: "https://example.test/prompts"))
        let answer = try #require(HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil))
        await server.refuseReads(AuthHTTPError(answer, data: Data("<html>Not found</html>".utf8)))
        sender.pathOnline = true
        await sender.drain()
        #expect(sender.queue.entries.map(\.state) == [.waiting])
        #expect(await server.posts.isEmpty)
        await server.refuseReads(nil)
        await sender.connectivityReturned()
        #expect(sender.queue.delivered?.text == "one")
        #expect(await server.posts.count == 1)
    }

    @Test(arguments: [true, false])
    func anOfflineSendUsesTheCountFromBeforeTheTapAfterRelaunch(stopped: Bool) async throws {
        let journal = GRDBChatCache.inMemory()
        let server = SendScript(journal: journal, key: Self.key)
        await server.stopsAt("0.24.0")
        let first = sender(server, journal: journal)
        _ = await first.readStopCount()
        first.pathOnline = false
        try await first.send("after this", options: SendOptions())
        await first.posting?.value
        #expect(try await journal.sendQueue(Self.key).head?.expectedStopCount == "0.24.0")
        if stopped { await server.stopsAt("0.25.0") }
        let next = sender(server, journal: journal)
        await next.load()
        #expect(next.queue.pausedAfterStop == stopped)
        #expect(await server.posts.count == (stopped ? 0 : 1))
    }

    @Test func aReplacementModelKeepsTheLocalSourcesUntilAcceptance() async throws {
        let journal = GRDBChatCache.inMemory()
        let server = SendScript(journal: journal, key: Self.key)
        let phone = sender(server, journal: journal)
        let file = ComposerItem(id: "one", kind: .photo, name: "one.png", detail: "", mimeType: "image/png",
                                size: 4, file: "one", state: .uploaded(path: "a/one.png", absolutePath: "/w/a/one.png"))
        let upload = WaitingUpload(target: .message, text: ComposerText("look"), items: [file], agent: .claude,
                                   model: "old", effort: nil, permissionMode: nil, preamble: nil)
        await server.answer(.refused(ChatSendQueue.missingModel))
        try await phone.enqueue(upload)
        await phone.drain()
        try #require(phone.queue.head?.reason == ChatSendQueue.missingModel)
        phone.pathOnline = false
        await phone.retry(upload.id, with: SendOptions(agent: .claude, model: "new"))
        await phone.savesSettled()
        let row = try #require(try await journal.sendQueue(Self.key).entries.first)
        #expect(row.upload?.items == [file])
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: row.body).model == "new")
    }

    @Test func aDelayedTextKeepsTheOriginalStopCountUntilResume() async throws {
        let journal = GRDBChatCache.inMemory()
        let server = SendScript(journal: journal, key: Self.key)
        await server.stopsAt("0.24.0")
        let first = sender(server, journal: journal)
        _ = await first.readStopCount()
        first.live = .working
        let id = try await first.send(SendContent(text: "after this"), options: SendOptions())
        await first.posting?.value
        await first.savesSettled()
        #expect(await server.posts.isEmpty)
        await server.stopsAt("0.25.1761111111111")

        let restored = sender(server, journal: journal)
        await restored.load()
        await restored.connectivityReturned()
        #expect(restored.queue.pausedAfterStop && restored.queue.head?.id == id)
        #expect(restored.queue.delivered == nil)
        let saved = try await journal.sendQueue(Self.key)
        #expect(saved.pausedAfterStop)
        let last = sender(server, journal: journal)
        await last.load()
        #expect(last.queue.delivered == nil)
        await last.resume()
        await last.drain()
        #expect(last.queue.delivered?.id == id && last.queue.entries.isEmpty)
        let posts = await server.posts
        #expect(posts.map(\.savedID) == [id, id])
        let counts = try posts.map { (try JSONSerialization.jsonObject(with: $0.body) as? [String: Any])?["expectedStopCount"] as? String }
        #expect(counts == ["0.24.0", "0.25.1761111111111"])
    }

    @Test func aWaitingTextStillWorksWhenAnOlderServerOmitsTheCount() async throws {
        let journal = GRDBChatCache.inMemory()
        let server = SendScript(journal: journal, key: Self.key)
        let first = sender(server, journal: journal)
        first.live = .working
        try await first.send("legacy", options: SendOptions())
        await first.posting?.value
        let next = sender(server, journal: journal)
        await next.load()
        let body = try #require(await server.posts.first?.body)
        let fields = try JSONSerialization.jsonObject(with: body) as? [String: Any]
        #expect(fields?["expectedStopCount"] == nil)
        #expect(next.queue.delivered?.text == "legacy")
    }

    @Test func aMessageIsSavedWithItsIDBeforeItIsPosted() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        try await sender.send("  Run the parity tests \n", options: SendOptions(agent: .codex, model: "gpt-5"))
        try await waitUntil { await transport.posts.count == 1 }
        let post = try #require(await transport.posts.first)
        #expect(post.savedState == .sending)
        let prompt = try JSONDecoder().decode(CloudPromptRequest.self, from: post.body)
        #expect(prompt.userMessageId == post.savedID && prompt.chatId == "chat" && prompt.agentId == .codex)
        #expect(prompt.model == "gpt-5" && prompt.startedAt == 1000)
        guard case .text(let text, _) = prompt.prompt.first else { Issue.record("Expected text"); return }
        #expect(text == "Run the parity tests")
        try await waitUntil { (try? await journal.sendQueue(Self.key))?.delivered?.id == post.savedID }
    }

    @Test func aPlanAnswerGoesAsTheWorkerAdmitsIt() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        let review = "55555555-5555-4555-8555-555555555555"
        try await sender.send("Approved the plan", options: .plan(review, .approve))
        try await waitUntil { await transport.posts.count == 1 }
        let post = try #require(await transport.posts.first)
        // The worker refuses a plan answer unless it is Claude, prompt mode, one text part, and nothing else chosen.
        let prompt = try JSONDecoder().decode(CloudPromptRequest.self, from: post.body)
        #expect(prompt.agentId == .claude && prompt.mode == .prompt && prompt.planReview?.id == review)
        #expect(prompt.planReview?.decision == .approve)
        #expect(prompt.model == nil && prompt.effort == nil && prompt.permissionMode == nil && prompt.prompt.count == 1)
    }

    @Test func sendNowMovesAPlanAnswerUpInsteadOfSteering() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("first", options: SendOptions())
        try await sender.send("Approved the plan", options: .plan("55555555-5555-4555-8555-555555555555", .approve))
        await sender.drain()
        let answer = try #require(sender.queue.entries.last)
        await sender.sendNow(answer.id)
        // The worker takes a plan answer only as a prompt of its own, so it waits for the turn at the top of the queue.
        #expect(sender.queue.entries.first?.id == answer.id && sender.queue.entries.first?.steer == false)
        #expect(await transport.posts.isEmpty)
        sender.live = nil
        try await waitUntil { await transport.posts.count == 1 }
        let post = try #require(await transport.posts.first)
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: post.body).mode == .prompt)
    }

    @Test func aLostAnswerIsCheckedByReadingAndNeverPostedAgain() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.answer(.lost)
        let sender = sender(transport, journal: journal)
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { sender.queue.entries.first?.state == .notSent }
        #expect(sender.queue.entries.first?.reason == "not_received")
        #expect(await transport.posts.count == 1)
        #expect(await transport.listReads >= 1)

        // Retry is the person's choice, and it posts the same bytes under the same id.
        let first = try #require(await transport.posts.first)
        await transport.answer(nil)
        await sender.retry(first.savedID)
        try await waitUntil { await transport.posts.count == 2 }
        #expect(await transport.posts.last?.body == first.body)
    }

    @Test func aLostAnswerShowsAsSendingUntilTheReadThatSettlesItFails() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.answer(.lost)
        let waiting = sender(transport, journal: journal, settleDelay: .seconds(600))
        try await waiting.send("hello", options: SendOptions())
        try await waitUntil { waiting.queue.entries.first?.state == .unconfirmed }
        // Waiting for a request still on its way to land: no warning card, the bubble still says Sending.
        #expect(waiting.confirming)
        #expect(waiting.card(inChat: false) == nil)
        #expect(SendCardStatus.outgoing(waiting.queue, held: waiting.held, confirming: waiting.confirming).first?.sending == true)

        let failing = SendScript(journal: GRDBChatCache.inMemory(), key: Self.key)
        await failing.failReads(true)
        await failing.answer(.lost)
        let unread = sender(failing, journal: GRDBChatCache.inMemory())
        try await unread.send("hello", options: SendOptions())
        try await waitUntil { unread.queue.entries.first?.state == .unconfirmed && !unread.confirming }
        #expect(unread.card(inChat: false) == .unconfirmed)
    }

    /// The read that settles a lost answer needs no tap: the connection that comes back, or the account stream, asks again.
    @Test(arguments: [true, false], [true, false])
    func aLostAnswerIsSettledOnceTheServerAnswersAgain(_ arrived: Bool, _ byStream: Bool) async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.failReads(true)
        await transport.answer(.lost, butSave: arrived)
        let sender = sender(transport, journal: journal)
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { sender.queue.entries.first?.state == .unconfirmed && !sender.confirming }
        if byStream { await sender.receiptsChanged() } else { await sender.connectivityReturned() }
        #expect(sender.queue.entries.first?.state == .unconfirmed && !sender.confirming)

        await transport.failReads(false)
        if byStream { await sender.receiptsChanged() } else { await sender.connectivityReturned() }
        #expect(sender.queue.delivered?.text == (arrived ? "hello" : nil))
        #expect(sender.queue.entries.first?.reason == (arrived ? nil : "not_received"))
        #expect(await transport.posts.count == 1)
    }

    /// Another message's receipt says nothing of one whose request may still be on its way.
    @Test func aReceiptDoesNotSettleARequestThatMayStillLand() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.answer(.lost)
        let sender = sender(transport, journal: journal, settleDelay: .seconds(600))
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { sender.queue.entries.first?.state == .unconfirmed }
        await sender.receiptsChanged()
        #expect(sender.queue.entries.first?.state == .unconfirmed && sender.confirming)
    }

    @Test func aLostStopIsSettledByTheAccountStream() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        await transport.loseStops()
        await sender.stopTurn()
        try #require(sender.stop == .unconfirmed(throughEpoch: "0"))
        await sender.receiptsChanged()
        #expect(sender.stop == .idle)
        #expect(await transport.stopAttempts == 1)
    }

    /// From the moment an answer is lost the message shows as sending, also while that is saved: nothing shows it as
    /// unconfirmed, here or on the New workspace screen, before the read that settles it fails.
    @Test func aLostAnswerShowsAsSendingWhileItIsSaved() async throws {
        let base = GRDBChatCache.inMemory()
        let journal = GatedJournal(base)
        let transport = SendScript(journal: base, key: Self.key)
        await transport.answer(.lost)
        await transport.hold()
        let sender = sender(transport, journal: journal, settleDelay: .seconds(600))
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { await transport.posts.count == 1 }
        await journal.hold()
        await transport.release()
        try await waitUntil { await journal.heldSaves == 1 }
        #expect(sender.queue.entries.first?.state == .unconfirmed)
        #expect(sender.confirming && sender.card(inChat: false) == nil)
        await journal.release()
    }

    @Test func aLostAnswerThatArrivedBecomesTheDeliveredTurn() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.answer(.lost, butSave: true)
        let sender = sender(transport, journal: journal)
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        #expect(sender.queue.entries.isEmpty)
        #expect(await transport.posts.count == 1)
    }

    @Test(arguments: ["already_finished", "newer_turn"])
    func aTargetedStopThatChangedNothingLeavesNoMark(_ result: String) async throws {
        let journal = GRDBChatCache.inMemory(), script = SendScript(journal: journal, key: Self.key)
        let sender = sender(script, journal: journal)
        try await sender.send("first", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        await script.stopReply(result)
        await sender.stopTurn()
        #expect(sender.stopNote == (result == "newer_turn" ? .newerTurn : .alreadyFinished))
        #expect(sender.queue.stopTarget == nil && sender.queue.pendingStop == nil && sender.queue.stops == nil)
        #expect(await script.stopAttempts == 1)
    }

    @Test(arguments: ["same", "newer", "finished", "lost"])
    func onlyAnOlderServerStillOnThatTurnGetsOneLegacyStop(_ scenario: String) async throws {
        let journal = GRDBChatCache.inMemory(), script = SendScript(journal: journal, key: Self.key)
        let sender = sender(script, journal: journal)
        try await sender.send("first", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        await script.stopReply(scenario)
        await sender.stopTurn()
        let requests = try await script.attempts.map { try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode($0)) }
        #expect(requests.first?["expectedSequence"] == "1")
        #expect(requests.count == (scenario == "same" ? 2 : 1))
        if scenario == "same" { #expect(requests.last == ["chatId": "chat", "throughEpoch": "0"]) }
        if scenario == "newer" { #expect(sender.stopNote == .newerTurn) }
        if scenario == "finished" { #expect(sender.stopNote == .alreadyFinished) }
        if scenario == "lost" { #expect(sender.stop == .unconfirmed(throughEpoch: "0")) }
    }

    @Test(arguments: ["modern", "joined", "finished"])
    func stopTargetsTheLatestSendNowReceipt(_ scenario: String) async throws {
        let journal = GRDBChatCache.inMemory(), script = SendScript(journal: journal, key: Self.key)
        let phone = sender(script, journal: journal)
        try await phone.send("first", options: SendOptions())
        try await waitUntil { phone.queue.delivered != nil }
        phone.live = .working
        try await phone.send("join", options: SendOptions())
        let id = try #require(phone.queue.entries.first?.id)
        await phone.sendNow(id)
        try await waitUntil { phone.queue.joined?.last?.id == id }
        if scenario != "modern" { await script.stopReply(scenario) }
        await phone.stopTurn()
        #expect(await script.attempts.count == (scenario == "joined" ? 2 : 1))
        #expect(phone.stopNote == (scenario == "finished" ? .alreadyFinished : nil))
        let target = try #require(await script.attempts.first)
        #expect(target.expectedSequence == "2" && target.expectedUserMessageId == id)
    }

    @Test(arguments: [true, false])
    func stopFromHomeReadsTheOpeningBeforeSending(changed: Bool) async throws {
        let journal = GRDBChatCache.inMemory(), script = SendScript(journal: journal, key: Self.key)
        let other = sender(script, journal: GRDBChatCache.inMemory())
        try await other.send("other screen", options: SendOptions())
        try await waitUntil { other.queue.delivered != nil }
        let id = try #require(other.queue.delivered?.id)
        let phone = sender(script, journal: journal, now: Date(timeIntervalSince1970: 1_800_000_000))
        phone.live = .working
        phone.refreshStopOpening = { _ in
            phone.stopOpening = { (id, nil) }
            return changed ? .newer : .current
        }
        await phone.stopTurn()
        if changed {
            #expect(await script.attempts.isEmpty)
            #expect(phone.stopNote == .newerTurn)
        } else {
            let stop = try #require(await script.attempts.first)
            #expect(stop.expectedUserMessageId == id && stop.expectedSequence == "1")
        }
    }

    @Test(arguments: [true, false])
    func stopWithoutHistoryUsesTheNewestUnfinishedReceipt(startedAfterTap: Bool) async throws {
        let journal = GRDBChatCache.inMemory(), script = SendScript(journal: journal, key: Self.key)
        let other = sender(script, journal: GRDBChatCache.inMemory())
        try await other.send("opened elsewhere", options: SendOptions())
        try await waitUntil { other.queue.delivered != nil }
        other.live = .working
        try await other.send("next", options: SendOptions())
        let next = try #require(other.queue.entries.first?.id)
        await other.sendNow(next)
        try await waitUntil { other.queue.joined?.last?.id == next }

        let phone = sender(script, journal: journal, now: Date(timeIntervalSince1970: startedAfterTap ? 1 : 1_800_000_000))
        phone.live = .working
        phone.stopOpening = { ("stale", .completed) }
        phone.refreshStopOpening = { _ in .unavailable }
        await phone.stopTurn()
        if startedAfterTap {
            #expect(await script.attempts.isEmpty)
            #expect(phone.stopNote == .newerTurn)
        } else {
            let attempts = await script.attempts
            #expect(attempts == [.init(chatId: "chat", throughEpoch: "0", expectedSequence: "2", expectedUserMessageId: next)])
            #expect(phone.queue.stopTarget?.id == next)
        }
    }

    @Test func stopEndsTheTurnAndKeepsWhatIsQueued() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        try await sender.send("first", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        try await sender.send("second", options: SendOptions())
        await sender.drain()
        #expect(await transport.posts.count == 1)
        #expect(sender.canStop)

        let firstID = try #require(sender.queue.delivered?.id)
        await sender.stopTurn()
        let stop = try #require(await transport.stops.first)
        let target = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(stop))
        #expect(target == ["chatId": "chat", "throughEpoch": "0", "expectedSequence": "1",
                           "expectedUserMessageId": firstID])
        #expect(sender.queue.pausedAfterStop && sender.queue.delivered == nil)
        #expect(sender.queue.entries.map(\.text) == ["second"])
        // The chat marks where it stopped, at the time you tapped.
        #expect(sender.queue.stops == [Date(timeIntervalSince1970: 1)] && sender.stopNote == nil)
        await sender.drain()
        #expect(await transport.posts.count == 1)

        await sender.resume()
        try await waitUntil { await transport.posts.count == 2 }
    }

    @Test func aBusyChatHoldsTheQueueUntilItsTurnEnds() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("later", options: SendOptions())
        await sender.drain()
        #expect(await transport.posts.isEmpty)
        sender.live = nil
        try await waitUntil { await transport.posts.count == 1 }
    }

    @Test func sendNowSteersTheRunningTurnUnderTheSameID() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("first", options: SendOptions(agent: .codex, model: "gpt-5"))
        try await sender.send("second", options: SendOptions(agent: .codex, model: "gpt-5"))
        await sender.drain()
        #expect(await transport.posts.isEmpty)

        let second = try #require(sender.queue.entries.last)
        let queued = try JSONDecoder().decode(CloudPromptRequest.self, from: second.body)
        #expect(queued.mode == nil)
        await sender.sendNow(second.id)
        try await waitUntil { await transport.posts.count == 1 }
        let post = try #require(await transport.posts.first)
        #expect(post.savedID == second.id && post.savedState == .sending)
        let steer = try JSONDecoder().decode(CloudPromptRequest.self, from: post.body)
        #expect(steer.mode == .steer && steer.userMessageId == second.id && steer.agentId == .codex && steer.model == "gpt-5")
        #expect(steer.startedAt == queued.startedAt)
        try await waitUntil { sender.queue.delivered?.id == second.id }
        #expect(sender.queue.entries.map(\.text) == ["first"])
        // A relaunch keeps the steer it saved.
        try await waitUntil { (try? await journal.sendQueue(Self.key))?.delivered?.id == second.id }
    }

    @Test func sendNowAfterStopSendsItFirstAsANewTurn() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("first", options: SendOptions())
        try await sender.send("second", options: SendOptions())
        await sender.stopTurn()
        sender.live = nil
        #expect(sender.queue.pausedAfterStop)
        await sender.drain()
        #expect(await transport.posts.isEmpty)

        let second = try #require(sender.queue.entries.last)
        await sender.sendNow(second.id)
        try await waitUntil { await transport.posts.count == 1 }
        let post = try #require(await transport.posts.first)
        #expect(post.savedID == second.id)
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: post.body).mode == nil)
        #expect(!sender.queue.pausedAfterStop && sender.queue.entries.map(\.text) == ["first"])
    }

    @Test func sendNowWhileAMessageIsOnItsWayJoinsTheTurnItStarts() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        await transport.hold()
        try await sender.send("first", options: SendOptions())
        try await waitUntil { await transport.posts.count == 1 }
        try await sender.send("second", options: SendOptions())
        try await sender.send("third", options: SendOptions())
        let third = try #require(sender.queue.entries.last)
        await sender.sendNow(third.id)
        #expect(sender.queue.entries.last?.steer == true)
        await transport.release()
        try await waitUntil { await transport.posts.count == 2 }
        let post = try #require(await transport.posts.last)
        #expect(post.savedID == third.id)
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: post.body).mode == .steer)
        await transport.release()
    }

    @Test func aSendNowThatCouldNotBeSavedKeepsAMessageQueuedMeanwhile() async throws {
        let journal = GatedJournal(GRDBChatCache.inMemory())
        let transport = SendScript(journal: GRDBChatCache.inMemory(), key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("first", options: SendOptions())
        try await sender.send("second", options: SendOptions())
        let second = try #require(sender.queue.entries.last)

        await journal.hold()
        await journal.failNext()
        let sendNow = Task { await sender.sendNow(second.id) }
        try await waitUntil { sender.queue.entries.last?.steer == true }
        let third = Task { try await sender.send("third", options: SendOptions()) }
        try await waitUntil { sender.queue.entries.count == 3 }
        await journal.release()
        await sendNow.value
        try await third.value

        #expect(sender.queue.entries.map(\.text) == ["first", "second", "third"])
        #expect(sender.queue.entries[1].body == second.body && !sender.queue.entries[1].steer)
        let saved = try await journal.sendQueue(Self.key)
        #expect(saved.entries.map(\.text) == ["first", "second", "third"])
        #expect(saved.entries[1].body == second.body && !saved.entries[1].steer)
        #expect(await transport.posts.isEmpty)
    }

    @Test func sendNowRightAfterStopResumesTheQueueBeforeTheStreamCatchesUp() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("first", options: SendOptions())
        try await sender.send("second", options: SendOptions())
        await sender.stopTurn()
        #expect(sender.queue.pausedAfterStop)
        // The stream still shows the stopped turn.
        let second = try #require(sender.queue.entries.last)
        await sender.sendNow(second.id)
        #expect(!sender.queue.pausedAfterStop && sender.queue.entries.map(\.text) == ["second", "first"])
        #expect(sender.queue.entries.first?.body == second.body && sender.queue.entries.first?.steer == false)
        // It goes first, as a plain prompt, once the stream shows the turn ended.
        sender.live = nil
        try await waitUntil { await transport.posts.count == 1 }
        let post = try #require(await transport.posts.first)
        #expect(post.savedID == second.id)
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: post.body).mode == nil)
    }

    @Test func aStopSeenWhileASendNowIsSavedHoldsItBeforeItLeaves() async throws {
        let journal = GatedJournal(GRDBChatCache.inMemory())
        let transport = SendScript(journal: GRDBChatCache.inMemory(), key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("first", options: SendOptions())
        try await sender.send("second", options: SendOptions())
        let second = try #require(sender.queue.entries.last)

        await journal.holdWhileSending()
        let sendNow = Task { await sender.sendNow(second.id) }
        try await waitUntil { sender.queue.entries.last?.state == .sending }
        sender.live = .stopping
        await journal.release()
        await sendNow.value
        try await waitUntil { sender.queue.entries.last?.state == .waiting }

        #expect(await transport.posts.isEmpty)
        #expect(sender.queue.pausedAfterStop)
        #expect(sender.queue.entries.last?.body == second.body && sender.queue.entries.last?.steer == false)
    }

    @Test func sendNowAfterStopStillSteersANewerTurn() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("first", options: SendOptions())
        try await sender.send("second", options: SendOptions())
        await sender.stopTurn()
        #expect(sender.queue.pausedAfterStop)
        // The stopped turn ends, then another device starts a new one.
        sender.live = nil
        sender.live = .working
        let second = try #require(sender.queue.entries.last)
        await sender.sendNow(second.id)
        try await waitUntil { await transport.posts.count == 1 }
        let post = try #require(await transport.posts.first)
        #expect(post.savedID == second.id)
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: post.body).mode == .steer)
        #expect(!sender.queue.pausedAfterStop)
    }

    @Test func sendNowLeavesAMessageThatMayHaveArrivedAlone() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        await transport.failReads(true)
        await transport.answer(.lost)
        try await sender.send("maybe", options: SendOptions())
        try await waitUntil { sender.queue.entries.first?.state == .unconfirmed }
        let entry = try #require(sender.queue.entries.first)
        sender.live = .working
        await sender.sendNow(entry.id)
        #expect(await transport.posts.count == 1)
        #expect(sender.queue.entries.first?.body == entry.body && sender.queue.entries.first?.steer == false)
    }

    @Test func savedMessagesGoOnAfterARelaunchWithoutDoubleSending() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.hold()
        let first = sender(transport, journal: journal)
        try await first.send("hello", options: SendOptions())
        try await waitUntil { await transport.posts.count == 1 }
        // The app is killed while the post is unanswered.
        first.invalidate()

        let relaunched = sender(transport, journal: journal)
        await relaunched.load()
        #expect(await transport.posts.count == 1)
        #expect(relaunched.queue.entries.first?.state == .notSent)
        await transport.release()
    }

    @Test func theOpeningChangesWhileTheStopIsBeingSaved() async throws {
        let base = GRDBChatCache.inMemory(), journal = GatedJournal(base)
        let transport = SendScript(journal: base, key: Self.key)
        let phone = sender(transport, journal: journal)
        await phone.load()
        phone.live = .working
        phone.stopOpening = { ("first", nil) }
        await journal.hold()
        let stopping = Task { await phone.stopTurn() }
        try await waitUntil { await journal.heldSaves == 1 }
        phone.stopOpening = { ("next", nil) }
        await journal.release()
        await stopping.value
        #expect(await transport.stopAttempts == 0)
        #expect(phone.queue.pendingStop == nil && phone.queue.stops == nil)
        #expect(!phone.isStopping && phone.canStop)
    }

    @Test(arguments: [true, false]) func aRestoredStopEndsWithANewOpeningOrConfirmedIdle(newTurn: Bool) async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let first = sender(transport, journal: journal)
        first.live = .working
        first.stopOpening = { ("first", nil) }
        try await first.send("after the Mac's turn", options: SendOptions())
        await first.stopTurn()
        #expect(first.isStopping && first.queue.pausedAfterStop)
        first.invalidate()

        let workspace = Self.key.workspace
        let owner = OrganizationKey(account: workspace.account, organizationID: workspace.organizationID)
        let registry = ChatRegistry(owner: owner, cache: journal, transport: transport, metadata: { _ in nil })
        await registry.resumeSaved()
        let restored = try #require(registry.existing(Self.key)?.sender)
        #expect(restored.isStopping)
        registry.provesLive = { _ in true }
        registry.setLive([workspace.workspaceID: newTurn ? ["chat": .working] : [:]], workspaceID: { $0 })
        if newTurn {
            restored.stopOpening = { ("next", nil) }
            await restored.chatRead()
        }
        #expect(!restored.isStopping && restored.canStop == newTurn)
        #expect(restored.queue.pausedAfterStop && restored.queue.entries.first?.text == "after the Mac's turn")
        #expect(await transport.stopAttempts == 1)
    }

    @Test func aStopAfterTheTurnEndedStopsNothingAndSaysSo() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("next", options: SendOptions())
        #expect(await transport.posts.isEmpty)
        // The turn ends by itself just as Stop is tapped.
        sender.live = nil
        await sender.stopTurn()
        #expect(await transport.stops.isEmpty)
        #expect(sender.stopNote == .alreadyFinished && sender.stop == .idle && sender.queue.stops == nil)
        // What waited holds for Resume, as the tap asked.
        #expect(sender.queue.pausedAfterStop && sender.queue.entries.map(\.text) == ["next"])
        await sender.drain()
        #expect(await transport.posts.isEmpty)
        // Writing again moves the chat on: the note goes and the queue resumes.
        try await sender.send("again", options: SendOptions())
        #expect(sender.stopNote == nil && !sender.queue.pausedAfterStop)
        try await waitUntil { await transport.posts.count == 1 }
    }

    /// While the account stream is away, a chat at work and an idle one look the same: the Stop is sent, instead of
    /// saying the turn had already finished.
    @Test func aStopWhileTheStreamIsAwayIsSent() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("next", options: SendOptions())
        // The stream drops just as Stop is tapped: its live state is gone, not idle.
        sender.liveProven = { false }
        sender.live = nil
        await sender.stopTurn()
        #expect(await transport.stops == [CloudPromptStopRequest(chatId: "chat", throughEpoch: "0")])
        #expect(sender.stopNote == nil && sender.stop == .idle)
        #expect(sender.queue.stops == [Date(timeIntervalSince1970: 1)])
        #expect(sender.queue.pausedAfterStop && sender.queue.entries.map(\.text) == ["next"])
    }

    /// A message sent while Stop reads the chat's epoch came after the tap, so it means "go on", as one sent while the
    /// Stop saves does: the queue doesn't pause for it, whether the turn was stopped or had already ended.
    @Test(arguments: [false, true]) func aMessageSentWhileStopGetsUnderWayGoesOn(turnEnded: Bool) async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("before", options: SendOptions())
        await transport.holdNextRead()
        let stopping = Task { await sender.stopTurn() }
        try await waitUntil { await transport.heldReads == 1 }
        try await sender.send("after", options: SendOptions())
        if turnEnded { sender.live = nil }
        await transport.releaseReads()
        await stopping.value
        #expect(await transport.stops.count == (turnEnded ? 0 : 1))
        #expect(!sender.queue.pausedAfterStop)
        // Nor does "Already finished" show over the message that went on.
        #expect(sender.stopNote == nil)
        // What waits goes, in order, once the turn is over.
        sender.live = nil
        try await waitUntil { await transport.posts.count == 1 }
        #expect(sender.queue.entries.map(\.text) == ["after"])
    }

    /// After a relaunch, a receipt read can settle a Stop before the Stop's own check answers: "Stopped by you" still
    /// lands where you tapped, not where the app found out.
    @Test func aStopSettledByAReceiptReadKeepsItsTapTime() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let first = sender(transport, journal: journal)
        try await first.send("first", options: SendOptions())
        try await waitUntil { first.queue.delivered != nil }
        // The server takes the Stop, and the app is killed before the answer arrives.
        await transport.holdStops()
        Task { await first.stopTurn() }
        try await waitUntil { await transport.stops.count == 1 }
        first.invalidate()

        let relaunched = sender(transport, journal: journal, now: Date(timeIntervalSince1970: 100))
        await transport.holdNextRead()
        let loading = Task { await relaunched.load() }
        try await waitUntil { await transport.heldReads == 1 }
        await relaunched.receiptsChanged()
        #expect(relaunched.queue.pendingStop == nil && relaunched.queue.delivered == nil)
        await transport.releaseReads()
        await loading.value
        #expect(relaunched.queue.stops == [Date(timeIntervalSince1970: 1)] && relaunched.stop == .idle)
        await transport.releaseStops()
    }

    /// A message on its way at the tap that comes back as never sent is one the Stop covers: it waits for Resume,
    /// as it would have had it still been waiting.
    @Test func aMessageOnItsWayAtTheTapThatComesBackWaitsForResume() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        await transport.answer(.neverLeft)
        await transport.hold()
        try await sender.send("on its way", options: SendOptions())
        try await waitUntil { await transport.posts.count == 1 }
        await transport.holdNextRead()
        let stopping = Task { await sender.stopTurn() }
        try await waitUntil { await transport.heldReads == 1 }
        await transport.release()
        try await waitUntil { sender.queue.entries.first?.state == .waiting }
        await transport.releaseReads()
        await stopping.value
        #expect(sender.queue.pausedAfterStop && sender.queue.entries.map(\.text) == ["on its way"])
        #expect(await transport.posts.count == 1)
    }

    /// With no live states from the stream nothing else says the turn is over: a message sent while the Stop was out
    /// goes once the Stop takes.
    @Test func aMessageSentWhileTheStopWasOutGoesOnceItTakes() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        try await sender.send("first", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        await transport.holdStops()
        let stopping = Task { await sender.stopTurn() }
        try await waitUntil { await transport.stops.count == 1 }
        try await sender.send("after", options: SendOptions())
        await transport.releaseStops()
        await stopping.value
        // An ongoing drain can pick up the post after stopTurn returns, without another user action.
        try await waitUntil { sender.queue.delivered?.text == "after" }
        #expect(await transport.posts.count == 2)
        #expect(sender.queue.entries.isEmpty && sender.queue.delivered?.text == "after" && !sender.queue.pausedAfterStop)
    }

    /// A receipt read can settle a saved Stop while the relaunched app still saves what it loaded: the Stop is checked
    /// all the same, and "Stopped by you" lands where you tapped.
    @Test func aStopSettledWhileTheRelaunchSavesIsStillChecked() async throws {
        let base = GRDBChatCache.inMemory()
        let transport = SendScript(journal: base, key: Self.key)
        let first = sender(transport, journal: base)
        try await first.send("first", options: SendOptions())
        try await waitUntil { first.queue.delivered != nil }
        await transport.holdStops()
        Task { await first.stopTurn() }
        try await waitUntil { await transport.stops.count == 1 }
        first.invalidate()

        let gated = GatedJournal(base)
        let relaunched = sender(transport, journal: gated, now: Date(timeIntervalSince1970: 100))
        await gated.hold()
        let loading = Task { await relaunched.load() }
        try await waitUntil { relaunched.queue.pendingStop != nil }
        let receipts = Task { await relaunched.receiptsChanged() }
        try await waitUntil { relaunched.queue.pendingStop == nil }
        await gated.release()
        await receipts.value
        await loading.value
        #expect(relaunched.queue.stops == [Date(timeIntervalSince1970: 1)] && relaunched.stop == .idle)
        await transport.releaseStops()
    }

    /// A check that fails after a receipt read settled the Stop keeps the tap time for the next one: "Stopped by you"
    /// lands where you tapped, not where the phone got through again.
    @Test func aStopCheckThatFailsAfterAReceiptReadKeepsItsTapTime() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let first = sender(transport, journal: journal)
        try await first.send("first", options: SendOptions())
        try await waitUntil { first.queue.delivered != nil }
        await transport.holdStops()
        Task { await first.stopTurn() }
        try await waitUntil { await transport.stops.count == 1 }
        first.invalidate()

        let relaunched = sender(transport, journal: journal, now: Date(timeIntervalSince1970: 100))
        await transport.holdNextRead()
        let loading = Task { await relaunched.load() }
        try await waitUntil { await transport.heldReads == 1 }
        await relaunched.receiptsChanged()
        #expect(relaunched.queue.pendingStop == nil)
        await transport.failReads(true)
        await transport.releaseReads()
        await loading.value
        #expect(relaunched.stop == .unconfirmed(throughEpoch: "0") && relaunched.queue.stops == nil)
        await transport.failReads(false)
        await relaunched.checkStop()
        #expect(relaunched.queue.stops == [Date(timeIntervalSince1970: 1)] && relaunched.stop == .idle)
        await transport.releaseStops()
    }

    /// A Stop after the turn ended pauses what waits only on this phone, so the pause shows once saved: while it saves
    /// the Stop reads as stopping and the card as queued, and nothing posts.
    @Test func aStopAfterTheTurnEndedShowsThePauseOnceItIsSaved() async throws {
        let journal = GatedJournal(GRDBChatCache.inMemory())
        let transport = SendScript(journal: GRDBChatCache.inMemory(), key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("next", options: SendOptions())
        await transport.holdNextRead()
        let stopping = Task { await sender.stopTurn() }
        try await waitUntil { await transport.heldReads == 1 }
        sender.live = nil
        await journal.hold()
        await transport.releaseReads()
        try await waitUntil { await journal.heldSaves == 1 }
        #expect(sender.stop == .stopping && !sender.queue.pausedAfterStop && sender.stopNote == nil)
        #expect(sender.card(inChat: false) == .queued(count: 1))
        await journal.release()
        await stopping.value
        #expect(sender.stop == .idle && sender.queue.pausedAfterStop && sender.stopNote == .alreadyFinished)
        #expect(try await journal.sendQueue(Self.key).pausedAfterStop)
        #expect(await transport.posts.isEmpty)
    }

    @Test func aStopTheServerTookBeforeTheAppClosedKeepsTheQueuePausedAfterRelaunch() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let first = sender(transport, journal: journal)
        try await first.send("first", options: SendOptions())
        try await waitUntil { first.queue.delivered != nil }
        try await first.send("second", options: SendOptions())
        // The server takes the Stop, and the app is killed before the answer arrives.
        await transport.holdStops()
        Task { await first.stopTurn() }
        try await waitUntil { await transport.stops.count == 1 }
        #expect(await transport.stopSaved == ["0"])
        first.invalidate()

        let relaunched = sender(transport, journal: journal)
        await relaunched.load()
        await relaunched.drain()
        #expect(await transport.posts.count == 1)
        #expect(await transport.stops.count == 1)
        #expect(relaunched.queue.pausedAfterStop && relaunched.queue.delivered == nil && relaunched.stop == .idle)
        #expect(relaunched.queue.entries.map(\.text) == ["second"])

        await relaunched.resume()
        try await waitUntil { await transport.posts.count == 2 }
        await transport.releaseStops()
    }

    @Test func aStopThatNeverArrivedPausesTheQueueWithoutStoppingAgain() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let first = sender(transport, journal: journal)
        try await first.send("first", options: SendOptions())
        try await waitUntil { first.queue.delivered != nil }
        try await first.send("second", options: SendOptions())
        await transport.loseStops()
        await first.stopTurn()
        #expect(first.stop == .unconfirmed(throughEpoch: "0"))
        await first.drain()
        #expect(await transport.posts.count == 1)
        first.invalidate()

        // Offline after the relaunch: the Stop stays unsettled and nothing is posted.
        await transport.failReads(true)
        let relaunched = sender(transport, journal: journal)
        await relaunched.load()
        await relaunched.drain()
        #expect(relaunched.stop == .unconfirmed(throughEpoch: "0"))
        #expect(await transport.posts.count == 1)

        // Back online, a read shows the turn was never stopped. A newer turn may be running, so nothing stops again.
        await transport.failReads(false)
        await relaunched.connectivityReturned()
        #expect(relaunched.stop == .idle && relaunched.queue.pausedAfterStop)
        #expect(await transport.stopAttempts == 1)
        #expect(await transport.posts.count == 1)
    }

    @Test func aStopFromAnotherDeviceHoldsTheQueueUntilResume() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        try await sender.send("first", options: SendOptions())
        try await waitUntil { sender.queue.delivered != nil }
        try await sender.send("second", options: SendOptions())
        await transport.stopElsewhere()
        await sender.receiptsChanged()
        #expect(sender.queue.delivered == nil && sender.queue.pausedAfterStop)
        #expect(await transport.posts.count == 1)
        await sender.resume()
        try await waitUntil { await transport.posts.count == 2 }
    }

    @Test func aStopOfAnotherDevicesTurnHoldsWhatThisPhoneQueuedBehindIt() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        sender.live = .working
        try await sender.send("after the Mac's turn", options: SendOptions())
        sender.live = .stopping
        sender.live = nil
        await sender.drain()
        #expect(sender.queue.pausedAfterStop)
        #expect(await transport.posts.isEmpty)
        try await waitUntil { (try? await journal.sendQueue(Self.key).pausedAfterStop) == true }
        await sender.resume()
        try await waitUntil { await transport.posts.count == 1 }
    }

    @Test func rapidTapsWhileTheMessageSavesQueueItOnce() async throws {
        let journal = GatedJournal(GRDBChatCache.inMemory())
        let transport = SendScript(journal: GRDBChatCache.inMemory(), key: Self.key)
        let sender = sender(transport, journal: journal)
        await journal.hold()
        let tap = Task { try await sender.send("Run the tests", options: SendOptions()) }
        try await waitUntil { sender.submitting }
        await #expect(throws: SendError.inProgress) { try await sender.send("Run the tests", options: SendOptions()) }
        await journal.release()
        try await tap.value
        #expect(!sender.submitting)
        try await waitUntil { await transport.posts.count == 1 }
        // A message sent on purpose after the first was saved is its own message.
        try await sender.send("Run the tests", options: SendOptions())
        #expect(sender.queue.entries.count + (sender.queue.delivered == nil ? 0 : 1) == 2)
    }

    @Test func aMessageThatCouldNotBeSavedIsNotQueuedAndCanBeSentAgain() async throws {
        let journal = GatedJournal(GRDBChatCache.inMemory())
        let transport = SendScript(journal: GRDBChatCache.inMemory(), key: Self.key)
        let sender = sender(transport, journal: journal)
        await sender.load()
        await journal.fail(true)
        await #expect(throws: SendError.notSaved) { try await sender.send("hello", options: SendOptions()) }
        #expect(sender.queue.isEmpty && !sender.submitting)
        #expect(await transport.posts.isEmpty)
        await journal.fail(false)
        try await sender.send("hello", options: SendOptions())
        try await waitUntil { await transport.posts.count == 1 }
    }

    @Test func aMessageThatCouldNotBeSavedKeepsWhatChangedWhileItSaved() async throws {
        let journal = GatedJournal(GRDBChatCache.inMemory())
        let transport = SendScript(journal: GRDBChatCache.inMemory(), key: Self.key)
        let sender = sender(transport, journal: journal)
        await sender.load()
        await journal.hold()
        await journal.failNext()
        let tap = Task { try await sender.send("hello", options: SendOptions()) }
        try await waitUntil { !sender.queue.entries.isEmpty }
        // Another device's Stop shows on the stream while the message saves.
        sender.live = .stopping
        await journal.release()
        await #expect(throws: SendError.notSaved) { try await tap.value }
        #expect(sender.queue.entries.isEmpty && sender.queue.pausedAfterStop)
        // The Stop's own save held the message; the queue is saved again without it.
        try await waitUntil { (try? await journal.sendQueue(Self.key))?.entries.isEmpty == true }
        #expect(await transport.posts.isEmpty)
    }

    @Test func aPhotoIsSavedWithTheMessageAndEditPutsItBack() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.answer(.neverLeft)
        let sender = sender(transport, journal: journal)
        let photo = PromptAttachment(id: "p", name: "IMG_0412.jpg", content: .image(Data([1, 2, 3]), mimeType: "image/jpeg"))
        try await sender.send("", attachments: [photo], options: SendOptions())
        try await waitUntil { await transport.posts.count == 1 }
        let prompt = try JSONDecoder().decode(CloudPromptRequest.self, from: try #require(await transport.posts.first).body)
        #expect(prompt.bubble?.attachments?.map(\.name) == ["IMG_0412.jpg"])
        guard case .image(let data, "image/jpeg", nil, nil)? = prompt.prompt.last else { Issue.record("Expected an image"); return }
        #expect(data == Data([1, 2, 3]).base64EncodedString())
        try await waitUntil { sender.queue.entries.first?.state == .waiting }
        let saved = try await journal.sendQueue(Self.key)
        #expect(saved.entries.first?.attachments == ["IMG_0412.jpg"])
        let id = try #require(sender.queue.entries.first?.id)
        let back = try #require(await sender.remove(id))
        #expect(back.text.isEmpty && back.attachments.map(\.content) == [photo.content])
    }

    @Test func editPutsNothingBackOnceAccessHasEnded() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        await transport.answer(.neverLeft)
        let sender = sender(transport, journal: journal)
        let photo = PromptAttachment(id: "p", name: "IMG_0412.jpg", content: .image(Data([1, 2, 3]), mimeType: "image/jpeg"))
        try await sender.send("Look", attachments: [photo], options: SendOptions())
        try await waitUntil { sender.queue.entries.first?.state == .waiting }
        let id = try #require(sender.queue.entries.first?.id)
        sender.invalidate()
        #expect(await sender.remove(id) == nil)
    }

    @Test func aMessageOverTheServersLimitIsRefusedBeforeItIsSaved() async throws {
        let journal = GRDBChatCache.inMemory()
        let transport = SendScript(journal: journal, key: Self.key)
        let sender = sender(transport, journal: journal)
        let huge = PromptAttachment(id: "h", name: "huge.png",
                                    content: .image(Data(count: PromptAttachment.maxRequestBytes), mimeType: "image/png"))
        await #expect(throws: SendError.tooLarge) { try await sender.send("Look", attachments: [huge], options: SendOptions()) }
        #expect(sender.queue.isEmpty && !sender.submitting)
        #expect(try await journal.sendQueue(Self.key).isEmpty)
        #expect(await transport.posts.isEmpty)
    }

    private func waitUntil(_ condition: @MainActor () async -> Bool) async throws {
        for _ in 0..<200 {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("Timed out")
    }
}

private actor SendScript: ShellTransport {
    struct Post { let body: Data; let savedID: String; let savedState: QueuedSend.State? }
    private let journal: GRDBChatCache
    private let key: ChatCacheKey
    private(set) var posts: [Post] = []
    private(set) var stops: [CloudPromptStopRequest] = []
    /// What the phone had saved as its pending Stop when each Stop arrived.
    private(set) var stopSaved: [String?] = []
    private(set) var stopAttempts = 0
    private(set) var listReads = 0
    private var stopCount: String?
    func stopsAt(_ count: String) { stopCount = count }
    private var otherStops = 0
    private var readsFail = false
    private var readsRefused: (any Error)?
    /// The server answers each chat read with this.
    func refuseReads(_ refusal: (any Error)?) { readsRefused = refusal }
    private var stopResult: String?
    private(set) var attempts: [CloudPromptStopRequest] = []
    func stopReply(_ result: String) { stopResult = result }
    private var stopsLost = false
    private var stopsHeld = false
    private var heldStop: CheckedContinuation<Void, Never>?
    private var receipts: [CloudPromptReceipt] = []
    private var next: CloudSendOutcome?
    private var saveLost = false
    private var held: CheckedContinuation<Void, Never>?
    private var holding = false
    private var readsToHold = 0
    private var readsWaiting: [CheckedContinuation<Void, Never>] = []
    /// Chat reads waiting to be released.
    var heldReads: Int { readsWaiting.count }

    init(journal: GRDBChatCache, key: ChatCacheKey) {
        self.journal = journal
        self.key = key
    }

    func answer(_ outcome: CloudSendOutcome?, butSave: Bool = false) {
        next = outcome
        saveLost = butSave
    }

    func hold() { holding = true }
    func release() { held?.resume(); held = nil }
    /// The server takes each Stop but its answer never comes back.
    func holdStops() { stopsHeld = true }
    func releaseStops() { heldStop?.resume(); heldStop = nil }
    /// Stops never reach the server.
    func loseStops() { stopsLost = true }
    func failReads(_ failing: Bool) { readsFail = failing }
    /// The next chat read waits until released, then answers from the chat as it is by then, or fails if reads fail by then.
    func holdNextRead() { readsToHold += 1 }
    func releaseReads() {
        for read in readsWaiting { read.resume() }
        readsWaiting = []
    }
    /// Another device stops the chat's turn.
    func stopElsewhere() { otherStops += 1 }
    private var epoch: String { String(stops.count + otherStops) }

    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        let saved = try? await journal.sendQueue(key)
        let prompt = try? JSONDecoder().decode(CloudPromptRequest.self, from: body)
        let id = prompt?.userMessageId ?? ""
        posts.append(Post(body: body, savedID: id, savedState: saved?.entries.first { $0.id == id }?.state))
        if let stopCount, let fields = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
           let expected = fields["expectedStopCount"] as? String, expected != stopCount {
            return .refused("workspace_stopped")
        }
        if holding { await withCheckedContinuation { held = $0 } }
        let receipt = try! JSONDecoder().decode(CloudPromptReceipt.self, from: JSONSerialization.data(withJSONObject: [
            "workspaceId": key.workspace.workspaceID, "chatId": key.chatID, "userMessageId": id,
            "sequence": String(receipts.count + 1), "epoch": epoch, "acceptedAt": "2026-01-01T00:00:00.000Z",
            "workspaceState": "running",
        ]))
        if let next {
            if saveLost { receipts.append(receipt) }
            return next
        }
        receipts.append(receipt)
        return .accepted(receipt)
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        if readsFail { throw URLError(.notConnectedToInternet) }
        if let readsRefused { throw readsRefused }
        listReads += 1
        if readsToHold > 0 {
            readsToHold -= 1
            await withCheckedContinuation { readsWaiting.append($0) }
            // The network can go while a read waits.
            if readsFail { throw URLError(.notConnectedToInternet) }
        }
        let after = Int(query.after) ?? 0
        let items = try receipts.filter { (Int($0.sequence) ?? 0) > after }.prefix(query.limit).map { receipt in
            let stopped = receipt.epoch != epoch
            let finished = !attempts.isEmpty && (stopResult == "finished" || stopResult == "joined" && receipt.sequence == "2")
            return ["receipt": try JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt)),
                    "state": stopped ? "cancelled" : finished ? "completed" : "queued", "payload": NSNull(), "cancelRequested": stopped] as [String: Any]
        }
        var page: [String: Any] = ["epoch": epoch, "items": items, "nextAfter": NSNull(), "queueRevision": 1]
        page["stopCount"] = stopCount
        return try JSONDecoder().decode(CloudPromptListResponse.self, from: JSONSerialization.data(withJSONObject: page))
    }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        stopAttempts += 1
        attempts.append(stop)
        if let result = stopResult, attempts.count == 1 {
            if result == "lost" { throw URLError(.timedOut) }
            if result == "newer_turn" || result == "already_finished" {
                let reply = #"{"chatId":"chat","epoch":"0","result":"\#(result)"}"#
                return stop.outcome(for: try JSONDecoder().decode(CloudPromptStopReply.self, from: Data(reply.utf8)))
            }
            if result == "newer" {
                var next = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(receipts[0]))
                next["sequence"] = "2"
                next["userMessageId"] = "other"
                receipts.append(try JSONDecoder().decode(CloudPromptReceipt.self, from: JSONEncoder().encode(next)))
            }
            throw CloudRefusal(status: 400, code: "invalid_request")
        }
        if stopsLost { throw URLError(.timedOut) }
        stopSaved.append(try? await journal.sendQueue(key).pendingStop)
        stops.append(stop)
        if stopsHeld { await withCheckedContinuation { heldStop = $0 } }
        return .epochAdvanced
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? { nil }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) throws -> CloudHistoryReply<TranscriptRange> {
        throw ShellError.missingFixture
    }
    func since(_ key: ChatCacheKey, revision: Int) throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        throw ShellError.missingFixture
    }
    func detail(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { throw ShellError.missingFixture }
    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing { throw ShellError.missingFixture }
    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse { throw ShellError.missingFixture }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse {
        throw ShellError.missingFixture
    }
    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        throw ShellError.missingFixture
    }
}

/// A journal whose saves can be held or made to fail, like a slow or full disk.
private actor GatedJournal: SendJournal {
    private let base: any SendJournal
    private var holding = false
    private var failing = false
    private var failingOnce = false
    private var holdingSending = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(_ base: any SendJournal) { self.base = base }

    /// Saves waiting to be released.
    var heldSaves: Int { waiting.count }
    func hold() { holding = true }
    func release() {
        holding = false
        holdingSending = false
        for saver in waiting { saver.resume() }
        waiting = []
    }
    func fail(_ on: Bool) { failing = on }
    /// Only the next save fails.
    func failNext() { failingOnce = true }
    /// Hold only saves of a queue with a message being posted.
    func holdWhileSending() { holdingSending = true }

    func sendQueue(_ chat: ChatCacheKey) async throws -> ChatSendQueue { try await base.sendQueue(chat) }
    func save(_ queue: ChatSendQueue, for chat: ChatCacheKey) async throws {
        if holding || (holdingSending && queue.entries.contains { $0.state == .sending }) {
            await withCheckedContinuation { waiting.append($0) }
        }
        if failingOnce {
            failingOnce = false
            throw CocoaError(.fileWriteOutOfSpace)
        }
        if failing { throw CocoaError(.fileWriteOutOfSpace) }
        try await base.save(queue, for: chat)
    }
    func chatsWithSends(_ account: ChatCacheKey.Account) async throws -> [ChatCacheKey] {
        try await base.chatsWithSends(account)
    }
}
