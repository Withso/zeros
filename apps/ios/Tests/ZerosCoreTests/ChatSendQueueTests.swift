import Foundation
import Testing
@testable import ZerosCore

struct ChatSendQueueTests {
    private let now = Date(timeIntervalSince1970: 1_790_000_000)

    private func send(_ id: String, _ text: String = "hello") throws -> QueuedSend {
        let request = CloudPromptRequest(chatId: "chat", userMessageId: id, agentId: .claude,
                                         prompt: [.text(text: text, annotations: nil)], startedAt: 1_790_000_000_000)
        return QueuedSend(try CloudPendingSend(request), id: id, text: text, createdAt: now)
    }

    private func receipt(_ id: String, epoch: String = "3", state: String = "running") throws -> CloudPromptReceipt {
        try JSONDecoder().decode(CloudPromptReceipt.self, from: Data("""
        {"workspaceId":"00000000-0000-4000-8000-000000000001","chatId":"chat","userMessageId":"\(id)","sequence":"7",
         "epoch":"\(epoch)","acceptedAt":"2026-12-12T10:00:00.000Z","workspaceState":"\(state)"}
        """.utf8))
    }

    private func status(_ id: String, _ state: String) throws -> CloudPromptStatus {
        let receipt = String(decoding: try JSONEncoder().encode(receipt(id)), as: UTF8.self)
        return try JSONDecoder().decode(CloudPromptStatus.self, from: Data("""
        {"receipt":\(receipt),"state":"\(state)","payload":null,"cancelRequested":false}
        """.utf8))
    }

    @Test func messagesGoOneAtATimeAndWaitForTheTurnTheyStarted() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.enqueue(try send("b"))
        #expect(queue.next(busy: true) == nil)
        let first = try #require(queue.next(busy: false))
        #expect(first.id == "a")
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        #expect(queue.next(busy: false) == nil)
        queue.begin("b")
        #expect(queue.entries.last?.state == .waiting)

        queue.settle("a", .accepted(try receipt("a")), at: now)
        #expect(queue.entries.map(\.id) == ["b"])
        #expect(queue.delivered?.id == "a")
        // The stream can report idle before the delivered turn has even started.
        #expect(queue.next(busy: false) == nil)

        queue.observe(try status("a", "accepted"))
        #expect(queue.next(busy: false) == nil)
        queue.observe(try status("a", "completed"))
        #expect(queue.next(busy: false)?.id == "b")
    }

    private func changed(_ id: String, _ reset: String = "reset-1", at date: Date? = nil) throws -> QueuedSend {
        let request = CloudPromptRequest(chatId: "chat", userMessageId: id, agentId: .claude,
                                         prompt: [.text(text: "again", annotations: nil)], startedAt: 1_790_000_000_000)
        return QueuedSend(try CloudPendingSend(request), id: id, text: "again", createdAt: date ?? now,
                          replaced: .init(message: "old", reset: reset))
    }

    @Test func aChangedMessageKeepsWhatItReplacedUntilTheChatGoesOn() throws {
        let replaced = QueuedSend.Replaced(message: "old", reset: "reset-1")
        var queue = ChatSendQueue()
        queue.enqueue(try changed("a"), first: true)
        #expect(queue.replaced == replaced && !queue.replacementFailed)
        queue.begin("a")
        queue.settle("a", .refused("http_422"), at: now)
        let saved = try JSONDecoder().decode(ChatSendQueue.self, from: JSONEncoder().encode(queue))
        #expect(saved == queue && saved.replaced == replaced && saved.replacementFailed)

        // The server takes it at the second try, and it never runs: it is back with what it replaced.
        queue.retry("a")
        #expect(!queue.replacementFailed)
        queue.begin("a")
        queue.settle("a", .accepted(try receipt("a")), at: now)
        #expect(queue.entries.isEmpty && queue.replaced == replaced && !queue.replacementFailed)
        queue.observe(try status("a", "failed"))
        #expect(queue.entries.first?.reason == ChatSendQueue.notDelivered && queue.replaced == replaced && queue.replacementFailed)

        // Another message ran meanwhile.
        queue.enqueue(try send("b"))
        #expect(queue.replaced == replaced)
        let later = now.addingTimeInterval(5)
        _ = queue.remove("a").map { queue.putBack($0, at: 1) }
        queue.begin("b")
        queue.settle("b", .accepted(try receipt("b")), at: later)
        queue.observe(try status("b", "completed"), at: later)
        #expect(queue.replaced == nil && queue.entries.map(\.id) == ["a"])
    }

    @Test func theTurnStoppedForAChangeDoesntCountAsGoingOn() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("before"))
        queue.begin("before")
        queue.settle("before", .accepted(try receipt("before")), at: now)
        queue.agentBegan()
        queue.enqueue(try changed("a", at: now.addingTimeInterval(5)), first: true)
        queue.observe(try status("before", "cancelled"), at: now.addingTimeInterval(6))
        #expect(queue.replaced?.reset == "reset-1")
        // A second cut puts an end to what the first one could bring back.
        queue.enqueue(try changed("b", "reset-2"), first: true)
        #expect(queue.entries.compactMap(\.replaced?.reset) == ["reset-2"])
    }

    @Test func aRetryPostsTheSameBytesUnderTheSameID() throws {
        var queue = ChatSendQueue()
        let original = try send("a")
        queue.enqueue(original)
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        queue.settle("a", .refused("prompt_outbox_full"), at: now)
        #expect(queue.entries.first?.state == .notSent)
        #expect(queue.entries.first?.reason == "prompt_outbox_full")
        #expect(queue.next(busy: false) == nil)
        queue.retry("a")
        let again = try #require(queue.next(busy: false))
        #expect(again.id == original.id && again.body == original.body)
    }

    @Test func aLostAnswerIsNeverReplayedUntilAReadSettlesIt() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.enqueue(try send("b"))
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        queue.settle("a", .lost, at: now)
        #expect(queue.entries.first?.state == .unconfirmed)
        #expect(queue.next(busy: false) == nil)
        #expect(queue.remove("a") == nil)
        queue.retry("a")
        #expect(queue.entries.first?.state == .unconfirmed)

        var found = queue
        found.confirm("a", receipt: try receipt("a"), at: now)
        #expect(found.delivered?.id == "a" && found.entries.map(\.id) == ["b"])

        queue.confirm("a", receipt: nil, at: now)
        #expect(queue.entries.first?.state == .notSent && queue.entries.first?.reason == "not_received")
        #expect(queue.remove("a")?.id == "a")
        #expect(queue.next(busy: false)?.id == "b")
    }

    @Test func aRequestThatNeverLeftWaitsAndStaysEditable() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        queue.settle("a", .neverLeft, at: now)
        #expect(queue.entries.first?.state == .waiting && queue.entries.first?.editable == true)
        #expect(queue.next(busy: false)?.id == "a")
    }

    @Test(arguments: [true, false])
    func stopCoversAnUploadOnEitherSideOfTheStopReply(finishesFirst: Bool) throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("earlier"))
        let upload = WaitingUpload(target: .message, text: ComposerText("photo"), items: [], agent: .claude,
                                   model: nil, effort: nil, permissionMode: nil, preamble: nil)
        queue.upload = upload
        queue.requestStop(through: "3", at: now)
        #expect(queue.stopFence?.contains(upload.id) == true)
        if !finishesFirst { queue.stopped(through: "3") }
        var next = try JSONDecoder().decode(ChatSendQueue.self, from: JSONEncoder().encode(queue))
        next.restored()
        next.enqueue(try send(upload.id, "photo"))
        #expect(next.upload == nil)
        if finishesFirst { next.settleStop(epoch: "4") }
        #expect(next.pausedAfterStop && next.next(busy: false) == nil)
        #expect(next.entries.map(\.text) == ["hello", "photo"])
        next.resume()
        #expect(next.next(busy: false)?.id == "earlier")
    }

    @Test func resumeOrANewTapCanStillRestartTheQueue() throws {
        let upload = WaitingUpload(target: .message, text: ComposerText("photo"), items: [], agent: .claude,
                                   model: nil, effort: nil, permissionMode: nil, preamble: nil)
        var queue = ChatSendQueue()
        queue.enqueue(try send("earlier"))
        queue.upload = upload
        queue.stopSeen()
        queue.resume()
        queue.enqueue(try send(upload.id))
        #expect(!queue.pausedAfterStop)
        var later = ChatSendQueue()
        later.enqueue(try send("earlier"))
        later.stopped(through: "3")
        later.upload = upload
        later.enqueue(try send(upload.id))
        #expect(!later.pausedAfterStop)
    }

    @Test func stopKeepsTheQueueUntilResumeOrANewSend() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        queue.settle("a", .accepted(try receipt("a", epoch: "3")), at: now)
        queue.enqueue(try send("b"))
        queue.stopped(through: "3")
        #expect(queue.delivered == nil && queue.pausedAfterStop)
        #expect(queue.next(busy: false) == nil)
        queue.resume()
        #expect(queue.next(busy: false)?.id == "b")

        queue.stopped(through: "3")
        queue.enqueue(try send("c"))
        #expect(!queue.pausedAfterStop && queue.next(busy: false)?.id == "b")
    }

    @Test func aStopForAnOlderEpochDoesNotForgetANewerTurn() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        queue.settle("a", .accepted(try receipt("a", epoch: "4")), at: now)
        queue.stopped(through: "3")
        #expect(queue.delivered?.id == "a")
        // Nothing waits, so Stop has no queue to pause.
        #expect(!queue.pausedAfterStop)
    }

    @Test func aNewerEpochEndsTheDeliveredTurnWithoutResumingAPausedQueue() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        queue.settle("a", .accepted(try receipt("a", epoch: "3")), at: now)
        queue.enqueue(try send("b"))
        queue.stopped(through: "2")
        #expect(queue.pausedAfterStop && queue.delivered != nil)
        queue.observe(epoch: "3")
        #expect(queue.delivered != nil)
        queue.observe(epoch: "4")
        #expect(queue.delivered == nil && queue.pausedAfterStop)
    }

    @Test func aStopIsSavedBeforeItLeavesAndHoldsTheQueueUntilAReadSettlesIt() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        queue.settle("a", .accepted(try receipt("a", epoch: "3")), at: now)
        queue.enqueue(try send("b"))
        queue.requestStop(through: "3")
        // The app may close now: the saved queue still knows a Stop is out.
        var saved = try JSONDecoder().decode(ChatSendQueue.self, from: JSONEncoder().encode(queue))
        #expect(saved.pendingStop == "3" && !saved.isEmpty)
        saved.observe(epoch: "4")
        #expect(saved.next(busy: false) == nil)
        // The read shows the Stop took: the turn is over and what waits stays for Resume.
        saved.settleStop(epoch: "4")
        #expect(saved.pendingStop == nil && saved.delivered == nil && saved.pausedAfterStop)
        #expect(saved.next(busy: false) == nil)
        saved.resume()
        #expect(saved.next(busy: false)?.id == "b")
    }

    /// The answer to a Stop can come only after a relaunch: the tap time is saved with it, for "Stopped by you".
    @Test func aStopKeepsWhenYouTappedItUntilItSettles() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        queue.settle("a", .accepted(try receipt("a", epoch: "3")), at: now)
        queue.requestStop(through: "3", at: now)
        var saved = try JSONDecoder().decode(ChatSendQueue.self, from: JSONEncoder().encode(queue))
        #expect(saved.pendingStopAt == now)
        saved.settleStop(epoch: "4")
        #expect(saved.pendingStop == nil && saved.pendingStopAt == nil)
        queue.withdrawStop(through: "3")
        #expect(queue.pendingStopAt == nil)
        // A queue saved before the time was kept still reads, without one.
        var older = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ChatSendQueue())) as? [String: Any] ?? [:]
        older["pendingStop"] = "3"
        older.removeValue(forKey: "pendingStopAt")
        let read = try JSONDecoder().decode(ChatSendQueue.self, from: JSONSerialization.data(withJSONObject: older))
        #expect(read.pendingStop == "3" && read.pendingStopAt == nil)
    }

    @Test func aStopTheServerNeverTookPausesTheQueueAndIsNotSentAgain() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        queue.settle("a", .accepted(try receipt("a", epoch: "3")), at: now)
        queue.enqueue(try send("b"))
        queue.requestStop(through: "3")
        queue.settleStop(epoch: "3")
        // The turn may still run, or a newer one may have started: nothing stops it again on its own.
        #expect(queue.pendingStop == nil && queue.delivered?.id == "a" && queue.pausedAfterStop)
        #expect(queue.next(busy: false) == nil)
    }

    @Test func aStopFromAnotherDeviceHoldsWhatWaitsBehindTheTurn() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        queue.settle("a", .accepted(try receipt("a", epoch: "3")), at: now)
        queue.enqueue(try send("b"))
        queue.observe(epoch: "4")
        #expect(queue.delivered == nil && queue.pausedAfterStop && queue.next(busy: false) == nil)
    }

    @Test func aStopSeenOnTheStreamHoldsWhatWaitsBehindAnotherDevicesTurn() throws {
        var queue = ChatSendQueue()
        queue.stopSeen()
        #expect(!queue.pausedAfterStop)
        queue.enqueue(try send("a"))
        queue.stopSeen()
        #expect(queue.pausedAfterStop && queue.next(busy: false) == nil)
    }

    private func steered(_ entry: QueuedSend) throws -> Data {
        try CloudPendingSend(JSONDecoder().decode(CloudPromptRequest.self, from: entry.body).steering).body
    }

    @Test func sendNowGoesAheadOfTheQueueAndJoinsTheRunningTurn() throws {
        var queue = ChatSendQueue()
        for id in ["a", "b", "c"] { queue.enqueue(try send(id)) }
        queue.begin("a")
        queue.settle("a", .accepted(try receipt("a")), at: now)
        #expect(queue.next(busy: true) == nil)

        let c = try #require(queue.entries.last)
        let steering = queue.sendNow("c", body: try steered(c))
        #expect(steering)
        let next = try #require(queue.next(busy: true))
        #expect(next.id == "c" && next.steer)
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: next.body).mode == .steer)
        let began = queue.begin("c")
        #expect(began)
        #expect(queue.entries.map(\.state) == [.waiting, .sending])
        // Only one post at a time: b still waits for the turn.
        #expect(queue.next(busy: true) == nil)

        queue.settle("c", .accepted(try receipt("c")), at: now)
        #expect(queue.entries.map(\.id) == ["b"])
        // The turn it joined still holds the queue, even once the steer itself completes.
        #expect(queue.delivered?.id == "a")
        queue.observe(try status("c", "completed"))
        #expect(queue.next(busy: false) == nil)
        queue.observe(try status("a", "completed"))
        #expect(queue.next(busy: false)?.id == "b")
    }

    @Test func aStopHoldsASendNowThatHasNotGoneAndSendsItPlainAfterResume() throws {
        var queue = ChatSendQueue()
        for id in ["a", "b", "c"] { queue.enqueue(try send(id)) }
        let queued = queue.entries
        let b = queued[1], c = queued[2]
        let steeringB = queue.sendNow("b", body: try steered(b))
        #expect(steeringB)
        queue.begin("b")
        // The post never arrived, so it waits again.
        queue.settle("b", .neverLeft, at: now)
        #expect(queue.next(busy: true)?.id == "b")

        queue.requestStop(through: "3")
        let steeringC = queue.sendNow("c", body: try steered(c))
        #expect(steeringC)
        #expect(queue.next(busy: true) == nil)
        queue.stopped(through: "3")
        #expect(queue.pausedAfterStop && queue.entries.allSatisfy { !$0.steer })
        #expect(queue.entries.map(\.body) == queued.map(\.body))
        #expect(queue.next(busy: false) == nil)
        queue.resume()
        #expect(queue.next(busy: false)?.id == "a")
    }

    @Test func aSendNowAStopOvertookOnItsWayIsHeldOnceItIsKnownNotToHaveArrived() throws {
        var queue = ChatSendQueue()
        for id in ["a", "b"] { queue.enqueue(try send(id)) }
        let queued = queue.entries
        for entry in queued { _ = queue.sendNow(entry.id, body: try steered(entry)) }
        let steeredA = try #require(queue.entries.first).body
        queue.begin("a")
        queue.begin("b")
        queue.stopped(through: "3")
        #expect(!queue.pausedAfterStop && queue.entries.allSatisfy { !$0.steer })
        // While either may have arrived, it keeps the bytes it was sent with.
        #expect(queue.entries[0].body == steeredA)

        queue.settle("a", .neverLeft, at: now)
        #expect(queue.entries[0].body == queued[0].body && queue.pausedAfterStop)
        #expect(queue.next(busy: false) == nil)

        queue.settle("b", .lost, at: now)
        #expect(queue.entries[1].body != queued[1].body)
        queue.confirm("b", receipt: nil, at: now)
        #expect(queue.entries[1].body == queued[1].body && queue.entries[1].state == .notSent)
    }

    @Test func aStopSeenOnTheStreamAlsoHoldsASendNow() throws {
        var queue = ChatSendQueue()
        for id in ["a", "b"] { queue.enqueue(try send(id)) }
        let b = try #require(queue.entries.last)
        _ = queue.sendNow("b", body: try steered(b))
        queue.stopSeen()
        #expect(queue.pausedAfterStop && queue.next(busy: true) == nil && queue.entries.last?.body == b.body)
    }

    @Test func aFailedSaveUndoesOnlyItsOwnSendNow() throws {
        var queue = ChatSendQueue()
        for id in ["a", "b"] { queue.enqueue(try send(id)) }
        let b = try #require(queue.entries.last)
        _ = queue.sendNow("b", body: try steered(b))
        queue.enqueue(try send("c"))
        queue.undoSendNow("b")
        #expect(queue.entries.map(\.id) == ["a", "b", "c"] && queue.entries[1].body == b.body && !queue.entries[1].steer)
        // Once it is on its way, nothing is undone.
        _ = queue.sendNow("b", body: try steered(b))
        queue.begin("b")
        queue.undoSendNow("b")
        #expect(queue.entries[1].steer && queue.entries[1].state == .sending)
    }

    @Test func onlyAMessageThatNeverLeftCanBeSentNow() throws {
        var queue = ChatSendQueue()
        for id in ["a", "b"] { queue.enqueue(try send(id)) }
        let a = try #require(queue.entries.first)
        queue.begin("a")
        let posted = queue.sendNow("a", body: try steered(a)), missing = queue.sendNow("missing", body: Data())
        #expect(!posted && !missing)
        #expect(queue.entries.first?.body == a.body && queue.entries.allSatisfy { !$0.steer })
        // A post that may have arrived keeps the bytes it was sent with: it can't become a Send now.
        queue.settle("a", .lost, at: now)
        let unconfirmed = queue.sendNow("a", body: try steered(a))
        #expect(!unconfirmed)
    }

    @Test func steeringChangesOnlyTheMode() throws {
        let request = CloudPromptRequest(chatId: "chat", userMessageId: "a", agentId: .codex, model: "gpt-5", effort: "high",
                                         permissionMode: .plan, prompt: [.text(text: "hi", annotations: nil)],
                                         startedAt: 1_790_000_000_000)
        func json(_ value: CloudPromptRequest) throws -> [String: Any] {
            try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
        }
        var steer = try json(request.steering)
        #expect(steer.removeValue(forKey: "mode") as? String == "steer")
        #expect(NSDictionary(dictionary: steer) == NSDictionary(dictionary: try json(request)))
    }

    @Test func aQueueSavedBeforeStopsWereSavedStillOpens() throws {
        let old = Data(#"{"entries":[],"pausedAfterStop":true}"#.utf8)
        let queue = try JSONDecoder().decode(ChatSendQueue.self, from: old)
        #expect(queue.pendingStop == nil && queue.pausedAfterStop)
    }

    @Test func stopsFromThisPhoneAreKeptWithTheQueueNewestLast() throws {
        var queue = ChatSendQueue()
        #expect(try JSONDecoder().decode(ChatSendQueue.self, from: Data(#"{"entries":[],"pausedAfterStop":false}"#.utf8))
            .stops == nil)
        for offset in 0..<(ChatSendQueue.keptStops + 2) { queue.markStopped(at: now.addingTimeInterval(Double(offset))) }
        let stops = try #require(queue.stops)
        #expect(stops.count == ChatSendQueue.keptStops)
        #expect(stops.last == now.addingTimeInterval(Double(ChatSendQueue.keptStops + 1)))
        // A mark alone isn't something to send: the queue still reads as empty.
        #expect(queue.isEmpty)
        #expect(try JSONDecoder().decode(ChatSendQueue.self, from: JSONEncoder().encode(queue)).stops == stops)
    }

    @Test func aMessageSavedBeforeAttachmentsStillOpens() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        var json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(queue)) as? [String: Any])
        var entries = try #require(json["entries"] as? [[String: Any]])
        #expect(entries[0]["attachments"] != nil && entries[0]["steer"] != nil)
        entries[0]["attachments"] = nil
        entries[0]["steer"] = nil
        json["entries"] = entries
        let restored = try JSONDecoder().decode(ChatSendQueue.self, from: JSONSerialization.data(withJSONObject: json))
        #expect(restored.entries.map(\.id) == ["a"] && restored.entries[0].attachments.isEmpty && !restored.entries[0].steer)
    }

    @Test func aRelaunchTurnsAnUnansweredPostIntoAQuestion() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        let saved = try JSONEncoder().encode(queue)
        var restored = try JSONDecoder().decode(ChatSendQueue.self, from: saved)
        restored.restored()
        #expect(restored.entries.first?.state == .unconfirmed)
        #expect(restored.next(busy: false) == nil)
    }

    @Test func onlyWaitingMessagesMoveAndNothingJumpsAPostedOne() throws {
        var queue = ChatSendQueue()
        for id in ["a", "b", "c"] { queue.enqueue(try send(id)) }
        queue.moveToTop("c")
        #expect(queue.entries.map(\.id) == ["c", "a", "b"])
        queue.begin("c")
        #expect(queue.entries.first?.state == .sending)
        queue.moveToTop("b")
        #expect(queue.entries.map(\.id) == ["c", "a", "b"])
    }

    @Test(arguments: [
        (400, "invalid_request", CloudSendOutcome.refused("invalid_request")),
        (409, "workspace_archived", .refused("workspace_archived")),
        (429, "prompt_outbox_full", .refused("prompt_outbox_full")),
        (404, nil, .refused("http_404")),
        (503, "agent_credentials_unavailable", .refused("agent_credentials_unavailable")),
        (503, "maintenance", .maintenance),
        (409, "prompt_conflict", .lost),
        (401, "session_revoked", .neverLeft),
        (500, nil, .lost), (502, nil, .lost), (504, nil, .lost), (408, nil, .lost),
    ] as [(Int, String?, CloudSendOutcome)])
    func serverAnswersMapToWhatTheyProve(status: Int, code: String?, expected: CloudSendOutcome) {
        #expect(CloudSendOutcome(status: status, code: code) == expected)
    }

    @Test func onlyAConnectionThatNeverOpenedProvesNothingWasSent() {
        #expect(CloudSendOutcome(URLError.Code.notConnectedToInternet) == .neverLeft)
        #expect(CloudSendOutcome(URLError.Code.cannotConnectToHost) == .neverLeft)
        #expect(CloudSendOutcome(URLError.Code.timedOut) == .lost)
        #expect(CloudSendOutcome(URLError.Code.networkConnectionLost) == .lost)
        #expect(CloudSendOutcome(URLError.Code.cancelled) == .lost)
    }

    @Test func theCardShowsTheMostUrgentState() throws {
        var queue = ChatSendQueue()
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false) == nil)
        queue.enqueue(try send("a"))
        queue.enqueue(try send("b"))
        #expect(SendCardStatus(queue, online: true, live: .working, inChat: false) == .queued(count: 2))
        #expect(SendCardStatus(queue, online: false, live: nil, inChat: false) == .offline(count: 2))
        queue.stopped(through: "0")
        #expect(SendCardStatus(queue, online: false, live: nil, inChat: false) == .pausedAfterStop(count: 2))
        queue.resume()
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        queue.settle("a", .lost, at: now)
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false) == .unconfirmed)
        queue.confirm("a", receipt: nil, at: now)
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false) == .notSent(reason: "not_received"))
    }

    @Test func aDeliveredMessageShowsUntilTheAgentTakesIt() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        #expect(queue.entries.first?.state == .sending)
        queue.settle("a", .accepted(try receipt("a", state: "starting")), at: now)
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false) == .starting(since: now))
        #expect(SendCardStatus(queue, online: true, live: .queued, inChat: false) == .starting(since: now))
        #expect(SendCardStatus(queue, online: true, live: .working, inChat: false) == nil)
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: true) == nil)
    }

    /// A message typed after tapping Stop means "go on": the Stop's answer doesn't pause it.
    @Test func aMessageSentAfterStopIsNotPausedByItsAnswer() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.requestStop(through: "3")
        queue.enqueue(try send("b"))
        queue.stopSeen()
        #expect(!queue.pausedAfterStop)
        queue.stopped(through: "3")
        #expect(!queue.pausedAfterStop && queue.pendingStop == nil && queue.stopFence == nil)
        // Without a new message the Stop pauses what waited, as before.
        var other = ChatSendQueue()
        other.enqueue(try send("c"))
        other.requestStop(through: "3")
        other.stopped(through: "3")
        #expect(other.pausedAfterStop)
    }

    /// What was queued at the tap is what a Stop covers, even when the queue gained a message while the Stop got under
    /// way: that one means "go on", for a Stop sent and for one that found the turn already over. A message that was on
    /// its way at the tap and comes back to wait is not a new one.
    @Test func aStopCoversWhatWasQueuedAtTheTap() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.enqueue(try send("b"))
        queue.requestStop(through: "3", fence: ["a"])
        #expect(queue.stopFence == ["a"])
        queue.stopped(through: "3")
        #expect(!queue.pausedAfterStop)

        var ended = ChatSendQueue()
        ended.enqueue(try send("c"))
        ended.stopSeen(fence: ["c"])
        #expect(ended.pausedAfterStop && ended.pendingStop == nil)
        ended.enqueue(try send("d"))
        #expect(!ended.pausedAfterStop)
        var late = ChatSendQueue()
        late.enqueue(try send("e"))
        late.enqueue(try send("f"))
        late.stopSeen(fence: ["e"])
        #expect(!late.pausedAfterStop)

        var returned = ChatSendQueue()
        returned.enqueue(try send("g"))
        returned.begin("g")
        returned.enqueue(try send("h"))
        let fence = returned.entries.map(\.id)
        // The post on its way at the tap never left: it waits again, and the Stop still covers it.
        returned.settle("g", .neverLeft, at: now)
        returned.requestStop(through: "3", fence: fence)
        returned.stopped(through: "3")
        #expect(returned.pausedAfterStop && returned.next(busy: false) == nil)
        // Without a fence given, the Stop covers everything queued when it is asked for, on its way or not.
        var unfenced = ChatSendQueue()
        unfenced.enqueue(try send("i"))
        unfenced.begin("i")
        unfenced.requestStop(through: "3")
        #expect(unfenced.stopFence == ["i"])
    }

    /// A send into a free chat shows in the chat at once; no card flashes "queued" or "waiting" while it goes.
    @Test func aMessageNothingHoldsShowsNoCard() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a", "Run the tests"))
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false, held: false) == nil)
        #expect(SendCardStatus.outgoing(queue, held: false) == [OutgoingMessage(id: "a", text: "Run the tests", sending: true)])
        queue.begin("a")
        queue.enqueue(try send("b"))
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false, held: false) == .queued(count: 1))
        queue.settle("a", .accepted(try receipt("a")), at: now)
        // The workspace is running, so it takes the message now: nothing to wait for.
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false, held: true) == .queued(count: 1))
        queue.withdraw("b", wasPaused: false)
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false, held: true) == nil)
        #expect(SendCardStatus.outgoing(queue, held: true).map(\.id) == ["a"])
        #expect(SendCardStatus.outgoing(queue, held: true).isEmpty == false)
    }

    @Test func anAnswerLostOnTheWayStaysSendingWhileTheChatIsAsked() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a", "Run the tests"))
        queue.begin("a")
        // Backgrounding the app or a dropped connection loses the answer: the message may have arrived.
        queue.settle("a", .lost, at: now)
        // While the phone reads whether it arrived, the message still shows as sending and no warning flashes.
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false, held: false, confirming: true) == nil)
        #expect(SendCardStatus.outgoing(queue, held: false, confirming: true)
            == [OutgoingMessage(id: "a", text: "Run the tests", sending: true)])
        // Only a read that couldn't answer leaves it unconfirmed.
        #expect(SendCardStatus(queue, online: true, live: nil, inChat: false, held: false) == .unconfirmed)
        #expect(SendCardStatus.outgoing(queue, held: false).isEmpty)
    }

    @Test func aFailedSaveTakesBackOnlyItsOwnChange() throws {
        var queue = ChatSendQueue()
        queue.enqueue(try send("a"))
        queue.begin("a")
        queue.enqueue(try send("b"))
        // Meanwhile the stream saw a Stop, and the posted message was answered.
        queue.stopSeen()
        queue.settle("a", .accepted(try receipt("a")), at: now)
        queue.withdraw("b", wasPaused: false)
        #expect(queue.entries.isEmpty && queue.delivered?.id == "a" && queue.pausedAfterStop)

        // A message already posting is never taken back, nor one a Stop paused before it was added.
        var posting = ChatSendQueue()
        posting.enqueue(try send("c"))
        posting.begin("c")
        #expect(!posting.withdraw("c", wasPaused: false) && posting.entries.count == 1)
        var paused = ChatSendQueue()
        paused.enqueue(try send("d"))
        paused.stopSeen()
        paused.enqueue(try send("e"))
        #expect(!paused.pausedAfterStop)
        #expect(paused.withdraw("e", wasPaused: true) && paused.pausedAfterStop)
    }

    @Test func aRemovalThatCouldNotBeSavedGoesBackInPlaceBehindAnyPostedMessage() throws {
        var queue = ChatSendQueue()
        for id in ["a", "b", "c"] { queue.enqueue(try send(id)) }
        let removedB = queue.remove("b")
        let b = try #require(removedB)
        queue.putBack(b, at: 1)
        #expect(queue.entries.map(\.id) == ["a", "b", "c"])
        let removedA = queue.remove("a")
        let a = try #require(removedA)
        queue.begin("b")
        queue.putBack(a, at: 0)
        #expect(queue.entries.map(\.id) == ["b", "a", "c"])
    }

    @Test func aStopThatCouldNotBeSavedIsTakenBackUnlessAnsweredSince() {
        var queue = ChatSendQueue()
        queue.requestStop(through: "3")
        queue.withdrawStop(through: "2")
        #expect(queue.pendingStop == "3")
        queue.withdrawStop(through: "3")
        #expect(queue.pendingStop == nil)
    }
}
