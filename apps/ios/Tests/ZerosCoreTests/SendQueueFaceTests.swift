import Foundation
import Testing
@testable import ZerosCore

/// What the queue card says about the messages that wait, which of them the chat draws instead, and the card's one button.
struct SendQueueFaceTests {
    private let now = Date(timeIntervalSince1970: 1_790_000_000)

    private func send(_ id: String, at time: Date? = nil) throws -> QueuedSend {
        QueuedSend(try CloudPendingSend(request(id)), id: id, text: id, createdAt: now, notBefore: time)
    }

    private func request(_ id: String) -> CloudPromptRequest {
        CloudPromptRequest(chatId: "chat", userMessageId: id, agentId: .claude, prompt: [.text(text: id, annotations: nil)],
                           startedAt: 1_790_000_000_000)
    }

    private func receipt(_ id: String, state: String = "running") throws -> CloudPromptReceipt {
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

    /// The first message left, and this came of it.
    private func queue(_ ids: String..., settled outcome: CloudSendOutcome) throws -> ChatSendQueue {
        var queue = ChatSendQueue()
        for id in ids { queue.enqueue(try send(id)) }
        queue.begin(ids[0])
        queue.settle(ids[0], outcome, at: now)
        return queue
    }

    /// A free chat in reach, unless `change` says otherwise.
    private func surroundings(_ change: (inout SendQueueFace.Surroundings) -> Void = { _ in }) -> SendQueueFace.Surroundings {
        var surroundings = SendQueueFace.Surroundings()
        (surroundings.held, surroundings.at) = (false, now)
        change(&surroundings)
        return surroundings
    }

    // MARK: Nothing to show

    @Test func nothingThatWaitsHasNoCard() throws {
        #expect(SendQueueFace(ChatSendQueue(), surroundings()) == nil)
        // The one on its way stands in the chat.
        #expect(try SendQueueFace(queue("a"), surroundings()) == nil)
        // The server has it, and the agent runs.
        #expect(try SendQueueFace(queue("a", settled: .accepted(receipt("a"))), surroundings()) == nil)
    }

    // MARK: Every wait

    @Test func behindATurnTheMessagesWaitForTheAgent() throws {
        let face = try #require(try SendQueueFace(queue("a", "b"), surroundings { $0.held = true }))
        #expect(face.wait == .agent && face.count == 2 && face.action == nil && face.first == "a" && !face.loads && !face.isBad)
        // One is on its way, the other waits for its turn.
        let next = try #require(try SendQueueFace(queue("a", "b"), surroundings()))
        #expect(next.wait == .agent && next.count == 1 && next.first == "b")
    }

    @Test func withoutARunningMachineTheyWaitForTheWorkspace() throws {
        let asleep = try #require(try SendQueueFace(queue("a"), surroundings { $0.running = false }))
        #expect(asleep.wait == .workspace && asleep.loads && asleep.action == nil && asleep.count == 1)
        // The server has it, and the workspace is still starting.
        let starting = try queue("a", "b", settled: .accepted(receipt("a", state: "starting")))
        let face = try #require(SendQueueFace(starting, surroundings { $0.held = true }))
        #expect(face.wait == .workspace && face.count == 2 && face.first == "a" && face.loads)
        // Something else holds them back: that is what they wait for.
        #expect(try SendQueueFace(queue("a"), surroundings { ($0.running, $0.held) = (false, true) })?.wait == .agent)
    }

    @Test func withoutAConnectionOrWhileZerosIsUpdatedTheyWaitForThat() throws {
        let offline = try #require(try SendQueueFace(queue("a", "b"), surroundings { $0.online = false }))
        #expect(offline.wait == .connection && offline.count == 2 && offline.loads && offline.action == nil && offline.first == "a")
        let updated = try #require(try SendQueueFace(queue("a"), surroundings { $0.maintenance = true }))
        #expect(updated.wait == .maintenance && updated.loads && !updated.isBad && updated.count == 1)
        // No connection is the nearer reason, also for a queue that is paused.
        var paused = try queue("a")
        paused.stopSeen()
        #expect(SendQueueFace(paused, surroundings { ($0.online, $0.maintenance) = (false, true) })?.wait == .connection)
    }

    @Test func aPauseNeedsResumeAndSaysWhatPausedIt() throws {
        var stopped = try queue("a", "b")
        stopped.stopSeen()
        let stop = try #require(SendQueueFace(stopped, surroundings { $0.held = true }))
        #expect(stop.wait == .pausedByStop && stop.action == .resume && !stop.isBad && !stop.loads && stop.first == "a")

        var failed = try queue("a", "b", settled: .accepted(receipt("a")))
        failed.observe(try JSONDecoder().decode(CloudPromptStatus.self, from: Data("""
        {"receipt":\(String(decoding: JSONEncoder().encode(receipt("a")), as: UTF8.self)),"state":"failed","payload":null,
         "cancelRequested":false,"begun":true}
        """.utf8)), at: now, pausing: true)
        let error = try #require(SendQueueFace(failed, surroundings { $0.held = true }))
        #expect(error.wait == .pausedByError && error.action == .resume && error.count == 1 && error.first == "b")
    }

    @Test func aMessageWithATimeWaitsForItAndTheRestBehindIt() throws {
        let time = now.addingTimeInterval(3600)
        var queue = try queue("b")
        queue.enqueue(try send("a", at: time))
        let face = try #require(SendQueueFace(queue, surroundings()))
        #expect(face.wait == .until(time) && face.count == 2 && face.first == "a" && face.action == nil && !face.loads)
        #expect(SendQueueFace.outgoing(queue, surroundings()).isEmpty)
        // Its time has come: it is on its way.
        #expect(SendQueueFace.outgoing(queue, surroundings { $0.at = time }).map(\.id) == ["a"])
        #expect(SendQueueFace(queue, surroundings { $0.at = time })?.wait == .agent)
    }

    @Test func aLostAnswerIsAskedForOnceThePhoneCouldNotFindOutItself() throws {
        let lost = try queue("a", "b", settled: .lost)
        // It still shows as on its way while the phone looks for it.
        #expect(SendQueueFace.outgoing(lost, surroundings { $0.confirming = true }).map(\.id) == ["a"])
        #expect(SendQueueFace(lost, surroundings { $0.confirming = true })?.count == 1)
        let face = try #require(SendQueueFace(lost, surroundings()))
        #expect(face.wait == .unconfirmed && face.action == .check && face.isBad && face.count == 2 && face.first == "a")
        #expect(SendQueueFace.outgoing(lost, surroundings()).isEmpty)
        // It says more than a connection that is away.
        #expect(SendQueueFace(lost, surroundings { $0.online = false })?.wait == .unconfirmed)
    }

    @Test func aRefusalIsRedAndNamesItsMessageAlsoBehindOthers() throws {
        var queue = try queue("a", "b")
        #expect(queue.sendNow("b", body: try CloudPendingSend(request("b").steering).body))
        queue.begin("b")
        queue.settle("b", .refused("rate_limited"), at: now)
        let face = try #require(SendQueueFace(queue, surroundings { $0.held = true }))
        #expect(face.wait == .refused("rate_limited") && face.isBad && face.first == "b" && face.action == .retry("b") && face.count == 2)
        // One that may have arrived comes first.
        queue.begin("a")
        queue.settle("a", .lost, at: now)
        #expect(SendQueueFace(queue, surroundings { $0.held = true })?.first == "a")
    }

    // MARK: The button for a refusal

    private func button(_ reason: String, canChooseAgent: Bool = false) throws -> SendQueueFace.Action? {
        try SendQueueFace(queue("a", settled: .refused(reason)), surroundings { $0.canChooseAgent = canChooseAgent })?.action
    }

    @Test(arguments: ["not_found", "http_403", "http_404", "mismatched_owner", "workspace_archived", "workspace_read_only", "conversation_deleted",
                      "payload_too_large", "http_413", "workspace_creator_required"])
    func aMessageThatCanNotBeTakenAnyMoreHasNoButton(reason: String) throws {
        #expect(try button(reason) == nil)
        #expect(try button(reason, canChooseAgent: true) == nil)
    }

    @Test(arguments: ["rate_limited", "prompt_outbox_full", "workspace_start_failed", "not_delivered", "http_400"])
    func anyOtherRefusalCanBeTriedAgain(reason: String) throws {
        #expect(try button(reason) == .retry("a"))
        #expect(try button(reason, canChooseAgent: true) == .retry("a"))
    }

    @Test(arguments: ["agent_login_required", "creator_login_required"])
    func aLoginOffersOnlyAnAvailableReplacement(reason: String) throws {
        let waiting = try queue("a", settled: .refused(reason))
        #expect(SendQueueFace(waiting, surroundings { $0.canChooseAgent = true })?.action == nil)
        let face = SendQueueFace(waiting, surroundings()) { $0 == "a" }
        #expect(face?.action == .chooseAgent("a"))
    }

    @Test func anAgentThatIsNotSetUpIsChangedOnlyInAChatThatHasNotRun() throws {
        #expect(try button("agent_credentials_unavailable", canChooseAgent: true) == .chooseAgent("a"))
        #expect(try button("agent_credentials_unavailable") == .retry("a"))
    }

    @Test func aMessageThatProvenNeverArrivedCanBeTriedAgain() throws {
        var queue = try queue("a", settled: .lost)
        queue.confirm("a", receipt: nil, at: now)
        #expect(SendQueueFace(queue, surroundings())?.action == .retry("a"))
    }

    // MARK: What the server has while the workspace starts

    @Test func aDeliveredMessageStandsInTheCardOnlyUntilTheAgentRuns() throws {
        let queue = try queue("a", settled: .accepted(receipt("a", state: "starting")))
        func waits(_ change: (inout SendQueueFace.Surroundings) -> Void = { _ in }) -> Bool {
            let now = surroundings(change)
            let waits = SendQueueFace.waitingForWorkspace(queue, now)?.id == "a"
            // It is in one of the two places, never in both.
            #expect(SendQueueFace.outgoing(queue, now).isEmpty == waits)
            return waits
        }
        #expect(waits() && waits { $0.live = .queued })
        #expect(!waits { $0.live = .working } && !waits { $0.live = .waiting } && !waits { $0.live = .stopping })
        #expect(!waits { $0.inChat = true })
        #expect(try SendQueueFace.waitingForWorkspace(self.queue("a", settled: .accepted(receipt("a"))), surroundings()) == nil)
        #expect(try SendQueueFace.waitingForWorkspace(self.queue("a"), surroundings()) == nil)
    }

    // MARK: What the chat draws

    @Test func theChatDrawsWhatTheServerHasAndWhatIsOnItsWay() throws {
        let delivered = try queue("a", "b", settled: .accepted(receipt("a")))
        #expect(SendQueueFace.outgoing(delivered, surroundings { $0.held = true }) == [OutgoingMessage(id: "a", text: "a")])
        let waiting = try queue("a", "b")
        #expect(SendQueueFace.outgoing(waiting, surroundings()) == [OutgoingMessage(id: "a", text: "a", sending: true)])
        var leaving = waiting
        leaving.begin("a")
        #expect(SendQueueFace.outgoing(leaving, surroundings()).map(\.id) == ["a"])
        #expect(try SendQueueFace.outgoing(queue("a", settled: .refused("rate_limited")), surroundings()).isEmpty)
    }

    /// It would leave the chat at the tap and come back with the next read, or stand in the card.
    @Test func aStoppedMessageStaysInTheChatUntilARead() throws {
        var queue = try queue("a", "b", settled: .accepted(receipt("a")))
        queue.stopped(through: "3")
        #expect(queue.delivered == nil && queue.stopping?.map(\.id) == ["a"])
        #expect(SendQueueFace.outgoing(queue, surroundings { $0.held = true }) == [OutgoingMessage(id: "a", text: "a")])
        #expect(SendQueueFace(queue, surroundings { $0.held = true })?.count == 1)
        // Its workspace was still starting, so it never stood in the chat.
        var early = try self.queue("a", settled: .accepted(receipt("a", state: "starting")))
        early.stopped(through: "3")
        #expect(SendQueueFace.outgoing(early, surroundings { $0.held = true }).isEmpty)
    }

    @Test func whatWaitsForSomethingIsNotDrawnInTheChat() throws {
        let queue = try queue("a")
        #expect(SendQueueFace.outgoing(queue, surroundings { $0.held = true }).isEmpty)
        #expect(SendQueueFace.outgoing(queue, surroundings { $0.online = false }).isEmpty)
        #expect(SendQueueFace.outgoing(queue, surroundings { $0.maintenance = true }).isEmpty)
        #expect(SendQueueFace.outgoing(queue, surroundings { $0.running = false }).isEmpty)
    }

    /// The second one was marked Send now.
    private func steering(_ outcome: CloudSendOutcome? = nil) throws -> ChatSendQueue {
        var queue = try queue("a", "b")
        queue.sendNow("b", body: try CloudPendingSend(request("b").steering).body)
        guard let outcome else { return queue }
        queue.begin("b")
        queue.settle("b", outcome, at: now)
        return queue
    }

    @Test func sendNowIsDrawnWhileTheAgentWorks() throws {
        let atWork = surroundings { $0.held = true }
        #expect(try SendQueueFace.outgoing(steering(), atWork) == [OutgoingMessage(id: "b", text: "b", sending: true)])
        #expect(try SendQueueFace(steering(), atWork)?.first == "a")
        #expect(try SendQueueFace.outgoing(steering(.refused("rate_limited")), atWork).isEmpty)
        let lost = try steering(.lost)
        #expect(SendQueueFace.outgoing(lost, atWork).isEmpty && SendQueueFace(lost, atWork)?.wait == .unconfirmed)
        #expect(SendQueueFace.outgoing(lost, surroundings { ($0.held, $0.confirming) = (true, true) }).map(\.id) == ["b"])
    }

    /// Like any other message it stands in the card then: "Sending…" in the chat would last as long as you are offline.
    @Test func sendNowWaitsInTheCardWithoutAConnection() throws {
        let queue = try steering(.neverLeft)
        let offline = surroundings { ($0.held, $0.online) = (true, false) }
        #expect(SendQueueFace.outgoing(queue, offline).isEmpty)
        #expect(SendQueueFace(queue, offline)?.count == 2)
        let updating = surroundings { ($0.held, $0.maintenance) = (true, true) }
        #expect(SendQueueFace.outgoing(queue, updating).isEmpty && SendQueueFace(queue, updating)?.count == 2)
    }
}
