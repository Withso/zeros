import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// A message that the agent has already is changed: the workspace takes it and what followed away, once.
@MainActor struct SessionChangeTests {
    @Test func changingOnlyModeAfterReopeningKeepsTheQueuedModel() async throws {
        var model = try await open([:], live: .working)
        await model.workspaces.loadAgentOptions(model.workspace)
        let sender = model.store.sender
        let original = "claude-opus-5-5"
        let id = try await sender.send(SendContent(text: "First"), options: SendOptions(model: original))
        let field = AgentChoice(agent: "claude", model: "claude-sonnet-5-5", permissionMode: "bypass")
        model.store.picked = field
        model.edit(queued: id, try #require(sender.edit(id)))
        try await sessionWait { model.composer.text.sent == "First" }

        model = SessionModel(store: model.store, scope: model.scope)
        #expect(model.agentMenu?.now.model == original)
        model.choose(.mode("plan"))
        model.send()
        try await sessionWait { !model.composer.isLeaving }
        let entry = try #require(sender.queue.entries.first { $0.id == id })
        let saved = try JSONDecoder().decode(CloudPromptRequest.self, from: entry.plainBody)
        #expect(saved.agentId == .claude && saved.model == original && saved.permissionMode == .plan)
        #expect(model.store.picked == field)
    }

    private func open(_ answers: [String: CloudJSONValue], live: AccountStreamLiveState = .idle, sends: [CloudSendOutcome] = [],
                      cache: GRDBChatCache? = nil, failing: Set<SessionSample.Read> = []) async throws -> SessionModel {
        var sample = SessionSample(messages: SessionSample.finished)
        sample.live = live
        sample.failing = failing
        sample.answers = answers
        sample.sends = sends
        let app = AppDependencies(transport: SessionSampleTransport(sample, base: FixtureTransport()), credentials: { FixtureTransport.account },
                                  cache: cache ?? GRDBChatCache.inMemory(), now: { .now }, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.load()
        let workspace = scope.key.workspace(SessionSampleTransport.workspaceID)
        await scope.workspaces.openWorkspace(workspace)
        let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)))
        for live in sample.stream { scope.apply(.live([workspace.workspaceID: live]), visibleChat: nil) }
        await store.sender.load()
        return SessionModel(store: store, scope: scope, select: { _ in })
    }

    private let message = SessionMessage(id: "yours", text: "look at these", attachments: [
        SessionAttachment(id: "a", name: "one.png", mimeType: "image/png", isImage: true, bytes: 2_048, path: ".context/attachments/a/one.png",
                          thumbnail: nil),
        SessionAttachment(id: "b", name: "old.png", mimeType: "image/png", isImage: true, bytes: nil, path: nil, thumbnail: "data:,"),
    ], sentAt: 1, canEdit: true)

    @Test func itsWordsAndFilesComeBackIntoTheField() async throws {
        let model = try await open([:])
        model.restore("half a thought")
        model.change(message)
        #expect(model.changesSent && model.fieldFocused && model.composer.text.sent == "look at these")
        #expect(model.composer.items.map(\.name) == ["one.png"], "Only the workspace’s files can go again")
        #expect(model.chat.change.putsFilesBack)
        model.stopEditing()
        #expect(!model.changesSent && model.composer.text.sent == "half a thought" && model.composer.items.isEmpty)
    }

    @Test func theChatStartsAgainOnceAndSaysWhatStayed() async throws {
        let model = try await open(["turns.reset": ["applied": [], "conflicts": [["path": "a.swift"]], "skipped": []]])
        try await model.startAgain(from: "yours")
        #expect(model.chat.change.cut == "yours" && model.chat.change.begun == "yours" && model.said?.id == "files-left")
        // The send failed after it: the next try doesn't ask the workspace again, which no longer has the message.
        model.dismissSaid()
        try await model.startAgain(from: "yours")
        #expect(model.said == nil)
    }

    @Test func anAgentAtWorkIsStoppedFirst() async throws {
        let done: CloudJSONValue = ["applied": [], "conflicts": [], "skipped": []]
        let model = try await open(["turns.reset": done], live: .working)
        #expect(model.store.sender.canStop)
        try await model.startAgain(from: "yours")
        await model.store.open(fresh: true) // Read the cancellation that confirms who stopped the turn.
        #expect(model.store.sender.queue.stops?.count == 1 && model.store.sender.stop == .idle)
        #expect(model.chat.change.cut == "yours")
    }

    @Test(arguments: ["newer_turn", "unrecognized"])
    func anUnsafeStopEndsTheEditWithoutCutting(_ result: String) async throws {
        let model = try await open(["prompts.stop": ["chatId": .string(SessionSample.chatID), "epoch": "0", "result": .string(result)],
                                    "turns.reset": Self.reset], live: .working)
        model.change(message)
        model.composer.text = ComposerText("my revision")
        await #expect(throws: SendError.inProgress) { try await model.startAgain(from: "yours") }
        #expect(!model.changesSent && model.composer.text.sent == "my revision")
        #expect(model.chat.change.cut == nil && model.chat.change.taken == nil)
        #expect(model.store.sender.stopNote == .newerTurn)
    }

    @Test(arguments: [true, false])
    func aGuardedResetNeverRetriesAfterAHistoryChange(changed: Bool) async throws {
        let window: CloudJSONValue = ["cutRevision": true, "userRevision": 3, "historyState": ["revision": 7],
                                      "messages": [["msgId": "tail", "kind": "text", "payload": "{}", "createdAt": 1]]]
        let queue: CloudJSONValue = ["queueRevision": 5, "epoch": "0", "items": [
            ["state": "completed", "cancelRequested": false, "payload": nil, "receipt": [
                "workspaceId": .string(SessionSampleTransport.workspaceID), "chatId": .string(SessionSample.chatID),
                "userMessageId": "yours", "epoch": "0", "sequence": "4", "workspaceState": "running",
                "acceptedAt": "2025-01-01T00:00:00.000Z"]],
        ]]
        let model = try await open(["messages.window": window, "prompts.list": queue, "turns.reset": Self.reset,
                                    "changed": .bool(changed), "expectedHistory": [
                                        "revision": 7, "lastMsgId": "tail", "userRevision": 3, "sequence": "4"]])
        try showKnownTail(in: model)
        model.change(message)
        model.composer.text = ComposerText("edited")
        if changed {
            model.chat.change.unsure = "yours"
            await #expect(throws: SendError.inProgress) { try await model.startAgain(from: "yours") }
            #expect(model.composer.text.sent == "edited" && model.chat.change.cut == nil)
            #expect(!model.changesSent && model.store.transcript.ended > 0)
        } else {
            try await model.startAgain(from: "yours")
            #expect(model.chat.change.taken == "reset-1")
        }
    }

    private static let knownWindow = TranscriptLiveWindow([
        "messageFeed": ["epoch": "one", "sequence": 1], "messages": [], "userRevision": 3,
    ])

    private func showKnownTail(in model: SessionModel) throws {
        let last = SessionSample(messages: [.agent("Checked", id: "tail")]).rows[0]
        let row = try JSONDecoder().decode(CloudIndexedMessage.self, from: JSONEncoder().encode(last))
        model.store.shownRows = { TranscriptSnapshot(revision: 1, messageCount: 1, rows: [0: row], historyState: nil) }
        model.chat.newest.window = Self.knownWindow
    }

    private func guarded(_ expected: String, serverOffset: TimeInterval) async throws -> (SessionModel, SessionSampleTransport) {
        let model = try await open([
            "messages.window": ["cutRevision": true, "historyState": ["revision": 7], "userRevision": 3,
                                "messages": [["msgId": "tail"]]],
            "acceptedAt": .string(Date().addingTimeInterval(serverOffset).ISO8601Format()),
            "turns.reset": Self.reset,
            "expectedHistory": ["revision": 7, "lastMsgId": "tail", "userRevision": 3, "sequence": .string(expected)],
        ])
        try showKnownTail(in: model)
        return (model, try #require(model.store.transport as? SessionSampleTransport))
    }

    private func elsewhere(_ id: String, in model: SessionModel, on server: SessionSampleTransport) async throws {
        let request = CloudPromptRequest(chatId: model.key.chatID, userMessageId: id, agentId: .claude,
                                         prompt: [.text(text: "other", annotations: nil)], startedAt: 1)
        let outcome = await server.send(model.key, body: try JSONEncoder().encode(request))
        guard case .accepted = outcome else { throw SendError.notSaved }
    }

    @Test(arguments: [-600, 600])
    func aReceiptAlreadyThereDoesNotDependOnThePhoneClock(offset: Int) async throws {
        let (model, server) = try await guarded("1", serverOffset: Double(offset))
        try await elsewhere("prior", in: model, on: server)
        model.change(message)
        try await model.startAgain(from: message.id)
        #expect(model.chat.change.taken == "reset-1")
        #expect(await server.promptReads == ["0", "1"])
    }

    @Test func anObservedReceiptSkipsTheOlderQueuePages() async throws {
        let (model, server) = try await guarded("1", serverOffset: 600)
        let sender = model.store.sender
        let id = try await sender.send(SendContent(text: "prior"), options: SendOptions())
        try await sessionWait { sender.queue.delivered?.id == id }
        model.change(message)
        try await model.startAgain(from: message.id)
        #expect(await server.promptReads.first == "1")
        #expect(model.chat.change.taken == "reset-1")
    }

    @Test func aChatWithoutReceiptsUsesZero() async throws {
        let (model, _) = try await guarded("0", serverOffset: 0)
        model.change(message)
        try await model.startAgain(from: message.id)
        #expect(model.chat.change.taken == "reset-1")
    }

    @Test(arguments: ["teammate", "my-other-phone"])
    func anotherDeviceDuringTheEditRefusesTheCutEvenBeforeALocalReceipt(device: String) async throws {
        let (model, server) = try await guarded("2", serverOffset: -600)
        model.change(message)
        model.composer.text = ComposerText("keep this")
        try await sessionWait { await !server.promptReads.isEmpty }
        try await elsewhere(device, in: model, on: server)
        let sender = model.store.sender
        let id = try await sender.send(SendContent(text: "local"), options: SendOptions())
        try await sessionWait { sender.queue.delivered?.id == id }
        await #expect(throws: SendError.inProgress) { try await model.startAgain(from: message.id) }
        #expect(model.chat.change.cut == nil && !model.changesSent && model.composer.text.sent == "keep this")
        #expect(sender.queue.delivered?.id == id)
    }

    @Test(arguments: [true, false])
    func acceptanceOfThisPhonesSendDoesNotDiscardItOrBlockTheEdit(alreadyQueued: Bool) async throws {
        let (model, server) = try await guarded("1", serverOffset: 600)
        let sender = model.store.sender
        sender.live = .working
        if alreadyQueued { try await sender.send("also this", options: SendOptions()) }
        model.change(message)
        try await sessionWait { await !server.promptReads.isEmpty }
        if !alreadyQueued { try await sender.send("also this", options: SendOptions()) }
        let id = try #require(sender.queue.entries.first?.id)
        sender.live = .idle
        await sender.drain()
        try await sessionWait { sender.queue.delivered?.id == id }
        try await model.startAgain(from: message.id)
        #expect(model.chat.change.taken == "reset-1")
        #expect(sender.queue.unsettled.contains { $0.id == id } || sender.queue.entries.contains { $0.id == id })
    }

    @Test func aLostReplyReusesTheOriginalGuardEvenAfterAnotherSend() async throws {
        let (model, server) = try await guarded("0", serverOffset: -600)
        model.change(message)
        model.chat.change.expected = ["revision": 7, "lastMsgId": "tail", "userRevision": 3, "sequence": "0"]
        model.chat.change.unsure = message.id
        try await elsewhere("other", in: model, on: server)
        try await model.startAgain(from: message.id)
        #expect(model.chat.change.taken == "reset-1")
    }

    @Test func aTurnStartingWhileHistoryIsReadIsNeverStoppedByAnEdit() async throws {
        let (model, server) = try await guarded("0", serverOffset: 0)
        let sender = model.store.sender
        sender.live = .working
        sender.stopOpening = { ("first", nil) }
        model.change(message)
        model.composer.text = ComposerText("keep the edit")
        // The window request suspends on the workspace connection.
        Task { @MainActor in sender.stopOpening = { ("second", nil) } }
        do { try await model.startAgain(from: message.id) } catch SendError.inProgress {}
        #expect(await server.stopCount == 0)
        #expect(model.chat.change.cut == nil && !model.changesSent && model.composer.text.sent == "keep the edit")
    }

    @Test(arguments: ["same", "other words", "other id"])
    func withoutALiveRevisionEveryShownMessageFromTheEditMustMatch(_ difference: String) async throws {
        func row(_ index: Int, _ id: String, _ words: String) -> CloudJSONValue {
            ["index": .integer(Int64(index)), "msgId": .string(id), "kind": "text", "createdAt": 1,
             "payload": .string(#"{"role":"user","text":"\#(words)"}"#)]
        }
        let shown = [row(0, "yours", message.text), row(1, "next", "follow up"), row(2, "tail", "last")]
        let rows = try shown.map { try JSONDecoder().decode(CloudIndexedMessage.self, from: JSONEncoder().encode($0)) }
        let snapshot = TranscriptSnapshot(revision: 1, messageCount: 3,
                                          rows: Dictionary(uniqueKeysWithValues: rows.map { ($0.index, $0) }), historyState: nil)
        var current = shown
        if difference == "other words" { current[1] = row(1, "next", "new words") }
        if difference == "other id" { current[1] = row(1, "another", "follow up") }
        let model = try await open(["messages.window": ["cutRevision": true, "historyState": ["revision": 7],
                                                       "userRevision": 3, "messages": .array(current)],
                                    "turns.reset": Self.reset])
        model.store.shownRows = { snapshot }
        model.change(message)
        if difference == "same" {
            try await model.startAgain(from: message.id)
            #expect(model.chat.change.taken == "reset-1")
        } else {
            await #expect(throws: SendError.inProgress) { try await model.startAgain(from: message.id) }
            #expect(model.chat.change.cut == nil && !model.changesSent && model.composer.text.sent == message.text)
        }
    }

    @Test(arguments: ["working", "older page", "teammate", "waiting", "removed", "changed words"])
    func editingWhileAnAnswerGrows(_ scenario: String) async throws {
        let earlier = SessionSample(messages: [.user(message.text, id: message.id), .agent("Checking", id: "seen")])
        let rows = try earlier.rows.map { try JSONDecoder().decode(CloudIndexedMessage.self, from: JSONEncoder().encode($0)) }
        let snapshot = TranscriptSnapshot(revision: 1, messageCount: rows.count,
                                          rows: Dictionary(uniqueKeysWithValues: rows.map { ($0.index, $0) }), historyState: nil)
        var current = earlier.messages
        if scenario == "removed" { current.removeAll() }
        if scenario == "older page" {
            current.append(.raw("status", ["state": "working"], id: "status"))
            current.append(.raw("text", ["role": "system", "text": "Started"], id: "notice"))
        }
        if scenario == "changed words" { current[0] = .user("revised elsewhere", id: message.id) }
        if scenario == "teammate" { current.append(.user("another request", id: "other")) }
        if scenario == "waiting" { current.append(.user("also check this", id: "local")) }
        let prefix = SessionSample(messages: current).rows.map(CloudJSONValue.object)
        let added = SessionSample(messages: [.tool("Read", kind: "read", id: "read"),
                                             .tool("Test", kind: "execute", id: "test"),
                                             .agent("All passed", id: "answer")]).rows.map(CloudJSONValue.object)
        let paged = ["older page", "removed", "teammate", "changed words"].contains(scenario)
        let model = try await open([
            "messages.window": ["cutRevision": true, "userRevision": 3, "historyState": ["revision": 7],
                                "messages": .array(paged ? added : prefix + added)],
            "messages.windowOlder read": ["historyState": ["revision": 7], "messages": .array(prefix)],
            "messages.windowOlder yours": ["historyState": ["revision": 7], "messages": []],
            "prompts.state": "completed", "turns.reset": Self.reset,
            "expectedHistory": ["revision": 7, "lastMsgId": "answer", "userRevision": 3,
                                "sequence": .string(scenario == "waiting" ? "1" : "0")],
        ], live: .working)
        let server = try #require(model.store.transport as? SessionSampleTransport)
        let sender = model.store.sender
        model.store.shownRows = { snapshot }
        sender.stopOpening = { ("yours", nil) }
        if scenario == "working" { model.chat.newest.window = Self.knownWindow }
        if scenario == "waiting" {
            try await sender.send(SendContent(text: "also check this"), options: SendOptions(), id: "local")
        }
        model.change(message)
        model.composer.text = ComposerText("check again")
        if scenario == "waiting" {
            try await sessionWait { await !server.promptReads.isEmpty }
            sender.live = .idle
            await sender.drain()
            try await sessionWait { sender.newest == "local" }
            await sender.refreshDelivered()
        }
        if ["teammate", "removed", "changed words"].contains(scenario) {
            await #expect(throws: SendError.inProgress) { try await model.startAgain(from: message.id) }
            #expect(await server.stopCount == 0)
            #expect(model.chat.change.cut == nil && !model.changesSent && model.composer.text.sent == "check again")
        } else {
            try await model.replace(message.id) { cut in
                #expect(cut?.reset == "reset-1")
                try await sender.send(SendContent(text: model.composer.text.sent), options: SendOptions(), first: true, replaced: cut)
            }
            #expect(await server.stopCount == (scenario == "waiting" ? 0 : 1))
            #expect(model.chat.change.cut == message.id)
            sender.live = .idle
            try await sessionWait { sender.newest != nil && sender.newest != "local" }
            #expect(await server.lastSentText == "check again")
        }
    }

    @Test func aRefusalKeepsTheChatAndYourWords() async throws {
        let model = try await open([:])
        model.change(message)
        await #expect(throws: SendError.inProgress) { try await model.startAgain(from: "yours") }
        #expect(model.chat.change.cut == nil && model.composer.note != nil && model.changesSent)
        // It was taken away after all, and only the answer got lost.
        model.chat.change.unsure = "yours"
        try await model.startAgain(from: "yours")
        #expect(model.chat.change.cut == "yours")
    }

    private static let reset: CloudJSONValue = ["applied": [["path": "a.swift"]], "conflicts": [], "skipped": [], "resetId": "reset-1"]

    @Test(arguments: [true, false]) func whatWasTakenAwayComesBackWhenTheNewMessageCantBeSaved(files: Bool) async throws {
        let model = try await open(["turns.reset": Self.reset, "turns.undoReset": [
            "restored": .array(files ? [["path": "a.swift", "result": "conflict"], ["path": "b.swift", "result": "restored"]] : []),
            "transcriptRestored": true, "messagesRestored": 4,
        ]])
        model.change(message)
        model.chat.change.putsFilesBack = files
        await #expect(throws: SendError.notSaved) { try await model.replace("yours") { _ in throw SendError.notSaved } }
        #expect(model.chat.change == SessionChange(putsFilesBack: files), "The chat stands as before, and the next try begins anew")
        #expect(model.changesSent && model.composer.text.sent == "look at these", "Your words stay in the field")
        #expect(model.said?.id == (files ? "files-left" : nil))
    }

    @Test func bringingTheChatBackCanBeTriedAgain() async throws {
        let model = try await open(["turns.reset": Self.reset])
        await #expect(throws: SendError.notSaved) { try await model.replace("yours") { _ in throw SendError.notSaved } }
        #expect(model.said?.id == "bring-back" && model.said?.action != nil)
        #expect(model.chat.change.taken == "reset-1" && model.chat.change.cut == "yours")
    }

    @Test func aChatThatWentOnStaysAsTheWorkspaceSays() async throws {
        let model = try await open(["turns.reset": Self.reset, "turns.undoReset": ["restored": [], "transcriptRestored": false, "messagesRestored": 0]])
        await #expect(throws: SendError.notSaved) { try await model.replace("yours") { _ in throw SendError.notSaved } }
        #expect(model.chat.change.cut == nil && model.chat.change.taken == nil)
        #expect(model.chat.change.unsure == "yours", "Whether the message is still there shows with the next change")
    }

    /// Changes "yours", closes the chat, and gives the same chat opened again once the server refused the new message.
    private func refusedAndOpenedAgain(files: Bool, answers: [String: CloudJSONValue]) async throws -> SessionModel {
        let cache = GRDBChatCache.inMemory()
        let first = try await open(answers.merging(["turns.reset": Self.reset]) { $1 }, sends: [.refused("http_422")], cache: cache)
        first.change(message)
        first.chat.change.putsFilesBack = files
        try await first.replace("yours") {
            try await first.store.sender.send(SendContent(text: "look at these again"), options: SendOptions(), first: true, replaced: $0)
        }
        #expect(first.chat.change.taken == nil, "The waiting message keeps the number now")
        await first.store.sender.posting?.value
        // The app was closed: everything it knows is what was saved.
        return try await open(answers, cache: cache)
    }

    @Test(arguments: [true, false]) func undoStillWorksInAChatThatWasOpenedAgain(files: Bool) async throws {
        let model = try await refusedAndOpenedAgain(files: files, answers: ["turns.undoReset": [
            "restored": .array(files ? [["path": "a.swift", "result": "conflict"], ["path": "b.swift", "result": "restored"]] : []),
            "transcriptRestored": true, "messagesRestored": 4,
        ]])
        #expect(model.changeFate == .refused && model.store.sender.queue.replaced == .init(message: "yours", reset: "reset-1"))
        model.changeTurned(model.changeFate)
        #expect(model.said?.id == "undo-change" && model.said?.action?.title == "Undo")
        #expect(model.chat.change.cut == "yours", "A chat that was read before the cut doesn’t show it again")
        model.dismissSaid()
        await model.bringBack()
        #expect(model.changeFate == .none && model.chat.change == SessionChange())
        #expect(model.said?.id == (files ? "files-left" : nil))
        #expect(model.store.sender.queue.entries.map(\.state) == [.notSent], "Your new words are still here")
    }

    @Test func undoGoesOnceTheChatWentOn() async throws {
        let model = try await refusedAndOpenedAgain(files: true, answers: [:])
        model.changeTurned(model.changeFate)
        // The workspace doesn't answer: what was replaced can still come back.
        await model.bringBack()
        #expect(model.said?.id == "bring-back" && model.changeFate == .refused)
        model.store.sender.live = .working
        #expect(model.changeFate == .none)
        model.say(SessionNotice(id: "undo-change", words: ""))
        model.changeTurned(.none)
        #expect(model.said == nil)
    }

    @Test func anUnreadListKeepsTheSentEditInTheField() async throws {
        let model = try await open(["turns.reset": Self.reset], failing: [.agents])
        model.edit(.sent(id: "yours"), text: "Keep this edit")
        model.send()
        try await sessionWait { !model.composer.isLeaving }
        #expect(model.chat.change.begun == nil && model.chat.change.cut == nil)
        #expect(model.changesSent && model.composer.text.sent == "Keep this edit")
        #expect(model.composer.note == .words("Couldn’t change this message. Try again."))
        #expect(model.desk.blockedEdit == nil && model.canSendMessage)
        #expect(model.store.sender.sends == 0)
    }

    @Test func changingModeKeepsTheEditsNewAgentAndLeavesTheOriginalAlone() async throws {
        let old = try await open(["turns.reset": Self.reset])
        var opened: ChatCacheKey?
        let model = SessionModel(store: old.store, scope: old.scope, select: { opened = $0 })
        await model.workspaces.loadAgentOptions(model.workspace)
        model.edit(.sent(id: "yours"), text: "Send elsewhere")
        model.choose(.agent("codex"))
        #expect(model.agentMenu?.now.agent == "codex")
        model.choose(.mode("plan"))
        #expect(model.agentMenu?.now.model == "gpt-5.5" && model.agentMenu?.isPlan == true)
        #expect(model.sendOptions?.agent == .codex && model.sendOptions?.permissionMode == .plan)
        model.send()
        try await sessionWait { !model.composer.isLeaving }
        #expect(model.chat.change.begun == nil && model.store.sender.sends == 0)
        let next = try #require(opened)
        #expect(next != model.key && model.scope.chats.store(for: next)?.sender.sends == 1)
    }

    @Test func aRetiredModelAsksBeforeResettingAnEdit() async throws {
        let model = try await open(["turns.reset": ["resetId": "undo"]])
        await model.workspaces.loadAgentOptions(model.workspace)
        model.store.picked = AgentChoice(agent: "claude", model: "retired", permissionMode: "plan")
        model.edit(.sent(id: "yours"), text: "Changed words")
        model.send()
        try await sessionWait { !model.composer.isLeaving }
        #expect(model.chat.change.begun == nil && model.chat.change.cut == nil)
        #expect(model.composer.text.sent == "Changed words" && model.desk.trouble?.missingModel != nil)
    }

    @Test func editingWordsKeepsTheQueuedChoiceAndLeavesTheNextPickAlone() async throws {
        let model = try await open([:], live: .working)
        await model.workspaces.loadAgentOptions(model.workspace)
        let sender = model.store.sender
        let id = try await sender.send(SendContent(text: "First"), options: SendOptions(model: "retired"))
        let next = AgentChoice(agent: "claude", model: "claude-sonnet-5-5", permissionMode: "plan")
        model.store.picked = next
        model.edit(queued: id, try #require(sender.edit(id)))
        try await sessionWait { model.composer.text.sent == "First" }
        #expect(model.agentMenu?.now.model == "retired")
        model.composer.insert(ComposerText(" again"))
        model.send()
        try await sessionWait { !model.composer.isLeaving }
        let changed = try #require(sender.edit(id))
        #expect(changed.model == "retired" && PromptAttachment.recover(changed).text == "First again" && model.store.picked == next)
    }

    @Test func aFirstMessageWaitingForAChoiceSurvivesRelaunch() async throws {
        let cache = GRDBChatCache.inMemory()
        let first = try await open([:], cache: cache)
        let key = try #require(first.workspaces.startSession(in: first.workspace))
        let chat = try #require(first.scope.chats.store(for: key))
        try await chat.sender.send("Keep me", options: SendOptions(model: "retired"))
        await chat.sender.posting?.value
        #expect(first.openChats.contains { $0.id == key.chatID })
        let again = try await open([:], cache: cache)
        await again.scope.chats.resumeSaved()
        #expect(again.openChats.contains { $0.id == key.chatID })
        #expect(again.workspaces.isStarted(key))
        let restored = try #require(again.scope.chats.store(for: key))
        let entry = try #require(restored.sender.queue.entries.first)
        #expect(entry.text == "Keep me")
        await restored.sender.retry(entry.id, with: SendOptions(model: "claude-sonnet-5-5"))
        await restored.sender.posting?.value
        await restored.summaryLookup?.value
        // The list is still the old one even after the server took the message.
        #expect(restored.sender.queue.entries.isEmpty && restored.metadata == nil)
        #expect(again.scope.authorizes(.chat(key)))
        #expect(again.openChats.contains { $0.id == key.chatID })
        let list = try #require(again.workspaces.sessions(in: key.workspace))
        let gone = #"{"chats":[],"chatDeletions":["\#(key.chatID)"]}"#
        list.retain(try JSONDecoder().decode(CloudChatListResult.self, from: Data(gone.utf8)))
        #expect(!again.scope.authorizes(.chat(key)))
        #expect(!again.openChats.contains { $0.id == key.chatID })
    }

    @Test func nothingIsTakenAwayForAMessageThatCantGo() async throws {
        let model = try await open([:])
        let options = SendOptions()
        await #expect(throws: SendError.empty) { try await model.store.sender.check(SendContent(text: "", attachments: []), options: options) }
        try await model.store.sender.check(SendContent(text: "again", attachments: []), options: options)
        #expect(model.store.sender.queue.entries.isEmpty, "A check saves nothing")
        await #expect(throws: SendError.tooLarge) {
            try await model.store.sender.check(SendContent(text: String(repeating: "a", count: 40_000_000), attachments: []), options: options)
        }
    }
}
