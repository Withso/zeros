import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The chats of one workspace: which one is on screen, renaming, closing and opening them again.
@MainActor struct SessionChatsTests {
    /// The sample's workspace, with a server that can refuse and that counts what it was told.
    private actor Server: ShellTransport {
        let base: SessionSampleTransport
        private(set) var told: [String] = []
        private var refusals: [CloudRefusal] = []
        private var offline = false
        private(set) var posted: [CloudPromptRequest] = []
        private var stopCount: String?
        private var holdNextRange = false
        private(set) var holdingRange = false
        func interruptNextRange() { holdNextRange = true }
        func observe(_ count: String) { stopCount = count }

        init(_ sample: SessionSample) { base = SessionSampleTransport(sample, base: FixtureTransport()) }

        func refuse(_ refusals: [CloudRefusal]) { self.refusals = refusals }
        func goOffline() { offline = true }

        func editChat(_ key: ChatCacheKey, _ edit: CloudChatEdit) async throws -> CloudChatEditReply.Chat {
            if offline { throw URLError(.notConnectedToInternet) }
            let words = switch edit {
            case .rename(let name), .suggestTitle(let name): "rename \(key.chatID) \(name)"
            case .closed(let closed): "\(closed ? "close" : "open") \(key.chatID)"
            }
            if !refusals.isEmpty {
                told.append("refused " + words)
                throw refusals.removeFirst()
            }
            told.append(words)
            return try await base.editChat(key, edit)
        }

        func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
            told.append("stop \(key.chatID)")
            return try await base.stop(key, stop)
        }

        func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
            if offline { throw URLError(.notConnectedToInternet) }
            return try await base.sessions(workspace)
        }

        func archiveWorkspace(_ key: ChatCacheKey.Workspace, idempotencyKey: String) async throws -> CloudWorkspaceDocument {
            if !refusals.isEmpty { throw refusals.removeFirst() }
            told.append("archive")
            return try await base.archiveWorkspace(key, idempotencyKey: idempotencyKey)
        }

        func members(_ owner: OrganizationKey) async throws -> [CloudMember] { try await base.members(owner) }
        func sentMessages(_ key: ChatCacheKey) async throws -> [CloudSentMessage] { try await base.sentMessages(key) }
        func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
            if holdNextRange {
                holdNextRange = false
                holdingRange = true
                defer { holdingRange = false }
                try await Task.sleep(for: .seconds(60))
            }
            return try await base.range(key, request: request)
        }
        func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
            try await base.since(key, revision: revision)
        }
        func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await base.detail(key) }
        func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing { try await base.repositories(owner) }
        func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse { try await base.identity(for: account) }
        func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
            try await base.workspaces(owner, query: query)
        }
        func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
            if let stopCount, !posted.contains(where: { $0.chatId == key.chatID }) {
                let json = #"{"epoch":"0","items":[],"nextAfter":null,"queueRevision":0,"stopCount":"\#(stopCount)"}"#
                return try JSONDecoder().decode(CloudPromptListResponse.self, from: Data(json.utf8))
            }
            return try await base.prompts(key, query: query)
        }
        func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
            if let prompt = try? JSONDecoder().decode(CloudPromptRequest.self, from: body) { posted.append(prompt) }
            return await base.send(key, body: body)
        }
        func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions? { try await base.agentOptions(key) }
    }

    /// An open session in the sample `name`.
    @MainActor private final class Place {
        let server: Server
        let scope: OrganizationStores
        let model: SessionModel
        private let going: Going

        /// Where the screen was sent, kept apart so that the model's closure needs no place.
        @MainActor private final class Going { var to: [String] = [] }
        var gone: [String] { going.to }

        init(_ name: String, chat: String = SessionSample.chatID, _ change: (inout SessionSample) -> Void = { _ in }) async throws {
            var sample = try #require(SessionSample.chats(name))
            change(&sample)
            server = Server(sample)
            let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: GRDBChatCache.inMemory(),
                                      now: { .now }, uuid: UUID.init)
            await app.session.open()
            scope = try #require(app.session.scope)
            await scope.workspaces.load()
            let workspace = scope.key.workspace(SessionSampleTransport.workspaceID)
            await scope.workspaces.openWorkspace(workspace)
            for live in sample.stream { scope.apply(.live([workspace.workspaceID: live]), visibleChat: nil) }
            let going = Going()
            self.going = going
            let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: chat)))
            model = SessionModel(store: store, scope: scope, select: { going.to.append($0.chatID) })
            await store.sender.load()
        }

        func chat(_ id: String) throws -> WorkspaceChat {
            try #require(model.workspaces.session(ChatCacheKey(workspace: model.workspace, chatID: id))?.chat)
        }
        var open: [String] { model.openChats.map(\.id) }
        var told: [String] { get async { await server.told } }
    }

    @Test func anExistingChatCannotRedirectAnUnsentMessage() async throws {
        let place = try await Place("chats-idle"), model = place.model
        await model.composer.load()
        await model.workspaces.loadAgentOptions(model.workspace)
        let draft = model.newDraft
        await draft.load()
        let privateChoice = AgentChoice(agent: "codex", model: "gpt-5.5", effort: "high", permissionMode: "plan")
        draft.remember(privateChoice)
        draft.text = ComposerText("Check these margins")
        let photo = PromptAttachment(id: "image", name: "photo.jpg", content: .image(Data([1, 2]), mimeType: "image/jpeg"))
        draft.attachments = [DraftAttachment(id: photo.id, name: photo.name, state: .ready(photo))]
        await draft.settled()
        model.choose(.mode("bypass"))
        #expect(model.agentMenu?.now.agent == "claude")
        model.composer.text = ComposerText("A separate reply")
        model.send()
        try await sessionWait { await place.server.posted.count == 1 }
        await draft.settled()
        #expect(model.newChatMenu?.now == privateChoice)
        let restored = NewChatDraft(workspace: model.workspace, cache: place.scope.cache)
        await restored.load()
        #expect(restored.text == draft.text && restored.attachments == draft.attachments)
        #expect(restored.choice == privateChoice)
        draft.discard()
        #expect(model.newChatMenu?.now == model.agentMenu?.now)
    }

    @Test func stopCountAdoptionRequiresTheExactReservedChat() async throws {
        let place = try await Place("chats-idle"), key = place.model.key
        let sender = place.model.store.sender
        let elsewhere = ChatCacheKey(workspace: place.scope.key.workspace("other"), chatID: key.chatID)
        let sibling = ChatCacheKey(workspace: key.workspace, chatID: "bottom-bar")
        sender.adoptStopCountIfUnknown("0.1.0", for: elsewhere)
        sender.adoptStopCountIfUnknown("0.2.0", for: sibling)
        sender.adoptStopCountIfUnknown("", for: key)
        #expect(sender.lastStopCount == nil)
        sender.adoptStopCountIfUnknown("0.3.0", for: key)
        sender.adoptStopCountIfUnknown("0.1.0", for: key)
        #expect(sender.lastStopCount == "0.3.0")
    }

    @Test(arguments: ["same", "changed", "unknown", "newer"])
    func anOfflineFollowUpKeepsTheObservationAtItsOwnTap(_ scenario: String) async throws {
        let place = try await Place("chats-idle"), model = place.model
        let draft = model.newDraft
        await draft.load()
        await place.server.observe("0.4.0")
        if scenario != "unknown" { await draft.readStopCount(model) }
        if scenario == "newer" {
            let reserved = ChatCacheKey(workspace: model.workspace, chatID: draft.generation.uuidString.lowercased())
            let newer = try #require(place.scope.chats.store(for: reserved))
            await place.server.observe("0.5.0")
            _ = await newer.sender.readStopCount()
        }
        place.scope.chats.connectivity(online: false)
        draft.text = ComposerText("First")
        let pick = AgentChoice(agent: "claude", model: "claude-opus-5-5", permissionMode: "bypass")
        let destination = await draft.send(from: model, using: pick)
        let key = try #require(destination)
        let sender = try #require(place.scope.chats.existing(key)?.sender)
        try await sender.send("Second", options: SendOptions())
        await sender.posting?.value
        let rows = try await place.scope.cache.sendQueue(key).entries
        #expect(rows.map(\.text) == ["First", "Second"])
        let observed: String? = scenario == "unknown" ? nil : "0.4.0"
        #expect(rows.first?.expectedStopCount == observed)
        #expect(rows.last?.expectedStopCount == (scenario == "newer" ? "0.5.0" : observed))
        if scenario == "changed" { await place.server.observe("0.5.0") }
        place.scope.chats.connectivity(online: true)
        try await sessionWait { sender.queue.pausedAfterStop || sender.newest != nil }
        if scenario == "same" {
            #expect(!sender.queue.pausedAfterStop)
            await sender.receiptsChanged()
            await sender.drain()
            try await sessionWait { await place.server.posted.count == 2 }
            let posts = await place.server.posted
            #expect(posts.map(\.userMessageId) == rows.map(\.id))
            #expect(posts.map { PromptAttachment.recover($0).text } == ["First", "Second"])
        } else {
            #expect(sender.queue.pausedAfterStop)
            #expect(await place.server.posted.isEmpty)
        }
    }

    @Test func retryingBeforeThePlanDecisionIsSavedDoesNotStartAnotherChat() async throws {
        let id = UUID().uuidString
        let place = try await Place("chats-idle") { sample in
            sample.chat["agentId"] = "codex"
            sample.chat["model"] = "gpt-5.5"
            sample.chat["permissionMode"] = "plan"
            sample.workspace["teamWriting"] = 0
            sample.messages = [.user("Plan it"), .agent("Steps", id: id, ["codexPlanReady": true])]
        }
        let model = place.model
        model.store.isVisible = true
        await model.store.open()
        await model.workspaces.loadAgentOptions(model.workspace)
        guard case .plan(let plan) = model.desk.front else {
            Issue.record("Expected a written plan")
            return
        }
        // Keep the queue, but interrupt the source callback that would normally mark the plan as handed off.
        place.scope.chats.connectivity(online: false)
        model.implement(plan.plan.handoff(), options: model.desk.implementationOptions) {}
        try await sessionWait { !model.startingPlan }
        try #require(place.gone.count == 1)
        let destination = ChatCacheKey(workspace: model.workspace, chatID: place.gone[0])
        let saved = try await place.scope.cache.sendQueue(destination)
        let row = try #require(saved.entries.first)
        let prompt = try JSONDecoder().decode(CloudPromptRequest.self, from: row.plainBody)
        #expect(prompt.chatId == destination.chatID && prompt.userMessageId == row.id)
        #expect(prompt.agentId == .codex && prompt.permissionMode == .bypass)
        #expect(PromptAttachment.recover(prompt).attachments.first?.content == .text("Steps"))
        #expect(!model.store.planDecisions.closed(id))
        let send = try #require(model.desk.newChat)
        send(plan)
        try await sessionWait { !model.startingPlan }
        #expect(model.store.planDecisions.closed(id))
        #expect(place.gone == [destination.chatID])
        #expect(try await place.scope.cache.chatsWithSends(destination.workspace.account) == [destination])
        #expect(try await place.scope.cache.sendQueue(destination).entries.map(\.id) == [row.id])
        #expect(await place.server.posted.isEmpty)
    }

    @Test func aCommittedHandoffClosesOnlyItsWrittenPlanBeforeReview() async throws {
        let id = UUID().uuidString
        let place = try await Place("chats-idle") { sample in
            sample.chat["agentId"] = "codex"
            sample.messages = [.user("Plan it"), .agent("Steps", id: id, ["codexPlanReady": true])]
        }
        let model = place.model, key = model.key
        let owner = key.workspace.account
        let scope = SavedReadScope.workspace(organizationID: key.workspace.organizationID, workspaceID: key.workspace.workspaceID)
        let saved = try JSONEncoder().encode([id: ["chatID": "new", "messageID": "first"]])
        let marker = SavedReadChange("newChat.handoffs.v1." + key.chatID, in: scope, value: saved)
        try await place.scope.cache.save([marker], of: owner, at: Date())
        #expect(!model.store.planDecisions.closed(id))
        await model.store.open()
        #expect(SessionPlan.written(in: model.page?.read.snapshot)?.id == id)
        #expect(model.store.planDecisions.closed(id))
        #expect(!model.store.planDecisions.closed("unrelated"))
        #expect(model.desk.front == nil && model.desk.waitingPlanID == nil)
        #expect(await place.server.posted.isEmpty)
    }

    @Test(arguments: [true, false], [true, false])
    func aSavedContextResumesAgainstTheSourceFromAnotherChat(_ answer: Bool, _ changed: Bool) async throws {
        let place = try await Place("chats-idle") { sample in
            sample.messages = [.user("First source words", id: "begin")]
            for index in 1...505 { sample.messages.append(.user("Source \(index)", id: "row-\(index)")) }
            sample.messages.append(.agent("Chosen answer", id: "chosen"))
            sample.messages.append(.user("After the cutoff", id: "later"))
        }
        let source = place.model
        source.store.isVisible = true
        await source.store.open()
        let following = Task { await source.chat.follow(source) }
        defer { following.cancel() }
        try await sessionWait { source.chat.page?.items.contains(where: { $0.id == "chosen" }) == true }
        try #require(source.page?.read.nextRangeRequest != nil)
        source.openSideChat(from: answer ? "chosen" : nil)
        try await sessionWait { source.newContext != nil }
        let tile = try #require(source.newContext)
        let draft = source.newDraft
        await draft.load()
        draft.context = tile
        await place.server.interruptNextRange()
        let read = Task { await source.earlierContext(tile) }
        try await sessionWait { await place.server.holdingRange }
        draft.text = ComposerText("What changed?")
        read.cancel()
        await read.value
        await draft.settled()
        source.newContext = nil
        source.showsNewChat = false
        source.store.isVisible = false
        let stored = NewChatDraft(workspace: source.workspace, cache: place.scope.cache)
        await stored.load()
        let restored = try #require(stored.context)
        #expect(!restored.preamble.text.contains("First source words"))
        let other = ChatCacheKey(workspace: source.workspace, chatID: "bottom-bar")
        let chat = try #require(place.scope.chats.store(for: other))
        let reopened = SessionModel(store: chat, scope: place.scope, select: { _ in })
        reopened.composeChat()
        draft.context = restored
        if changed {
            let cache = place.scope.cache
            let original = try await cache.read(source.key)
            let held = try #require(original.snapshot)
            let newer = TranscriptSnapshot(revision: held.revision + 1, messageCount: held.messageCount,
                                           rows: held.rows, historyState: held.historyState)
            let commit = try await cache.commit(newer, replacing: original)
            try #require(commit == .committed)
        }
        await reopened.earlierContext(restored)
        if changed {
            #expect(draft.context == restored)
            #expect(!draft.ready(in: reopened))
            draft.context = nil
            #expect(draft.ready(in: reopened))
            return
        }
        #expect(draft.ready(in: reopened))
        let complete = try #require(draft.context?.preamble.text)
        #expect(complete.contains("First source words") && complete.contains("Chosen answer"))
        #expect(complete.contains("After the cutoff") == !answer)
        #expect(draft.text.string == "What changed?" && chat.composer.isEmpty)
    }

    @Test func newChatNeedsFreshActivityFromThisWorkspaceAndChat() async throws {
        let place = try await Place("chats"), model = place.model
        let id = model.workspace.workspaceID.lowercased()
        place.scope.chats.provesLive = { $0 == id }
        func update(_ live: [String: [String: AccountStreamLiveState]]) {
            place.scope.apply(.live(live), visibleChat: nil)
        }
        update([id: [model.key.chatID: .working]])
        #expect(model.workingChatName == model.listedChat.name)
        update([:])
        #expect(model.workingChatName == nil)
        update([id: ["unknown": .working, model.key.chatID: .stopping]])
        #expect(model.workingChatName == nil)
        update([id: [:], "another": [model.key.chatID: .working]])
        #expect(model.workingChatName == nil)
        update([id: [model.key.chatID: .working]])
        place.scope.chats.provesLive = { _ in false }
        place.scope.apply(.coverageChanged, visibleChat: nil)
        #expect(model.workingChatName == nil)
        place.scope.chats.provesLive = { $0 == id }
        place.scope.apply(.coverageChanged, visibleChat: nil)
        #expect(model.workingChatName == model.listedChat.name)
        await place.server.goOffline()
        await model.workspaces.loadSessions(in: model.workspace, fresh: true)
        #expect(model.workspaces.sessions(in: model.workspace)?.missed == true)
        #expect(model.workingChatName == nil)
    }

    @Test func newChatKeepsItsOwnerAndChoiceWhenAccessChanges() async throws {
        let place = try await Place("chats-idle"), model = place.model
        let draft = model.newDraft
        await draft.load()
        let choice = AgentChoice(agent: "codex", model: "gpt-5.5", effort: "high", permissionMode: "plan")
        draft.remember(choice)
        draft.text = ComposerText("Look at the bottom bar")
        await draft.settled()
        let saved = NewChatDraft(workspace: model.workspace, cache: model.scope.cache)
        await saved.load()
        #expect(saved.text == draft.text && saved.choice == choice)
        let another = NewChatDraft(workspace: place.scope.key.workspace("another"), cache: model.scope.cache)
        await another.load()
        #expect(another.loaded && !another.hasDraft && another.choice == nil)
        let list = place.open
        model.composeChat()
        #expect(model.showsNewChat && place.gone.isEmpty && place.open == list)
        place.scope.organization = { nil }
        #expect(!model.canStartChat)
        #expect(await draft.send(from: model, using: choice) == nil)
        #expect(place.open == list && draft.hasDraft && model.store.picked == nil)
        place.scope.invalidate()
        #expect(!draft.valid)
        #expect(await draft.send(from: model, using: choice) == nil)
        #expect(place.gone.isEmpty)
    }

    @Test(arguments: ["available", "empty", "revoked"])
    func firstMessageJoinsTheCurrentWorkspaceRead(_ result: String) async throws {
        let place = try await Place("chats-idle"), model = place.model
        await model.workspaces.loadAgentOptions(model.workspace)
        let resource = try #require(model.workspaces.agentOptions(model.workspace))
        resource.forget()
        let draft = model.newDraft
        await draft.load()
        draft.text = ComposerText("Keep the toolbar visible")
        let selection = AgentChoice(agent: "claude", model: "", permissionMode: "plan")
        draft.remember(selection)
        await draft.settled()
        let answer = try FixtureTransport.fieldOptions(model.workspace.workspaceID, scenario: result)
        let (gate, release) = AsyncStream<Void>.makeStream()
        let flight = resource.start {
            for await _ in gate { break }
            return .options(answer)
        }
        let read = try #require(flight)
        let original = place.open
        let send = Task { await draft.send(from: model, using: selection) }
        try await sessionWait { draft.sending }
        #expect(place.open == original)
        #expect(await place.server.posted.isEmpty)
        if result == "revoked" { place.scope.organization = { nil } }
        release.finish()
        await read.value
        let destination = await send.value
        if result != "available" {
            #expect(destination == nil)
            #expect(await place.server.posted.isEmpty)
            #expect(place.open == original && draft.hasDraft)
            let saved = NewChatDraft(workspace: model.workspace, cache: model.scope.cache)
            await saved.load()
            #expect(saved.text.string == "Keep the toolbar visible")
            return
        }
        let key = try #require(destination)
        let store = try #require(place.scope.chats.existing(key))
        await store.sender.posting?.value
        let posts = await place.server.posted
        #expect(posts.count == 1)
        let prompt = try #require(posts.first)
        #expect(prompt.chatId == key.chatID && prompt.chatId != model.key.chatID)
        #expect(prompt.agentId == .claude && prompt.model == "claude-opus-5-5")
        #expect(prompt.effort == "medium" && prompt.permissionMode == .plan && prompt.speed != .fast)
        #expect(PromptAttachment.recover(prompt).text == "Keep the toolbar visible")
        #expect(!draft.hasDraft)
    }

    @Test func offlineFirstSendKeepsExactlyOneChatAndOneMessage() async throws {
        let place = try await Place("chats-idle"), model = place.model
        place.scope.chats.connectivity(online: false)
        let draft = model.newDraft
        await draft.load()
        draft.text = ComposerText("Look at the bottom bar")
        let choice = AgentChoice(agent: "codex", model: "gpt-5.5", permissionMode: "plan")
        let original = model.store.picked
        let send = Task { await draft.send(from: model, using: choice) }
        let again = Task { await draft.send(from: model, using: choice) }
        let keys = await [send.value, again.value].compactMap { $0 }
        #expect(keys.count == 1)
        let key = try #require(keys.first)
        let queue = try await place.scope.cache.sendQueue(key)
        #expect(queue.entries.map(\.text) == ["Look at the bottom bar"])
        #expect(model.workspaces.waitingChats(in: model.workspace) == [key.chatID])
        #expect(model.store.picked == original && model.store.sender.queue.entries.isEmpty)
        let sent = try #require(place.scope.chats.existing(key))
        #expect(sent.savedAgent == "codex")
        let reopened = NewChatDraft(workspace: model.workspace, cache: place.scope.cache)
        await reopened.load()
        #expect(!reopened.hasDraft && reopened.choice == choice)
    }

    @Test func aFileOnlyFirstSendMovesTheBytesAndIdentityToTheQueue() async throws {
        let place = try await Place("chats-idle"), model = place.model
        place.scope.chats.connectivity(online: false)
        let draft = model.newDraft
        await draft.load()
        let file = PromptAttachment(id: "note", name: "note.txt", content: .text("An example"))
        draft.attachments = [DraftAttachment(id: file.id, name: file.name, state: .ready(file))]
        await draft.settled()
        let generation = draft.generation
        let pick = AgentChoice(agent: "claude", model: "claude-opus-5-5", permissionMode: "bypass")
        let destination = await draft.send(from: model, using: pick)
        let key = try #require(destination)
        #expect(key.chatID == generation.uuidString.lowercased())
        let queue = try await place.scope.cache.sendQueue(key)
        let first = try #require(queue.entries.first)
        #expect(queue.entries.count == 1 && first.id == first.upload?.id)
        #expect(first.upload?.items.map(\.name) == ["note.txt"])
        let fileURL = try #require(place.scope.cache.attachments.url(file.id, in: key))
        #expect(try Data(contentsOf: fileURL) == Data("An example".utf8))
        #expect(!draft.hasDraft && draft.generation != generation)
        let scope = SavedReadScope.workspace(organizationID: model.workspace.organizationID, workspaceID: model.workspace.workspaceID)
        #expect(try await place.scope.cache.savedRead("newChat.files.v1", in: scope, of: model.workspace.account) == nil)
        #expect(await place.server.posted.isEmpty)
    }

    @Test(arguments: [true, false])
    func firstFilesReachOneReceiptAndTheSameHistoryRow(_ withWords: Bool) async throws {
        let transport = FixtureTransport()
        await transport.useListExample("new-chat-files")
        let app = AppDependencies(transport: transport, credentials: { FixtureTransport.account },
                                  cache: GRDBChatCache.inMemory(), now: { .now }, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        let workspace = scope.key.workspace(FixtureTransport.writableID)
        await scope.workspaces.load()
        await scope.workspaces.openWorkspace(workspace)
        let original = ChatCacheKey(workspace: workspace, chatID: "chat-1")
        let source = try #require(scope.chats.store(for: original))
        let model = SessionModel(store: source, scope: scope, select: { _ in })
        let draft = model.newDraft
        await draft.load()
        await draft.readStopCount(model)
        let words = withWords ? "Keep these words" : ""
        let picture = PromptAttachment(id: "photo", name: "photo.jpg", content: .image(Data([1, 2, 3]), mimeType: "image/jpeg"))
        let note = PromptAttachment(id: "notes", name: "note.txt", content: .text("Some notes"))
        let files = withWords ? [picture, note] : [note]
        draft.text = ComposerText(words)
        draft.attachments = files.map { DraftAttachment(id: $0.id, name: $0.name, state: .ready($0)) }
        await draft.settled()
        try #require(draft.ready(in: model))
        let reserved = draft.generation.uuidString.lowercased()
        let pick = AgentChoice(agent: "claude", model: "claude-opus-5-5", permissionMode: "bypass")
        let destination = await draft.send(from: model, using: pick)
        let key = try #require(destination)
        try #require(key == ChatCacheKey(workspace: workspace, chatID: reserved))
        let target = try #require(scope.chats.existing(key))
        try await sessionWait { target.created }
        await target.summaryLookup?.value
        let receipt = try await transport.prompts(key, query: CloudPromptListQuery(chatId: reserved))
        try #require(receipt.items.count == 1)
        #expect(receipt.items[0].state == .known(.completed))
        #expect(receipt.items[0].receipt.userMessageId == target.sender.newest)
        #expect(receipt.items[0].receipt.chatId == reserved)
        #expect(receipt.stopCount == "0.0.0")
        #expect(await transport.sentAttachments == [files.map(\.name)])
        await target.open()
        let row = try #require(target.transcript.value?.read.snapshot?.rows[0])
        #expect(row.msgId == receipt.items[0].receipt.userMessageId)
        let message = SessionTurnReader.message(SessionRow(id: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt))
        #expect(message.text == words)
        #expect(message.attachments.map(\.id) == files.map(\.id))
        #expect(message.attachments.map(\.name) == files.map(\.name))
        #expect(message.attachments.compactMap(\.bytes) == files.map(\.size))
        #expect(message.attachments.compactMap(\.path) == files.map { AttachmentPolicy.path(id: $0.id, name: $0.name) })
        let reader = SessionFileReader(requests: model.bridge)
        for attachment in message.attachments {
            let path = try #require(attachment.path)
            let content = try await reader.read(path, attachment: attachment.id)
            if attachment.id == picture.id { #expect(content == .picture(Data([1, 2, 3]), version: nil)) }
            else { #expect(content == .text("Some notes")) }
        }
        if withWords { #expect(scope.workspaces.session(key)?.chat.title == words) }
        await target.sender.receiptsChanged()
        #expect(target.sender.queue.entries.isEmpty && !draft.hasDraft && source.sender.queue.entries.isEmpty)
    }

    @Test func aLegacyUploadKeepsItsOwnerAndNeverRedirectsNewChat() async throws {
        let place = try await Place("chats-idle"), model = place.model
        let owner = try #require(model.workspaces.startSession(in: model.workspace, fresh: true))
        let old = try #require(model.scope.chats.store(for: owner))
        await old.composer.load()
        let tile = ComposerItem(id: "old", kind: .file, name: "notes.txt", detail: "", mimeType: "text/plain",
                                size: 12, state: .failed)
        #expect(old.composer.hold(tile))
        old.composer.text = ComposerText("Keep this file")
        await old.composer.settled()
        let original = place.open
        model.composeChat()
        await model.restoreNewChat()
        #expect(model.showsNewChat && place.gone.isEmpty && place.open == original)
        #expect(old.composer.items == [tile] && old.composer.text.string == "Keep this file")
        #expect(!model.newDraft.hasDraft)
        #expect(await model.earlierDraft() == owner)
    }

    @Test func aPrivateFileAndSideContextSurviveUntilDiscarded() async throws {
        let place = try await Place("chats-idle"), model = place.model
        let draft = model.newDraft
        await draft.load()
        let file = PromptAttachment(id: "note", name: "note.txt", content: .text("A note"))
        draft.context = NewChatContext(title: "Original", preamble: .saved("Up to the answer"), answer: "answer")
        draft.attachments = [DraftAttachment(id: file.id, name: file.name, state: .ready(file))]
        await draft.settled()
        #expect(!model.workspaces.hasDraft(model.key))
        #expect(model.workspaces.waitingChats(in: model.workspace).isEmpty)
        let reopened = NewChatDraft(workspace: model.workspace, cache: place.scope.cache)
        await reopened.load()
        #expect(reopened.hasDraft && reopened.context == draft.context && reopened.attachments == draft.attachments)
        reopened.discard()
        reopened.imported(DraftAttachment(id: file.id, name: file.name, state: .ready(file)))
        await reopened.settled()
        let empty = NewChatDraft(workspace: model.workspace, cache: place.scope.cache)
        await empty.load()
        #expect(!empty.hasDraft && empty.context == nil && empty.attachments.isEmpty)
    }

    // MARK: The list

    @Test func onlyTheFirstVisibleWorkingChatMoves() {
        let chats = ["idle", "a", "b", "c"].map { WorkspaceChat(id: $0, title: nil) }
        var status: [String: WorkspaceChatStatus] = ["a": .working, "b": .working, "c": .working]
        func moving(_ visible: Set<String>) -> String? {
            SessionChatsSheet.movingChat(in: chats, visible: visible) { status[$0] ?? .idle }
        }
        #expect(moving([]) == nil)
        #expect(moving(["b", "a", "idle"]) == "a")
        #expect(moving(["c", "b"]) == "b")
        status["b"] = .needsYou
        #expect(moving(["b", "c"]) == "c")
        status["c"] = .done
        #expect(moving(["b", "c"]) == nil)
        status["b"] = .working
        #expect(moving(["b", "c"]) == "b")
        #expect(moving(["idle", "a", "b"]) == "a")
    }

    @Test func onlyTheWorkingTitleMarkYieldsToTheRunningLine() {
        #expect(SessionTitleLabel.mark(.working, liveVisible: true) == .idle)
        #expect(SessionTitleLabel.mark(.working, liveVisible: false) == .working)
        #expect(SessionTitleLabel.mark(.needsYou, liveVisible: true) == .needsYou)
        #expect(SessionChatWords.word(.working) == "Working")
    }

    @Test func aWaitingQueueYieldsToTheVisibleLineAndThenTheWorkingTitle() async throws {
        let model = try await Place("chats-idle").model
        let sender = model.store.sender
        model.scope.apply(.live([model.workspace.workspaceID: [model.key.chatID: .working]]), visibleChat: model.store)
        try await sender.send("Read the results", options: SendOptions())
        model.scope.chats.connectivity(online: false)
        model.scope.apply(.live([:]), visibleChat: model.store)
        #expect(sender.live == nil && sender.shownLive == .working)
        let face = try #require(model.desk.queue)
        #expect(face.wait == .connection && face.loads && face.action == nil)
        let id = UUID()
        model.liveLine(id, visible: true)
        for focused in [false, true] {
            model.fieldFocused = focused
            let plan = SessionDockPlan(shown: model.desk.shown, writing: focused, desk: model.desk, focused: focused)
            #expect(plan.card == .queue && plan.items.first?.form == (focused ? .small : .full))
            #expect(!model.movesQueueLoader && !model.movesChatLoader)
        }
        model.liveLine(id, visible: false)
        #expect(model.status(of: model.key.chatID) == .working)
        #expect(!model.movesQueueLoader && !model.movesChatLoader)
        model.scope.apply(.live([model.workspace.workspaceID: [model.key.chatID: .idle]]), visibleChat: model.store)
        #expect(model.movesQueueLoader && model.desk.queue?.wait == .connection)
    }

    @Test func aRefreshKeepsItsPlaceWhileTheRunningMarkTakesOver() async throws {
        let model = try await Place("chats-idle").model
        let transcript = model.store.transcript
        await model.store.open()
        let saved = try #require(transcript.value)
        let read = try #require(transcript.start { saved })
        #expect(transcript.loading && transcript.value != nil)
        #expect(model.movesChatLoader && !model.movesQueueLoader)
        let id = UUID()
        model.liveLine(id, visible: true)
        #expect(!model.movesChatLoader && !model.movesQueueLoader)
        model.store.sender.live = .working
        model.liveLine(id, visible: false)
        #expect(!model.movesChatLoader && !model.movesQueueLoader)
        model.store.sender.live = .waiting
        #expect(model.status(of: model.key.chatID) == .needsYou)
        #expect(model.movesChatLoader && !model.movesQueueLoader)
        await read.value
        #expect(!transcript.loading && model.movesQueueLoader)
    }

    @Test func aCompactionMarkCanTakeOverBeforeThePreviousMarkLeaves() async throws {
        let model = try await Place("chats").model
        let old = UUID(), compact = UUID()
        model.liveLine(old, visible: true)
        model.liveLine(compact, visible: true)
        model.liveLine(old, visible: false)
        #expect(model.liveVisible)
        #expect(SessionTitleLabel.mark(.working, liveVisible: model.liveVisible) == .idle)
        model.liveLine(compact, visible: false)
        #expect(!model.liveVisible)
        #expect(SessionTitleLabel.mark(.working, liveVisible: model.liveVisible) == .working)
    }

    @Test func theChatsStandWithTheirStatesTheLastOneFirst() async throws {
        let place = try await Place("chats"), model = place.model
        #expect(place.open == [SessionSample.chatID, "bottom-bar", "search-field", "release-notes", "first-look-at-the-code"])
        #expect(place.open.map(model.status(of:)) == [.working, .needsYou, .done, .idle, .idle])
        #expect(model.closedChats.map(\.id).prefix(2) == ["try-the-glass-bar", "pull-to-refresh-timing"] && model.closedChats.count == 6)
        #expect(SessionClosedChats.found("GLASS", in: model.closedChats).map(\.id) == ["try-the-glass-bar"])
        #expect(SessionClosedChats.found("", in: model.closedChats).count == 6)
    }

    /// The chat you look at is never "Done", also when its agent finished before you came.
    @Test func openingAChatThatFinishedMeansYouHaveSeenIt() async throws {
        let place = try await Place("chats", chat: "search-field"), model = place.model
        #expect(model.status(of: "search-field") == .idle)
        model.workspaces.showing(chat: model.key)
        #expect(model.workspaces.status(of: "search-field", in: model.workspace) == .idle)
    }

    @Test func theMenuHoldsEightChatsAndAlwaysTheOneOnScreen() async throws {
        let many = (0..<12).map { index -> [String: CloudJSONValue] in
            ["id": .string("c\(index)"), "title": .string("Chat \(index)"), "updatedAt": .integer(Int64(SessionSample.time(ago: Double(index))))]
        }
        let place = try await Place("chats-idle", chat: "c10") { $0.otherChats = many }
        let listed = SessionTitleMenu.listed(place.model).map(\.id)
        #expect(listed == ["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c10"])
        let first = try await Place("chats-idle", chat: "c2") { $0.otherChats = many }
        #expect(SessionTitleMenu.listed(first.model).map(\.id) == (0..<8).map { "c\($0)" })
    }

    @Test func aNewChatKeepsTheModelButOnlyItsOwnFastChoice() async throws {
        let place = try await Place("chats-idle"), model = place.model
        await model.workspaces.loadAgentOptions(model.workspace)
        let list = try #require(model.workspaces.agentOptions(model.workspace))
        let options = try FixtureTransport.fieldOptions(model.workspace.workspaceID, scenario: "side")
        list.retain(.options(options))
        model.store.picked = AgentChoice(agent: "claude", model: "claude-opus-5-5", effort: "high", permissionMode: "bypass")
        model.choose(.fast(true))
        let draft = model.newDraft
        await draft.load()
        await draft.settled()
        #expect(model.sendOptions?.speed == .fast)
        let menu = try #require(model.newChatMenu)
        #expect(menu.name == "Opus 5.5" && menu.now.effort == "high")
        #expect(menu.fast == false && menu.now.speed == .off)
        let fresh = NewChatDraft(workspace: model.workspace, cache: place.scope.cache)
        await fresh.load()
        #expect(fresh.choice == model.store.nextChatChoice)

        draft.remember(menu.pick(.fast(true)))
        draft.text = ComposerText("Only this draft")
        await draft.settled()
        let restored = NewChatDraft(workspace: model.workspace, cache: place.scope.cache)
        await restored.load()
        #expect(restored.choice?.speed == .fast && restored.text == draft.text)
        draft.discard()
        #expect(model.newChatMenu?.fast == false && model.sendOptions?.speed == .fast)
    }

    @Test func aMissedRefreshSendsTheSpeedShownInTheSavedMenu() async throws {
        let model = try await Place("chats-idle", chat: "brand-new").model
        await model.workspaces.loadAgentOptions(model.workspace)
        let list = try #require(model.workspaces.agentOptions(model.workspace))
        let options = try FixtureTransport.fieldOptions(model.workspace.workspaceID, scenario: "fast")
        list.retain(.options(options))
        model.store.picked = AgentChoice(agent: "claude", model: "claude-opus-5-5", permissionMode: "bypass")
        await list.reload { throw URLError(.timedOut) }
        #expect(list.missed && model.agentMenu?.fast == false)
        #expect(model.sendOptions?.speed == .off)
        model.choose(.fast(true))
        #expect(model.agentMenu?.fast == true && model.sendOptions?.speed == .fast)
    }

    @Test func aNewChatStandsOnTopUntilTheServerListsIt() async throws {
        let place = try await Place("chats-idle", chat: "brand-new"), model = place.model
        #expect(!model.isListed && model.listedChat.name == "New chat" && place.open.first == "brand-new" && place.open.count == 3)
        let words = SessionTitleMenu.words(model)
        #expect(words.title == "New chat" && words.place == SessionTitleMenu.title(model) && words.detail == model.row?.repository.repositoryName)
        #expect(model.isBlank)
        model.newChat()
        #expect(place.gone.isEmpty, "An empty new chat is there already")
        model.store.composer.text = ComposerText("Words")
        #expect(!model.isBlank)
        model.newChat()
        #expect(place.gone.count == 1 && place.gone.first != "brand-new")
    }

    @Test func aFirstMessageThatWaitsLeavesTheWorkspaceOnTop() async throws {
        let model = try await Place("chats-idle", chat: "brand-new").model
        #expect(SessionTitleMenu.words(model).title == "New chat")
        model.scope.chats.connectivity(online: false)
        try await model.store.sender.send("Read the results", options: SendOptions())
        #expect(model.store.sender.queue.entries.count == 1)
        let words = SessionTitleMenu.words(model)
        #expect(words.title == SessionTitleMenu.title(model) && !words.title.isEmpty)
        #expect(words.place == model.row?.repository.repositoryName && words.detail == model.listedChat.name)
    }

    @Test func aMessageCountsWhileItsPhotosGoUpAndAfterAStop() throws {
        var queue = ChatSendQueue()
        #expect(!SessionTitleMenu.holdsMessage(queue))
        queue.upload = WaitingUpload(target: .message, text: ComposerText("photo"), items: [], agent: .claude,
                                     model: nil, effort: nil, permissionMode: nil, preamble: nil)
        #expect(SessionTitleMenu.holdsMessage(queue))
        queue = ChatSendQueue()
        let request = CloudPromptRequest(chatId: "chat", userMessageId: "a", agentId: .claude,
                                         prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
        queue.enqueue(QueuedSend(try CloudPendingSend(request), id: "a", text: "hello", createdAt: .now))
        queue.begin("a")
        let receipt = try JSONDecoder().decode(CloudPromptReceipt.self, from: Data("""
        {"workspaceId":"00000000-0000-4000-8000-000000000001","chatId":"chat","userMessageId":"a","sequence":"7",
         "epoch":"3","acceptedAt":"2026-12-12T10:00:00.000Z","workspaceState":"asleep"}
        """.utf8))
        queue.settle("a", .accepted(receipt), at: .now)
        queue.stopped(through: "3")
        #expect(queue.entries.isEmpty && queue.stopping?.count == 1)
        #expect(SessionTitleMenu.holdsMessage(queue))
    }

    // MARK: Names

    @Test func aNewNameShowsAtOnceAndOnlyAChangedOneIsSent() async throws {
        let place = try await Place("chats-idle"), model = place.model
        await model.rename(try place.chat("bottom-bar"), to: "  Bar at the\nbottom ")?.value
        #expect(try place.chat("bottom-bar").title == "Bar at the bottom")
        #expect(model.rename(try place.chat("bottom-bar"), to: "Bar at the bottom ") == nil)
        #expect(model.rename(try place.chat("bottom-bar"), to: "  ") == nil)
        #expect(await place.told == ["rename bottom-bar Bar at the bottom"])
        #expect(model.work.problem == nil)
    }

    @Test func aRefusedNameGoesBackAndSaysSo() async throws {
        let place = try await Place("chats-idle"), model = place.model
        await place.server.refuse([CloudRefusal(status: 403, code: "workspace_read_only")])
        await model.rename(try place.chat("bottom-bar"), to: "Other")?.value
        #expect(try place.chat("bottom-bar").title == "Bottom bar")
        #expect(model.work.problem == "The chat couldn’t be renamed. Try again.")
    }

    /// Neither the change nor the list after it got through: the list still shows what the server has.
    @Test func offlineAChangeIsTakenBackToo() async throws {
        let place = try await Place("chats-idle"), model = place.model
        await place.server.goOffline()
        await model.rename(try place.chat("bottom-bar"), to: "Other")?.value
        #expect(try place.chat("bottom-bar").title == "Bottom bar")
        #expect(model.work.problem == "You’re offline. Try again when you’re connected.")
        await model.closeNow(try place.chat("bottom-bar"))
        #expect(place.open == [SessionSample.chatID, "bottom-bar"] && model.work.closed == nil)
    }

    // MARK: Closing

    @Test func aRestingChatClosesAtOnceAndCanComeBack() async throws {
        let place = try await Place("chats-idle"), model = place.model
        let chat = try place.chat("bottom-bar")
        await model.close(chat).value
        #expect(place.open == [SessionSample.chatID] && model.closedChats.map(\.id) == ["bottom-bar"])
        #expect(model.work.closed?.name == "Bottom bar" && model.work.question == nil && place.gone.isEmpty)

        await model.reopen(chat).value
        #expect(place.open == ["bottom-bar", SessionSample.chatID] && model.closedChats.isEmpty)
        #expect(model.work.closed == nil && place.gone == ["bottom-bar"])
        #expect(await place.told == ["close bottom-bar", "open bottom-bar"])
    }

    @Test func closingTheChatOnScreenGoesToTheLastOneUsed() async throws {
        let place = try await Place("chats") { $0.live = .idle }, model = place.model
        await model.close(model.listedChat).value
        #expect(place.gone == ["bottom-bar"] && model.isClosed)
    }

    @Test func closingTheOnlyChatStartsANewOne() async throws {
        let place = try await Place("chats-idle") { $0.otherChats = [] }, model = place.model
        await model.close(model.listedChat).value
        #expect(place.gone.count == 1 && model.isClosed)
        let next = try #require(place.gone.first)
        #expect(model.workspaces.isStarted(ChatCacheKey(workspace: model.workspace, chatID: next)))
    }

    @Test func aChatNeverSentIsJustLeft() async throws {
        let place = try await Place("chats-idle", chat: "brand-new"), model = place.model
        #expect(model.canClose(model.listedChat))
        await model.close(model.listedChat).value
        #expect(place.gone == [SessionSample.chatID] && model.work.closed == nil)
        #expect(await place.told.isEmpty)

        let alone = try await Place("chats-idle", chat: "brand-new") { $0.chat["archived"] = true; $0.otherChats = [] }
        #expect(!alone.model.canClose(alone.model.listedChat), "There is nothing to go to")
    }

    @Test func aWorkingChatAsksFirstAndThenStops() async throws {
        let place = try await Place("chats"), model = place.model
        let chat = model.listedChat
        await model.close(chat).value
        #expect(model.work.question == .close(chat) && place.open.count == 5)
        #expect(await place.told.isEmpty)

        await model.closeNow(chat)
        #expect(await place.told == ["stop \(SessionSample.chatID)", "close \(SessionSample.chatID)"])
        #expect(place.gone == ["bottom-bar"] && model.isClosed && model.work.closed?.id == chat.id)
    }

    /// The server hears a moment after the stop that nothing runs any more.
    @Test func closingWaitsForTheAgentToStop() async throws {
        let place = try await Place("chats-idle"), model = place.model
        let busy = CloudRefusal(status: 409, code: "session_busy"), key = try model.chatKey(place.chat("bottom-bar"))
        await place.server.refuse([busy, busy])
        try await model.workspaces.edit(key, .closed(true), patience: .seconds(20), pause: .milliseconds(1))
        #expect(await place.told == ["refused close bottom-bar", "refused close bottom-bar", "close bottom-bar"])
        #expect(model.closedChats.map(\.id) == ["bottom-bar"])
    }

    /// The next chat reads the list as it opens, while the closing still waits for the agent.
    @Test func aListReadMeanwhileDoesNotBringAClosingChatBack() async throws {
        let place = try await Place("chats-idle"), model = place.model
        let busy = CloudRefusal(status: 409, code: "session_busy"), key = try model.chatKey(place.chat("bottom-bar"))
        await place.server.refuse(Array(repeating: busy, count: 3))
        let closing = Task { try await model.workspaces.edit(key, .closed(true), patience: .seconds(20), pause: .milliseconds(100)) }
        while await place.told.isEmpty { try await Task.sleep(for: .milliseconds(1)) }
        await model.workspaces.loadSessions(in: model.workspace, fresh: true)
        #expect(await place.told.last == "refused close bottom-bar" && model.closedChats.map(\.id) == ["bottom-bar"])
        try await closing.value
        #expect(model.closedChats.map(\.id) == ["bottom-bar"])
    }

    @Test func anAgentThatGoesOnKeepsItsChatOpen() async throws {
        let place = try await Place("chats-idle"), model = place.model
        await place.server.refuse([CloudRefusal(status: 409, code: "session_busy")])
        await model.closeNow(try place.chat("bottom-bar"))
        #expect(place.open == [SessionSample.chatID, "bottom-bar"] && model.work.closed == nil)
        #expect(model.work.problem == "The agent still works in the chat, so it stays open. Stop the agent and try again.")
    }

    @Test func whereYouOnlyReadNothingIsChanged() async throws {
        let place = try await Place("chats-idle") { $0.workspace["readOnly"] = true }, model = place.model
        #expect(!model.canStartChat && !model.canEditChats && !model.canClose(model.listedChat))
        let older = try await Place("chats-idle") { $0.workspace["chatEdits"] = .null }
        #expect(older.model.canStartChat && !older.model.canEditChats && !older.model.canClose(older.model.listedChat))
    }

    // MARK: Archiving

    @Test func archivingLeavesTheScreenAndARefusalStays() async throws {
        let place = try await Place("chats"), model = place.model
        #expect(model.hasAgentAtWork)
        await place.server.refuse([CloudRefusal(status: 409, code: "busy")])
        await model.archive()
        #expect(!model.work.archived && model.work.problem == "The workspace couldn’t be archived. Try again." && !model.isArchived)
        await model.archive()
        #expect(model.work.archived && model.isArchived)
        #expect(!model.canStartChat && !model.canEditChats)
    }

    // MARK: What is looked up

    @Test func theWorkspacesFactsReadAsWords() async throws {
        let place = try await Place("workspace-details"), model = place.model
        let row = try #require(model.row)
        let source = try #require(SessionSource.all(row, pulls: model.work.pulls).first)
        #expect(source.repository == "example/zeros" && source.branch == "working-rows" && source.base == "main")
        #expect(source.page?.absoluteString == "https://github.com/example/zeros")
        #expect(source.request == "#1598, open" && source.pull?.url?.absoluteString == "https://github.com/example/zeros/pull/1598")
        #expect(SessionWorkspaceWords.state(row) == "Awake")
        let asleep = try await Place("chats-idle") { $0.workspace["state"] = "stopped" }
        #expect(SessionWorkspaceWords.state(try #require(asleep.model.row)) == "Asleep")
        #expect(SessionSource.all(try #require(asleep.model.row), pulls: asleep.model.work.pulls).first?.request == nil)
    }

    @Test func aTeammateGoesByTheirName() async throws {
        let place = try await Place("chats-idle") {
            $0.answers["members"] = ["members": [["id": "u2", "email": "grace@example.invalid", "display_name": "Grace"]]]
        }
        #expect(await place.model.workspaces.memberName("u2") == "Grace")
        #expect(await place.model.workspaces.memberName("u3") == nil)
    }

    @Test func theSavedMessageListLeavesOutHiddenHistory() async throws {
        let place = try await Place("chats-idle") {
            $0.messages = [.user("Keep this", id: "real"), .user("Boundary", ["resumeBoundary": true]),
                           .user("Private note", ["localNote": ["id": "note"]]), .user("Quiet", ["display": "quiet"]),
                           .user("Withdrawn", ["retracted": true])]
        }
        await place.model.store.open()
        #expect(SessionOwnMessage.held(in: place.model.page).map(\.id) == ["real"])
    }

    @Test func theMessageLabelKeepsWordsBeyondThePreview() {
        let words = String(repeating: "long note ", count: 70) + "last word"
        let message = SessionOwnMessage(id: "note", text: words, date: nil)
        #expect(message.label == words)
    }

    @Test func yourMessagesComeFromTheServerElseFromWhatIsHeld() async throws {
        let place = try await Place("own-messages"), model = place.model
        let sent = try await model.workspaces.sentMessages(model.key).map(SessionOwnMessage.init)
        #expect(sent.count == 6 && sent.first?.text == "how does the run stream loader work on iOS?")
        await model.store.open()
        let held = SessionOwnMessage.held(in: model.page)
        #expect(held.map(\.id) == sent.map(\.id) && held.map(\.text) == sent.map(\.text))
        #expect(SessionOwnMessage(id: "a", text: "one\n\n  two ", date: nil).text == "one two")
        #expect(SessionOwnMessage(id: "a", text: " \n", date: nil).text == "Photo or file")
    }

    // MARK: Words

    @Test func daysReadAsPeopleSayThem() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Europe/Berlin"))
        calendar.locale = Locale(identifier: "en_GB")
        func day(_ year: Int, _ month: Int, _ day: Int, _ hour: Int = 12, _ minute: Int = 0) throws -> Date {
            try #require(calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: minute)))
        }
        let now = try day(2026, 12, 26, 0, 30)
        #expect(SessionDay.words(try day(2026, 12, 26, 0, 5), now: now, calendar: calendar) == "Today")
        #expect(SessionDay.words(try day(2026, 12, 25, 23, 59), now: now, calendar: calendar) == "Yesterday")
        #expect(SessionDay.words(try day(2026, 12, 25, 1), now: now, calendar: calendar, inside: true) == "yesterday")
        #expect(SessionDay.words(try day(2026, 12, 24), now: now, calendar: calendar) == "24 December")
        #expect(SessionDay.words(try day(2025, 12, 24), now: now, calendar: calendar) == "24 December 2025")
        let moment = SessionDay.moment(try day(2026, 12, 24, 9, 12), now: now, calendar: calendar)
        #expect(moment.hasPrefix("24 December, ") && moment.hasSuffix("9:12"))
    }

    @Test func aFileHasTheChatsNameWithoutWhatSplitsPaths() throws {
        #expect(SessionTranscriptFile.name("Working rows") == "Working rows.md")
        #expect(SessionTranscriptFile.name("a/b: c?\nd") == "a-b- c--d.md")
        #expect(SessionTranscriptFile.name("  ..") == "Chat.md" && SessionTranscriptFile.name("") == "Chat.md")
        #expect(SessionTranscriptFile.name(String(repeating: "a", count: 200)).count == 63)
        let folder = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = try SessionTranscriptFile.write("# Chat", title: "First", in: folder)
        #expect(try String(contentsOf: file, encoding: .utf8) == "# Chat")
        let next = try SessionTranscriptFile.write("# Next", title: "Second", in: folder)
        #expect(!FileManager.default.fileExists(atPath: file.path) && FileManager.default.fileExists(atPath: next.path))
    }
}
