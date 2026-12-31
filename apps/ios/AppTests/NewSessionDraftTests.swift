import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct NewSessionDraftTests {
    private let cache = GRDBChatCache.inMemory()
    private let server = FixtureTransport()

    private func launch() async throws -> OrganizationStores {
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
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
        back.newWorkspace.reconcile(try projects(back))
        let next = try #require(await back.newWorkspace.create(in: back))
        #expect(next.workspace != chat.workspace)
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
