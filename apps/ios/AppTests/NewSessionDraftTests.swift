import Foundation
import Testing
import UniformTypeIdentifiers
import ZerosCore
@testable import Zeros

@MainActor
struct NewSessionDraftTests {
    private let cache = GRDBChatCache.inMemory()
    private let server = FixtureTransport()

    private func launch(_ transport: (any ShellTransport)? = nil) async throws -> OrganizationStores {
        let app = AppDependencies(transport: transport ?? server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        scope.organization = { [identity = app.session.identity] in identity.value?.organizations.first }
        await scope.newWorkspace.settled()
        await scope.workspaces.loadRepositories()
        return scope
    }

    private func projects(_ scope: OrganizationStores) throws -> [RepositoryChoice] {
        guard case .listing(let list) = scope.workspaces.repositories.value else { throw ShellError.missingFixture }
        return try #require(list.repositories)
    }

    enum DuringFinish: CaseIterable, Sendable { case unchanged, chooseProject, changeBranch, lostAccess, sent }

    @Test(arguments: DuringFinish.allCases)
    func dictationFinishesAfterClose(_ change: DuringFinish) async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        let project = try projects(scope)[0]
        if change != .chooseProject { draft.choose(project) }
        let screen = UUID()
        draft.presenting = screen
        draft.text = "reply here."
        draft.selection = NSRange(location: 10, length: 0)
        let engine = VoiceInputTests.ScriptedEngine()
        let voice = VoiceInput { engine }
        await voice.start()
        engine.onEvent?(.words("Yes", isFinal: false))
        engine.settlesOnFinish = "Yes"

        // The finish cannot resume on the main actor until we yield it below.
        let finish = try #require(draft.finishDictation(voice, on: screen, in: scope))
        #expect(voice.phase == .finishing)
        #expect(draft.finishDictation(voice, on: screen, in: scope) == nil)
        draft.presenting = nil
        let selected = NSRange(location: 4, length: 5)
        switch change {
        case .unchanged: break
        case .chooseProject, .changeBranch:
            draft.presenting = UUID()
            draft.text = "new words"
            draft.selection = selected
            if change == .chooseProject { draft.choose(project) }
            else { draft.branch = "release/2.0" }
        case .lostAccess:
            scope.organization = { nil }
        case .sent:
            try #require(draft.send(in: scope))
            draft.text = "next draft"
        }
        await finish.value
        switch change {
        case .unchanged:
            #expect(draft.text == "reply here yes.")
            #expect(draft.selection == NSRange(location: 14, length: 0))
        case .chooseProject, .changeBranch:
            #expect(draft.text == "new words yes")
            #expect(draft.selection == selected)
            #expect(draft.repository?.id == project.id)
            if change == .changeBranch { #expect(draft.branch == "release/2.0") }
        case .lostAccess:
            #expect(draft.text == "reply here.")
        case .sent:
            #expect(draft.text == "next draft")
            _ = await draft.attempt?.value
        }
    }

    @Test func closeDuringVoiceBarFinishKeepsOneInsertion() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        let screen = UUID()
        draft.presenting = screen
        draft.text = "reply here."
        draft.selection = NSRange(location: 10, length: 0)
        let engine = VoiceInputTests.ScriptedEngine()
        let voice = VoiceInput { engine }
        await voice.start()
        engine.holdsFinish = true
        engine.settlesOnFinish = "Yes"
        let keep = draft.dictationInsertion(on: screen, in: scope)
        let tick = Task { keep(await voice.finish()) }
        while engine.held == nil { await Task.yield() }
        #expect(draft.finishDictation(voice, on: screen, in: scope) == nil)
        draft.presenting = nil
        engine.release()
        await tick.value
        #expect(draft.text == "reply here yes.")
        #expect(draft.selection == NSRange(location: 14, length: 0))
        #expect(draft.pending == nil)
    }

    @Test func staleRestoreKeepsNewEditsAndFiles() async throws {
        let scope = try await launch()
        let rows = try projects(scope)
        let draft = scope.newWorkspace
        draft.choose(rows[0])
        draft.branch = "release/2.0"
        draft.picked = AgentChoice(agent: "codex", model: "gpt-5.5", effort: "high", permissionMode: "bypass")
        draft.text = "saved"
        draft.restore([PromptAttachment(id: "first", name: "a.md", content: .text("contents"))])
        await draft.settled()

        let next = WorkspaceDraft(journal: cache, owner: scope.key)
        next.loadDraft()
        next.text = "newer"
        next.restore([PromptAttachment(id: "second", name: "b.txt", content: .text("more"))])
        await next.settled()
        next.reconcile(rows)
        #expect(next.text == "newer")
        #expect(next.attachments.map(\.id) == ["first", "second"])
        #expect(next.attachments.first?.ready?.content == .text("contents"))
        #expect(next.repository?.id == rows[0].id && next.branch == "release/2.0")
        #expect(next.picked?.agent == "codex" && next.picked?.effort == "high")
        next.choose(rows[1])
        #expect(next.branch == nil && next.text == "newer")
        await next.settled()
        let again = try await launch().newWorkspace
        again.reconcile(rows)
        #expect(again.repository?.id == rows[1].id && again.text == "newer")
        #expect(again.attachments.count == 2)
        again.reconcile([])
        #expect(again.repository == nil && !again.canCreate)
        again.reconcile([rows[0]])
        #expect(again.repository?.id == rows[0].id && again.text == "newer")
    }

    @Test func interruptedCreateRestoresWithoutPostingAndReusesReceipt() async throws {
        let scope = try await launch()
        let notes = try #require(try projects(scope).first { $0.repository == "example/notes" })
        let draft = scope.newWorkspace
        draft.choose(notes)
        draft.text = "First message"
        draft.pendingShown = true
        #expect(await draft.create(in: scope) == nil)
        await draft.settled()
        let key = try await cache.createIntent(scope.key.account, organizationID: scope.key.organizationID).key
        #expect(key != nil)
        let restored = try await launch()
        restored.newWorkspace.reconcile(try projects(restored))
        #expect(restored.newWorkspace.text == "First message")
        #expect(restored.newWorkspace.attempt == nil && restored.newWorkspace.pending == nil)
        #expect(try await cache.createIntent(scope.key.account, organizationID: scope.key.organizationID).key == key)
        let chat = try #require(await restored.newWorkspace.create(in: restored))
        #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
        await restored.newWorkspace.settled()
        let after = try await launch()
        after.newWorkspace.reconcile(try projects(after))
        #expect(after.newWorkspace.text.isEmpty && after.newWorkspace.repository?.id == notes.id)
    }

    @Test func interruptedHandoffDoesNotRestoreAQueuedMessage() async throws {
        let scope = try await launch()
        let project = try projects(scope)[0]
        var intent = CloudCreateIntent()
        let request = CloudWorkspaceCreateRequest(organizationId: scope.key.organizationID, repository: project.repository)
        let key = intent.key(for: request) { UUID().uuidString.lowercased() }
        try await cache.save(intent, account: scope.key.account, organizationID: scope.key.organizationID)
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
        let waiting = PendingMessage(id: UUID().uuidString.lowercased(), text: "already in the chat", attachments: [])
        _ = try await disk.save(NewSessionSnapshot(text: "", attachments: [], repository: project.id, waiting: [waiting]), copied: [])
        let restarted = try await launch()
        let draft = restarted.newWorkspace
        draft.reconcile(try projects(restarted))
        #expect(draft.send(in: restarted, checking: true))
        let message = try #require(draft.pending?.messages.first)
        #expect(message == waiting)
        #expect(draft.pending?.request == request)
        let chat = try #require(await draft.attempt?.value)
        await draft.settled()
        let store = try #require(restarted.chats.store(for: chat))
        await store.sender.posting?.value

        // Simulate termination in the interval between the queue commit and releasing the create receipt.
        try await cache.save(intent, account: scope.key.account, organizationID: scope.key.organizationID)
        let saved = NewSessionSnapshot(text: "newer", attachments: [], repository: project.id, choice: nil,
                                       waiting: [message], destination: chat, receipt: key)
        _ = try await disk.save(saved, copied: [])
        let back = try await launch()
        #expect(back.newWorkspace.text == "newer" && back.newWorkspace.attempt == nil)
        #expect(await server.sentAttachments.count == 1)
        await store.sender.refreshDelivered()
        #expect(try await cache.sendQueue(chat).unsettled.isEmpty)
        let twice = try await launch()
        #expect(twice.newWorkspace.text == "newer" && twice.newWorkspace.attempt == nil)
        #expect(await server.sentAttachments.count == 1)
        twice.newWorkspace.reconcile(try projects(twice))
        let next = try #require(await twice.newWorkspace.create(in: twice))
        #expect(next.workspace != chat.workspace)
    }

    @Test func waitingMessagesPrecedeTypingDuringRestoreAndKeepTheirIDs() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[1])
        draft.pendingShown = true
        draft.text = "original"
        draft.restore([PromptAttachment(id: "first", name: "first.txt", content: .text("contents"))])
        #expect(draft.send(in: scope))
        draft.text = "second"
        draft.queue(in: scope)
        let ids = try #require(draft.pending?.messages.map(\.id))
        #expect(await draft.attempt?.value == nil)
        await draft.settled()

        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let back = try #require(app.session.scope)
        let next = back.newWorkspace
        next.text = "new typing"
        next.selection = NSRange(location: 4, length: 6)
        await next.settled()
        // Typing during recovery belongs to the next draft. Only the original queue is checked.
        #expect(next.text == "new typing")
        #expect(next.selection == (next.text as NSString).range(of: "typing"))
        #expect(next.attachments.isEmpty)
        next.reconcile(try projects(scope))
        #expect(!next.send(in: back))
        #expect(next.send(in: back, checking: true))
        #expect(next.pending?.messages.map(\.id) == ids)
        #expect(next.pending?.messages.map(\.text) == ["original", "second"])
        #expect(next.pending?.messages.first?.attachments.first?.content == .text("contents"))
        #expect(await next.attempt?.value != nil)
        #expect(next.text == "new typing")
    }

    @Test func followUpIsDurableWhenTheSessionOpens() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[0])
        draft.pendingShown = true
        draft.text = "send this"
        #expect(draft.send(in: scope))
        draft.text = "keep this"
        draft.restore([PromptAttachment(id: "notes", name: "notes.txt", content: .text("copy me"))])
        let chat = try #require(await draft.attempt?.value)
        let saved = try #require(try await cache.attachments.draft(chat))
        #expect(saved.text.string == "keep this")
        #expect(saved.items.map(\.file) == ["notes"])
        let file = try #require(cache.attachments.url("notes", in: chat))
        #expect(try Data(contentsOf: file) == Data("copy me".utf8))
        #expect(draft.attachments.isEmpty && draft.text.isEmpty)
    }

    @Test func failedFollowUpFileStaysWithTheOrganization() async throws {
        let transport = CreationReplies(server)
        let scope = try await launch(transport)
        let workspace = scope.key.workspace("99999999-aaaa-4999-8999-000000000001")
        await transport.interrupt(atCreate: false) {
            try? await cache.attachments.purge(workspace)
        }
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[0])
        draft.pendingShown = true
        draft.text = "first prompt"
        #expect(draft.send(in: scope))
        draft.text = "follow up"
        draft.restore([PromptAttachment(id: "notes", name: "notes.txt", content: .text("keep me"))])
        _ = await draft.attempt?.value
        await draft.settled()
        #expect(draft.text == "follow up" && draft.attachments.first?.ready?.content == .text("keep me"))
        let back = try await launch()
        #expect(back.newWorkspace.text == "follow up")
        #expect(back.newWorkspace.attachments.first?.ready?.content == .text("keep me"))
    }

    @Test func failedWriteSurvivesSwitchingAwayAndBack() async throws {
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let first = try #require(app.session.scope)
        await first.newWorkspace.settled()
        first.newWorkspace.text = "the updated words"
        first.newWorkspace.restore([PromptAttachment(id: "notes", name: "notes.txt", content: .text("saved locally")),
                                    PromptAttachment(id: "../bad", name: "broken.txt", content: .text("cannot save"))])
        await first.newWorkspace.settled()
        #expect(first.newWorkspace.storageProblem)
        app.session.select(app.session.organizations[1].id)
        #expect(app.session.scope?.newWorkspace.text == "")
        app.session.select(first.key.organizationID)
        let again = try #require(app.session.scope?.newWorkspace)
        await again.settled()
        #expect(again.text == "the updated words" && again.attachments.count == 2)
        again.removeAttachment("../bad")
        await again.settled()
        #expect(!again.storageProblem)
        let after = try await launch()
        #expect(after.newWorkspace.attachments.first?.ready?.content == .text("saved locally"))
        #expect(after.newWorkspace.text == "the updated words")
    }

    @Test func missingMembershipNeverCreates() async throws {
        let scope = try await launch()
        scope.organization = { nil }
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[0])
        draft.text = "keep me"
        #expect(!draft.send(in: scope))
        #expect(draft.text == "keep me" && draft.attempt == nil)
    }

    @Test func rightsLostDuringCreateOrOptionsKeepTheMessage() async throws {
        for atCreate in [true, false] {
            let transport = CreationReplies(server)
            let scope = try await launch(transport)
            let identity = try await server.identity(for: FixtureTransport.account)
            let original = try #require(identity.organizations.first)
            var fields = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(original)) as? [String: Any])
            if atCreate { fields["seat"] = "hold" }
            else { fields["workspaceCapabilities"] = ["cloud": false, "local": true] }
            let denied = try JSONDecoder().decode(CloudOrganizationSummary.self, from: JSONSerialization.data(withJSONObject: fields))
            await transport.interrupt(atCreate: atCreate) { scope.organization = { denied } }
            let draft = scope.newWorkspace
            draft.choose(try projects(scope)[0])
            draft.text = "do not post"
            #expect(await draft.create(in: scope) == nil)
            #expect(draft.text == "do not post")
            #expect(await server.sentAttachments.isEmpty)
        }
    }

    @Test(arguments: ["claude", "codex"])
    func firstMessageWaitsForTheDestinationsModelRead(_ agent: String) async throws {
        let transport = CreationReplies(server)
        let scope = try await launch(transport)
        let workspaces = scope.workspaces
        await workspaces.load()
        let source = try #require(workspaces.agentSource)
        await workspaces.loadAgentOptions(source)
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[0])
        draft.branch = "release/2.0"
        let model = agent == "claude" ? "claude-opus-5-5" : "gpt-5.5"
        draft.picked = AgentChoice(agent: agent, model: model, effort: "high", permissionMode: "bypass")
        draft.text = "make the empty state one short line"
        draft.pendingShown = true

        // The workspace appears on Home while its creation reply is returning. The
        // page starts its model read before the handoff gets to the very same key.
        let release = AsyncStream<Void>.makeStream()
        defer { release.continuation.finish() }
        await transport.interrupt(atCreate: true) {
            await workspaces.load()
            guard let destination = workspaces.agentSource, destination != source else {
                Issue.record("Expected the new workspace to supply the page choices")
                return
            }
            await transport.interrupt(atCreate: false) { for await _ in release.stream {} }
            Task { await workspaces.loadAgentOptions(destination) }
            let deadline = ContinuousClock.now + .seconds(5)
            while workspaces.agentOptions(destination) == nil && ContinuousClock.now < deadline { await Task.yield() }
            #expect(workspaces.agentOptions(destination)?.loading == true)
        }
        try #require(draft.send(in: scope))
        let first = try #require(draft.pending?.messages.first)
        let deadline = ContinuousClock.now + .seconds(5)
        while draft.pending?.made == false && ContinuousClock.now < deadline { await Task.yield() }
        try #require(draft.pending?.made == true)
        await draft.settled()
        struct Transfer: Decodable { let destination: ChatCacheKey }
        let saved = try #require(try await cache.savedRead("newSession.v1", in: .organization(scope.key.organizationID),
                                                          of: scope.key.account))
        let chat = try JSONDecoder().decode(Transfer.self, from: saved.value).destination
        let store = try #require(scope.chats.store(for: chat))
        while store.picked == nil && draft.pending?.messages.first != nil && ContinuousClock.now < deadline {
            await Task.yield()
        }
        #expect(workspaces.agentOptions(chat.workspace)?.loading == true)
        #expect(store.picked?.model == model)
        #expect(draft.pending?.messages.first?.id == first.id)
        #expect(await transport.posts.isEmpty)
        release.continuation.finish()

        #expect(await draft.attempt?.value == chat)
        await store.sender.posting?.value
        #expect(store.draft.isEmpty)
        #expect(store.picked == draft.picked)
        let posts = await transport.posts
        try #require(posts.count == 1)
        let request = try JSONDecoder().decode(CloudPromptRequest.self, from: posts[0])
        #expect(request.chatId == chat.chatID && request.userMessageId == first.id)
        #expect(request.agentId.rawValue == agent && request.model == model && request.effort == "high")
        #expect(PromptAttachment.recover(request).text == first.text)
        #expect(store.sender.queue.delivered?.id == first.id)
    }

    @Test func noEligibleDestinationModelKeepsTheFirstMessageUnsent() async throws {
        let transport = CreationReplies(server)
        await transport.offerNoModels()
        let scope = try await launch(transport)
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[0])
        draft.text = "keep this until a model is available"
        draft.pendingShown = true
        let chat = try #require(await draft.create(in: scope))
        let store = try #require(scope.chats.store(for: chat))
        #expect(store.sendOptions(scope.workspaces.agentOptions(chat.workspace)?.value) == nil)
        #expect(store.draft == "keep this until a model is available")
        #expect(try await cache.attachments.draft(chat)?.text.string == store.draft)
        #expect(store.sender.queue.entries.isEmpty)
        #expect(await transport.posts.isEmpty)
    }

    @Test func missingExplicitChoiceNeverPostsWithADifferentProvider() async throws {
        let transport = CreationReplies(server)
        await transport.disconnect()
        let scope = try await launch(transport)
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[0])
        draft.text = "ask the selected agent"
        draft.picked = AgentChoice(agent: "codex", model: "gpt-5.5", effort: "high", permissionMode: "bypass")
        if let chat = await draft.create(in: scope) {
            let store = try #require(scope.chats.store(for: chat))
            await store.sender.posting?.value
            #expect(store.picked?.agent == "codex")
        } else {
            #expect(draft.text == "ask the selected agent")
        }
        #expect(draft.picked?.agent == "codex" && draft.picked?.model == "gpt-5.5")
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func missingModelDoesNotPostTheDefault() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[0])
        draft.text = "keep this model"
        draft.picked = AgentChoice(agent: "claude", model: "claude-retired", permissionMode: "bypass")
        #expect(await draft.create(in: scope) == nil)
        #expect(draft.text == "keep this model" && draft.picked?.model == "claude-retired")
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func switchingOwnersDoesNotLeakAndPurgeFencesLateEdits() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        draft.text = "private"
        await draft.settled()
        let account = scope.key.account
        for key in [OrganizationKey(account: account, organizationID: UUID().uuidString),
                    OrganizationKey(account: .init(environment: "other", accountID: account.accountID),
                                    organizationID: scope.key.organizationID),
                    OrganizationKey(account: .init(environment: account.environment, accountID: UUID().uuidString),
                                    organizationID: scope.key.organizationID)] {
            let outside = WorkspaceDraft(journal: cache, owner: key)
            outside.loadDraft()
            await outside.settled()
            #expect(outside.text.isEmpty && outside.attachments.isEmpty)
        }
        scope.invalidate()
        draft.text = "late"
        await draft.settled()
        let back = try await launch()
        #expect(back.newWorkspace.text == "private")
        back.invalidate()
        try await cache.purgeOrganizations(of: account, keeping: [])
        let rejoined = try await launch()
        #expect(rejoined.newWorkspace.text.isEmpty)
        rejoined.newWorkspace.text = "after rejoining"
        await rejoined.newWorkspace.settled()
        rejoined.invalidate()
        try await cache.purge(account)
        try await cache.activate(account)
        #expect(try await launch().newWorkspace.text.isEmpty)
    }

    @Test func storageRefusalKeepsTheOriginalMessage() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        draft.choose(try projects(scope)[0])
        draft.text = "do not lose this"
        try await cache.purge(scope.key.account)
        #expect(await draft.create(in: scope) == nil)
        #expect(draft.failure == .notSaved && draft.text == "do not lose this")
        #expect(await server.sentAttachments.isEmpty)
    }
}

private extension NewSessionDraftTests {
    /// Disconnect after the journal accepts the prompt, before the first dispatch.
    func queuedFirstMessage(_ transport: CreationReplies, photo: Bool = false) async throws -> (ChatCacheKey, String) {
        let scope = try await launch(transport)
        let draft = scope.newWorkspace
        let saved = scope.chats.savedQueue
        scope.chats.savedQueue = { sender in
            saved(sender)
            if sender.queue.entries.first?.state == .waiting { sender.pathOnline = false }
        }
        draft.choose(try projects(scope)[0])
        draft.pendingShown = true
        draft.text = "first message"
        let gate = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish() }
        if photo {
            await transport.holdUploads(until: gate.stream)
            draft.restore([PromptAttachment(id: "photo", name: "Photo.jpg",
                                            content: .image(Data(count: 400 * 1024), mimeType: "image/jpeg"))])
        }
        #expect(draft.send(in: scope))
        let original = try #require(draft.pending?.messages.first?.id)
        let chat = try #require(await draft.attempt?.value)
        let store = try #require(scope.chats.store(for: chat))
        if photo {
            let composer = store.composer
            #expect(composer.isLeaving)
            composer.text = ComposerText("first message plus later words")
            await composer.settled()
            // Cut the old session off in the actual queue save callback. The field is still on
            // disk, and no later task from this launch gets to clear it.
            scope.chats.savedQueue = { [weak store] sender in
                saved(sender)
                if sender.queue.entries.first?.id == original { store?.invalidate(keepingDraft: true) }
            }
            gate.continuation.finish()
            let deadline = ContinuousClock.now + .seconds(5)
            while composer.isLeaving && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
            #expect(!composer.isLeaving)
            await composer.settled()
            let interrupted = try #require(try await composer.files.draft(chat))
            #expect(interrupted.items.map(\.id) == ["photo"])
            #expect(interrupted.text.string == "first message plus later words")
        }
        await store.sender.posting?.value
        await draft.settled()
        let queue = try await cache.sendQueue(chat)
        #expect(queue.entries.map(\.id) == [original])
        #expect(queue.entries.first?.state == .waiting)
        #expect(await transport.posts.isEmpty)
        return (chat, original)
    }
}

extension NewSessionDraftTests {
    @Test func uploadedFirstPhotoBelongsToTheQueueAcrossTwoLaunches() async throws {
        let transport = CreationReplies(server)
        let (chat, original) = try await queuedFirstMessage(transport, photo: true)
        let row = try #require(try await cache.sendQueue(chat).entries.first)
        #expect(row.upload?.id == original)
        #expect(row.upload?.items.map(\.id) == ["photo"])
        #expect(row.upload?.items.first?.file == "photo")
        let request = try JSONDecoder().decode(CloudPromptRequest.self, from: row.body)
        #expect(request.userMessageId == original)
        #expect(row.upload?.text.string == "first message")
        let again = try await launch(transport)
        await again.chats.restoreDrafts()
        await again.chats.resumeSaved()
        let store = try #require(again.chats.store(for: chat))
        await store.sender.refreshDelivered()
        #expect(try await cache.sendQueue(chat).unsettled.isEmpty)
        let field = try #require(try await cache.attachments.draft(chat))
        #expect(field.items.isEmpty && field.text.string == " plus later words")
        let twice = try await launch(transport)
        await twice.chats.restoreDrafts()
        await twice.chats.resumeSaved()
        let next = try #require(twice.chats.store(for: chat))
        await next.composer.load()
        #expect(next.composer.text.string == " plus later words" && next.composer.items.isEmpty)
        #expect(await transport.posts == [row.body])
        #expect(await server.sentAttachments == [["Photo.jpg"]])
    }

    @Test func failedInitialReadThenTypingAndRetryKeepsWaitingMessagesAndFiles() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        let project = try #require(try projects(scope).first { $0.repository == "example/notes" })
        draft.choose(project)
        draft.pendingShown = true
        draft.text = "first"
        draft.restore([PromptAttachment(id: "one", name: "one.txt", content: .text("one"))])
        #expect(draft.send(in: scope))
        draft.text = "second"
        draft.queue(in: scope)
        draft.text = "unsent"
        draft.restore([PromptAttachment(id: "two", name: "two.txt", content: .text("two"))])
        let ids = try #require(draft.pending?.messages.map(\.id))
        #expect(await draft.attempt?.value == nil)
        await draft.settled()
        let key = scope.key, owner = SavedReadScope.organization(key.organizationID)
        let intent = try await cache.createIntent(key.account, organizationID: key.organizationID)
        let saved = try #require(try await cache.savedRead("newSession.v1", in: owner, of: key.account))
        try await cache.save([SavedReadChange("newSession.v1", in: owner, value: Data())], of: key.account, at: Date())
        let next = try await launch().newWorkspace
        #expect(next.storageProblem && !next.loadedDraft)
        next.text = "typed while unreadable"
        next.selection = NSRange(location: next.text.utf16.count, length: 0)
        next.restore([PromptAttachment(id: "three", name: "three.txt", content: .text("three"))])
        try await cache.save([SavedReadChange("newSession.v1", in: owner, value: saved.value)], of: key.account, at: Date())
        next.retrySaving()
        await next.settled()
        #expect(!next.storageProblem && next.loadedDraft)
        #expect(next.selection == NSRange(location: next.text.utf16.count, length: 0))
        let restored = try await launch()
        let back = restored.newWorkspace
        #expect(back.text == "unsent\n\ntyped while unreadable")
        #expect(back.attachments.compactMap { $0.ready?.id } == ["two", "three"])
        let record = try #require(try await NewSessionStorage(cache: cache, owner: key).load())
        #expect(record.waiting.map(\.id) == ids)
        #expect(record.waiting.map(\.text) == ["first", "second"])
        #expect(record.waiting.flatMap(\.attachments).map(\.id) == ["one"])
        #expect(record.attempt?.intent == intent)
        #expect(record.repository == project.id)
        #expect(intent.key != nil && intent.request?.repository == project.repository)
        #expect(try await cache.createIntent(key.account, organizationID: key.organizationID) == intent)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test(arguments: ["hold", "cloudOff", "duringLookup", "duringSave"])
    func restartChecksAccessThroughDispatch(_ change: String) async throws {
        let transport = CreationReplies(server)
        let (chat, original) = try await queuedFirstMessage(transport)
        let body = try #require(try await cache.sendQueue(chat).entries.first?.body)
        let identity = try await server.identity(for: FixtureTransport.account)
        var fields = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(identity)) as? [String: Any])
        var organizations = try #require(fields["organizations"] as? [[String: Any]])
        if change == "cloudOff" { organizations[0]["workspaceCapabilities"] = ["cloud": false, "local": true] }
        else { organizations[0]["seat"] = "hold" }
        fields["organizations"] = organizations
        let denied = try JSONDecoder().decode(CloudMeResponse.self, from: JSONSerialization.data(withJSONObject: fields))
        let app = AppDependencies(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        let atStart = change == "hold" || change == "cloudOff"
        await transport.serve(atStart ? denied : identity)
        await app.session.open()
        let scope = try #require(app.session.scope)
        if change == "duringLookup" {
            await transport.serve(denied)
            await transport.interrupt(atCreate: false) { await app.session.open(fresh: true) }
        } else if change == "duringSave" {
            let saved = scope.chats.savedQueue
            scope.chats.savedQueue = { sender in
                saved(sender)
                if sender.queue.entries.first?.state == .sending { scope.organization = { denied.organizations.first } }
            }
        }
        await scope.chats.restoreDrafts()
        await scope.chats.resumeSaved()
        let store = try #require(scope.chats.store(for: chat))
        #expect(!scope.canStartWorkspace)
        #expect(await transport.posts.isEmpty)
        let kept = try #require(try await cache.sendQueue(chat).entries.first)
        #expect(kept.id == original && kept.body == body && kept.state == .waiting)

        await transport.interrupt(atCreate: false) {}
        if change == "duringSave" {
            scope.chats.savedQueue = { _ in }
            scope.organization = { identity.organizations.first }
        }
        await transport.serve(identity)
        await app.session.open(fresh: true)
        await store.sender.posting?.value
        #expect(await transport.posts == [body])
        await store.sender.connectivityReturned()
        #expect(await transport.posts == [body])
        #expect(store.sender.queue.delivered?.id == original)
    }
}

extension NewSessionDraftTests {
    @Test func pastedFilesKeepTheirSlotsDespiteLateCompletionAndRemoval() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        let gate = AsyncStream<Void>.makeStream()
        func file(_ name: String, delayed: Bool) -> NSItemProvider {
            let provider = NSItemProvider()
            provider.suggestedName = name
            provider.registerDataRepresentation(forTypeIdentifier: UTType.utf8PlainText.identifier, visibility: .all) { done in
                Task {
                    if delayed { for await _ in gate.stream {} }
                    done(Data(name.utf8), nil)
                }
                return nil
            }
            return provider
        }
        draft.text = "plain words"
        draft.pasteFiles([file("one.txt", delayed: true), file("remove.txt", delayed: true), file("two.txt", delayed: false)])
        let ids = draft.attachments.map(\.id)
        try #require(ids.count == 3)
        draft.removeAttachment(ids[1])
        let deadline = ContinuousClock.now + .seconds(5)
        while draft.attachments.last?.ready == nil && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(draft.attachments.first?.state == .preparing)
        #expect(draft.attachments.last?.ready?.content == .text("two.txt"))
        gate.continuation.finish()
        while draft.attachments.first?.ready == nil && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        await draft.settled()
        let back = try await launch().newWorkspace
        #expect(back.text == "plain words")
        #expect(back.attachments.map(\.id) == [ids[0], ids[2]])
        #expect(back.attachments.compactMap { $0.ready?.name } == ["one.txt", "two.txt"])
    }
}
