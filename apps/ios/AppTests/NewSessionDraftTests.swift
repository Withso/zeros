import Foundation
import Testing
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
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.text = "already in the chat"
        #expect(draft.send(in: scope))
        let message = try #require(draft.pending?.messages.first)
        #expect(draft.pending?.request == request)
        let chat = try #require(await draft.attempt?.value)
        await draft.settled()
        let store = try #require(scope.chats.store(for: chat))
        await store.sender.posting?.value

        // Simulate termination in the interval between the queue commit and releasing the create receipt.
        try await cache.save(intent, account: scope.key.account, organizationID: scope.key.organizationID)
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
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
        await next.settled()
        #expect(next.text == "original\n\nsecond\n\nnew typing")
        #expect(next.attachments.first?.ready?.content == .text("contents"))
        next.reconcile(try projects(scope))
        #expect(next.send(in: back))
        #expect(Array(next.pending?.messages.prefix(2).map(\.id) ?? []) == ids)
        #expect(next.pending?.messages.map(\.text) == ["original", "second", "new typing"])
        #expect(await next.attempt?.value != nil)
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
