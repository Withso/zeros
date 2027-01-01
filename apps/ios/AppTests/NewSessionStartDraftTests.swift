import Foundation
import Testing
import UIKit
import ZerosCore
@testable import Zeros

@MainActor
struct NewSessionStartDraftTests {
    @Test func interruptedSaveRestoresOnlyTheMatchingOwnersStart() async throws {
        let cache = GRDBChatCache.inMemory()
        let app = AppDependencies(transport: FixtureTransport(), credentials: { FixtureTransport.account },
                                  cache: cache, now: Date.init, uuid: UUID.init)
        await app.session.open()
        let first = try #require(app.session.scope)
        await first.newWorkspace.settled()
        await first.workspaces.loadRepositories()
        guard case .listing(let list) = first.workspaces.repositories.value else { throw ShellError.missingFixture }
        let choices = try #require(list.repositories)
        let project = try #require(choices.first)
        let draft = first.newWorkspace
        draft.choose(project)
        let key = NewSessionStart.Scope(organizationID: first.key.organizationID, projectID: project.projectId,
                                        repository: project.repository)
        await first.workspaces.starts.load(key, pulls: true)
        let pull = try #require(first.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        let start = NewSessionStart(scope: key, selected: nil).choosing(pull).merging(into: "trunk")
        draft.text = "Keep this change"
        draft.pickStart(start, in: first)
        #expect(draft.start == start && draft.branch == nil)
        draft.restore([PromptAttachment(id: "note", name: "note.txt", content: .text("keep")),
                       PromptAttachment(id: "../bad", name: "broken.txt", content: .text("cannot save"))])
        await draft.settled()
        #expect(draft.storageProblem)
        app.session.select(app.session.organizations[1].id)
        let other = try #require(app.session.scope)
        await other.newWorkspace.settled()
        #expect(other.newWorkspace.start == nil && other.newWorkspace.text.isEmpty)
        app.session.select(first.key.organizationID)
        let back = try #require(app.session.scope)
        await back.newWorkspace.settled()
        let again = back.newWorkspace
        again.reconcile(choices)
        #expect(again.start == start && again.text == "Keep this change" && again.attachments.count == 2)
        again.removeAttachment("../bad")
        await again.settled()
        let restored = try await NewSessionStorage(cache: cache, owner: back.key).load()
        #expect(restored?.start == start && restored?.attachments.first?.ready?.content == .text("keep"))
        let next = try #require(choices.last)
        again.choose(next)
        again.pickStart(start, in: back)
        #expect(again.start == nil && again.text == "Keep this change")
        #expect(again.attachments.first?.ready?.content == .text("keep"))
    }
}

extension NewSessionStartDraftTests {
    private func launch(_ server: FixtureTransport, _ cache: GRDBChatCache, scenario: String) async throws -> OrganizationStores {
        await server.scenario(scenario)
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account },
                                  cache: cache, now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.newWorkspace.settled()
        await scope.newWorkspace.projects.refresh(in: scope)
        await scope.newWorkspace.projects.agents.waitForLoad()
        await scope.newWorkspace.projects.waitForAccess()
        return scope
    }

    @Test func lostTargetReplyReconcilesBeforeOnlyTheOriginalPrompt() async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let first = try await launch(server, cache, scenario: "lostTarget")
        let draft = first.newWorkspace
        let docs = try #require(draft.projects.selected)
        let row = try #require(docs.repositories.first)
        let pick = NewSessionStart(scope: docs.startScope(row), selected: "release/2.0").merging(into: "develop")
        draft.projects.pickStart(pick, in: docs)
        draft.text = "Original"
        draft.restore([PromptAttachment(id: "a", name: "a.md", content: .text("first"))])
        #expect(draft.send(in: first))
        let original = try #require(draft.pending)
        #expect(original.request.baseBranch == "release/2.0" && original.request.sourceBranch == nil)
        #expect(await draft.attempt?.value == nil)
        #expect(await server.sentAttachments.isEmpty)
        #expect(draft.interrupted == original.request)
        draft.text = "Later"
        draft.restore([PromptAttachment(id: "b", name: "b.md", content: .text("second"))])
        await draft.settled()
        let saved = try await NewSessionStorage(cache: cache, owner: first.key).load()
        #expect(saved?.attempt?.targets?[row.repository]?.submitted == true)
        first.invalidate()

        let second = try await launch(server, cache, scenario: "many")
        let next = second.newWorkspace
        let mobile = try #require(next.projects.rows?.first { $0.name == "Mobile" })
        next.projects.choose(mobile)
        #expect(next.text == "Later" && next.attachments.map(\.id) == ["b"])
        #expect(next.send(in: second, checking: true))
        #expect(next.pending?.messages == original.messages)
        let chat = try #require(await next.attempt?.value)
        await second.chats.store(for: chat)?.sender.posting?.value
        #expect(await server.sentAttachments == [["a.md"]])
        #expect(next.text == "Later" && next.attachments.map(\.id) == ["b"])
        let tries = await server.startAttempts
        #expect(tries.count == 2 && tries[0].1 == tries[1].1 && tries[0].0 == tries[1].0)
        let checkout = try #require(await server.startCheckouts[chat.workspace.workspaceID]?[row.repository])
        #expect(checkout.writes == 1 && checkout.base == "develop")
        let document = try #require(second.workspaces.document(chat.workspace))
        #expect(SavedChangeCounts.Comparison(document).base(of: nil) == "develop")
    }

    @Test func onlySingleProjectContinuesAnOpenPullAndMultipleKeepsOrderedBases() async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let scope = try await launch(server, cache, scenario: "many")
        let draft = scope.newWorkspace
        let docs = try #require(draft.projects.rows?.first)
        let mobile = try #require(draft.projects.rows?.first { $0.name == "Mobile" })
        let row = try #require(docs.repositories.first)
        let key = docs.startScope(row)
        draft.projects.choose(docs)
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        let pick = NewSessionStart(scope: key, selected: nil).choosing(pull)
        draft.projects.pickStart(pick, in: docs)
        draft.projects.choose(mobile)
        draft.projects.pickStart(pick, in: docs)
        let api = try #require(mobile.repositories.last)
        let other = NewSessionStart(scope: mobile.startScope(api), selected: "release/2.0").merging(into: "main")
        draft.projects.pickStart(other, in: mobile)
        #expect(draft.startRequest(in: scope.workspaces, verify: true) == nil)
        await draft.recheckStarts(in: scope.workspaces)
        let multiple = try #require(draft.startRequest(in: scope.workspaces, verify: true))
        #expect(multiple.repositories?.map(\.baseBranch) == ["main", "develop", "release/2.0"])
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(multiple)) as? [String: Any]
        #expect(json?["repository"] == nil && json?["sourceBranch"] == nil)
        draft.projects.choose(docs)
        let request = try #require(draft.startRequest(in: scope.workspaces, verify: true))
        #expect(request.sourceBranch == "new-loader" && request.baseBranch == "develop")
        draft.text = "Continue"
        let chat = try #require(await draft.create(in: scope))
        #expect(await server.startAttempts.first?.0 == request)
        #expect(scope.workspaces.document(chat.workspace)?.branch == "new-loader")
    }

    @Test func multiRepositoryTargetChangesOnlyItsNamedCheckout() async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let scope = try await launch(server, cache, scenario: "many")
        let draft = scope.newWorkspace
        let mobile = try #require(draft.projects.rows?.first { $0.name == "Mobile" })
        let api = try #require(mobile.repositories.last)
        draft.projects.choose(mobile)
        let start = NewSessionStart(scope: mobile.startScope(api), selected: "release/2.0").merging(into: "develop")
        draft.projects.pickStart(start, in: mobile)
        draft.text = "Change the API"
        let chat = try #require(await draft.create(in: scope))
        let entries = try #require(await server.startCheckouts[chat.workspace.workspaceID])
        #expect(entries[api.repository]?.base == "develop")
        #expect(entries.values.map(\.writes).reduce(0, +) == 1)
        let row = try #require(scope.workspaces.document(chat.workspace))
        #expect(SavedChangeCounts.Comparison(row).base(of: api.repository) == "develop")
    }

    @Test func inheritedStartFollowsTheProjectAndTheReportedDefault() async throws {
        let server = FixtureTransport()
        let scope = try await launch(server, GRDBChatCache.inMemory(), scenario: "many")
        let draft = scope.newWorkspace
        let mobile = try #require(draft.projects.rows?.first { $0.name == "Mobile" })
        draft.projects.choose(mobile)
        let row = try #require(mobile.repositories.first)
        draft.projects.pickStart(.init(scope: mobile.startScope(row), selected: row.defaultBranch), in: mobile)
        #expect(draft.projects.branch(for: row.repository) == nil)
        await server.scenario("changedDefault")
        await draft.projects.refresh(in: scope)
        #expect(draft.projects.request?.repositories?.first?.baseBranch == "develop")
        let key = mobile.startScope(row)
        await scope.workspaces.starts.load(key, pulls: false)
        let target = NewSessionStart(scope: key, selected: nil).merging(into: "develop")
        let selection = NewSessionStartSelection(start: target, defaultBranch: nil)
        let plan = try #require(selection.plan(scope.workspaces.starts, single: false, verify: true))
        #expect(plan.baseBranch == "main" && plan.pendingTarget == "develop")
    }

    @Test func repairPickerKeepsItsSourceAcrossRefreshAndRejectsLateChoices() async throws {
        let server = FixtureTransport()
        let scope = try await launch(server, GRDBChatCache.inMemory(), scenario: "first")
        let draft = scope.newWorkspace
        let docs = try #require(draft.projects.selected)
        let original = try #require(draft.selections.first)
        let sheet = NewSessionStartRepair(original, kind: .source, in: scope)

        await server.scenario("many")
        await draft.projects.refresh(in: scope)
        let mobile = try #require(draft.projects.rows?.first { $0.name == "Mobile" })
        draft.projects.choose(mobile)
        let current = draft.selections
        let picker = sheet.picker { sheet.apply($0, in: scope) }
        #expect(picker.allowPullRequests && !picker.targetOnly)
        #expect(sheet.selection == original)
        let next = NewSessionStart(scope: original.scope, selected: "develop")
        picker.pick(next)
        #expect(draft.selections == current)
        draft.projects.choose(docs)
        #expect(draft.selections == [original])

        draft.projects.openEntry(.heading(repository: original.scope.repository, projectID: docs.id))
        picker.pick(next)
        draft.projects.leaveEntry()
        #expect(draft.selections == [original])
        let reopened = NewSessionStartRepair(original, kind: .source, in: scope)
        reopened.apply(next, in: scope)
        #expect(draft.selections.first?.start.branch == "develop")
        picker.pick(original.start)
        #expect(draft.selections.first?.start.branch == "develop")
    }

    @Test func aRestoredTargetBelongsToTheReceiptWhileAnotherRepositoryIsSelected() async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let first = try await launch(server, cache, scenario: "legacy")
        let draft = first.newWorkspace
        guard case .listing(let listing) = draft.projects.legacy else { throw ShellError.missingFixture }
        let project = try #require(listing.repositories?.first { $0.repository == "example/project" })
        draft.choose(project)
        let key = project.startScope(first.key)
        await first.workspaces.starts.load(key, pulls: false)
        draft.pickStart(NewSessionStart(scope: key, selected: "release/2.0").merging(into: "develop"), in: first)
        draft.text = "Keep the original"
        await server.scenario("changedTarget")
        try #require(draft.send(in: first))
        let original = try #require(draft.pending)
        #expect(await draft.attempt?.value == nil)
        let issue = try #require(draft.targetIssue)
        let stale = NewSessionStartRepair(issue, kind: .target, in: first)
        let target = issue.start.merging(into: "develop")
        let id = try #require(await server.startCheckouts.keys.first)
        let workspace = first.key.workspace(id)
        await first.workspaces.openWorkspace(workspace)
        let row = try #require(first.workspaces.document(workspace))
        let data = try JSONEncoder().encode(row)
        var archived = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        archived["archivedAt"] = row.updatedAt
        let closed = try JSONDecoder().decode(CloudWorkspaceDocument.self, from: JSONSerialization.data(withJSONObject: archived))
        first.workspaces.detail(workspace)?.retain(.available(closed))
        try #require(first.canStartWorkspace && !first.mayWrite(in: workspace))
        stale.apply(target, in: first)
        #expect(draft.targetIssue == issue && draft.interrupted == original.request)
        first.workspaces.revoke(id)
        try #require(first.canStartWorkspace && first.workspaces.document(workspace) == nil)
        stale.apply(target, in: first)
        #expect(draft.targetIssue == issue && draft.interrupted == original.request)
        await draft.settled()
        first.invalidate()

        let next = try await launch(server, cache, scenario: "legacy")
        let page = next.newWorkspace
        let other = try #require(listing.repositories?.first { $0.repository != project.repository })
        page.choose(other)
        page.text = "A separate draft"
        let repair = NewSessionStartRepair(try #require(page.targetIssue), kind: .target, in: next)
        stale.apply(target, in: next)
        repair.apply(.init(scope: other.startScope(next.key), selected: nil), in: next)
        #expect(page.targetIssue == issue && page.interrupted == original.request)
        repair.apply(target, in: next)
        #expect(page.targetIssue == nil && page.interrupted == original.request)
        #expect(page.repository?.id == other.id && page.text == "A separate draft")
        #expect(await server.sentAttachments.isEmpty)
        try #require(page.send(in: next, checking: true))
        #expect(page.pending?.messages == original.messages)
        let chat = try #require(await page.attempt?.value)
        let attempts = await server.startAttempts
        #expect(attempts.count == 2 && attempts[0].1 == attempts[1].1 && attempts.allSatisfy { $0.0 == original.request })
        #expect(await server.startCheckouts[chat.workspace.workspaceID]?[key.repository]?.base == "develop")
        #expect(page.repository?.id == other.id && page.text == "A separate draft")
    }

    @Test func aClosedPullBeforeCreateCanBeReplacedWithoutPosting() async throws {
        let server = FixtureTransport()
        let scope = try await launch(server, GRDBChatCache.inMemory(), scenario: "first")
        let draft = scope.newWorkspace
        let project = try #require(draft.projects.selected)
        let row = try #require(project.repositories.first)
        let key = project.startScope(row)
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#209").first)
        draft.projects.pickStart(NewSessionStart(scope: key, selected: nil).choosing(pull), in: project)
        draft.text = "Keep these words"
        await server.scenario("closedPull")
        #expect(draft.send(in: scope))
        #expect(await draft.attempt?.value == nil)
        #expect(draft.startNotice(in: scope.workspaces) == .closed(209))
        #expect(draft.interrupted == nil && draft.text == "Keep these words")
        #expect(await server.startAttempts.isEmpty)
        draft.projects.pickStart(.init(scope: key, selected: "develop"), in: project)
        #expect(draft.startNotice(in: scope.workspaces) == nil)
        #expect(draft.text == "Keep these words")
        #expect(NewSessionStartNotice.target("mobile-api").message == "Couldn’t check the branch to merge into for mobile-api.")
    }

    @Test(arguments: [false, true])
    func openingAKeptDraftCannotPostEvenIfThePullReopens(reopens: Bool) async throws {
        let server = FixtureTransport()
        let scope = try await launch(server, GRDBChatCache.inMemory(), scenario: "closedAfterCreate")
        let draft = scope.newWorkspace
        let docs = try #require(draft.projects.selected)
        let row = try #require(docs.repositories.first)
        let key = docs.startScope(row)
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        draft.projects.pickStart(NewSessionStart(scope: key, selected: nil).choosing(pull), in: docs)
        draft.text = "Keep the original"
        let picture = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { context in
            UIColor.purple.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
        }
        draft.addCameraPhoto(picture)
        try await sessionWait { draft.attachments.first?.ready != nil }
        let photo = try #require(draft.attachments.first?.ready)
        guard case .image(let bytes, _) = photo.content else { throw ShellError.missingFixture }
        #expect(await draft.create(in: scope) == nil)
        #expect(draft.startNotice(in: scope.workspaces) == .kept(214))
        if reopens { await server.scenario("first") }
        let chat = try #require(await draft.openKeptPull(in: scope))
        let store = try #require(scope.chats.store(for: chat))
        let composer = store.composer
        let path = AttachmentPolicy.path(id: photo.id, name: photo.name)
        try await sessionWait {
            composer.items.first?.state == .uploaded(path: path, absolutePath: "/workspace/" + path)
        }
        let file = try await composer.files.open(photo.id, in: chat)
        #expect(try file.read(at: 0, count: file.size) == bytes)
        #expect(store.draft == "Keep the original")
        #expect(composer.canSend && !composer.isLeaving && store.sender.queue.isEmpty)
        let message = ComposerMessage(composer.text, items: composer.items)
        #expect(message.fits && message.text == store.draft)
        #expect(message.attachments == [PromptAttachment(id: photo.id, name: photo.name,
            content: .reference(path: path, absolutePath: "/workspace/" + path, mimeType: "image/jpeg",
                                size: bytes.count, kind: .image))])
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.isEmpty)
        #expect(await draft.openKeptPull(in: scope) == chat)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func retryRequiresTheSameOpenPullAndCurrentCheckout() async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let scope = try await launch(server, cache, scenario: "loseCreate")
        let draft = scope.newWorkspace
        let project = try #require(draft.projects.selected)
        let row = try #require(project.repositories.first)
        let key = project.startScope(row)
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        draft.projects.pickStart(NewSessionStart(scope: key, selected: nil).choosing(pull), in: project)
        draft.text = "Only this pull"
        #expect(await draft.create(in: scope) == nil)
        let original = try #require(draft.interrupted)
        for mode in ["closedPull", "empty", "unconfirmedReplay", "changedHead", "changedTarget"] {
            await server.scenario(mode)
            #expect(draft.send(in: scope, checking: true))
            #expect(await draft.attempt?.value == nil)
            #expect(draft.interrupted == original && draft.text == "Only this pull")
            #expect(await server.sentAttachments.isEmpty)
            if mode == "closedPull" || mode == "empty" { #expect(await server.startAttempts.count == 1) }
            if mode == "unconfirmedReplay" { #expect(draft.pullUnconfirmed && draft.confirmedWorkspace) }
            if mode == "closedPull" || mode == "unconfirmedReplay" {
                #expect(draft.startNotice(in: scope.workspaces) == .unchecked(214))
            }
        }
        let issue = try #require(draft.targetIssue)
        #expect(draft.startNotice(in: scope.workspaces) == .target(nil))
        draft.replaceTarget(issue.start.merging(into: "main"), in: scope)
        #expect(draft.send(in: scope, checking: true))
        let chat = try #require(await draft.attempt?.value)
        let tries = await server.startAttempts
        #expect(Set(tries.map { $0.1 }).count == 1 && tries.allSatisfy { $0.0 == original })
        #expect(await server.startCheckouts[chat.workspace.workspaceID]?[row.repository]?.writes == 0)
    }

    @Test func namedRetryFailureKeepsTheFirstCreateAcrossLaunches() async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let first = try await launch(server, cache, scenario: "retryMissing")
        let draft = first.newWorkspace
        draft.text = "Keep this draft"
        draft.restore([PromptAttachment(id: "a", name: "first.txt", content: .text("first"))])
        #expect(draft.send(in: first))
        let waiting = try #require(draft.pending)
        #expect(await draft.attempt?.value == nil)
        await draft.settled()
        let firstKey = try #require(await server.startAttempts.first?.1)
        first.invalidate()

        let second = try await launch(server, cache, scenario: "retryMissing")
        let next = second.newWorkspace
        #expect(next.send(in: second, checking: true))
        #expect(await next.attempt?.value == nil)
        #expect(next.interrupted == waiting.request && next.text == "Keep this draft")
        #expect(next.selections.first?.start.missingBranch == nil)
        let project = try #require(next.projects.selected)
        next.projects.pick("develop", in: project, repository: waiting.request.repository)
        #expect(!next.send(in: second))
        await next.settled()
        let saved = try await NewSessionStorage(cache: cache, owner: second.key).load()
        #expect(saved?.attempt?.intent.key == firstKey && saved?.waiting == waiting.messages)
        #expect(saved?.attempt?.choice == waiting.agent && saved?.attempt?.intent.request == waiting.request)
        #expect(await server.sentAttachments.isEmpty)
        second.invalidate()

        let third = try await launch(server, cache, scenario: "retryMissing")
        #expect(third.newWorkspace.send(in: third, checking: true))
        #expect(third.newWorkspace.pending?.messages == waiting.messages)
        let chat = try #require(await third.newWorkspace.attempt?.value)
        #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
        let tries = await server.startAttempts
        #expect(tries.count == 3 && tries.allSatisfy { $0.0 == waiting.request && $0.1 == firstKey })
        await third.chats.store(for: chat)?.sender.posting?.value
        #expect(await server.sentAttachments == [["first.txt"]])
    }

    @Test(arguments: [false, true])
    func closedPullKeepsThePromptInTheConfirmedSessionWithoutPosting(storageFails: Bool) async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let first = try await launch(server, cache, scenario: "closedAfterCreate")
        let draft = first.newWorkspace
        let docs = try #require(draft.projects.selected)
        let row = try #require(docs.repositories.first)
        let key = docs.startScope(row)
        await first.workspaces.starts.load(key, pulls: true)
        let pull = try #require(first.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        draft.projects.pickStart(NewSessionStart(scope: key, selected: nil).choosing(pull), in: docs)
        draft.text = "Original"
        draft.restore([PromptAttachment(id: "a", name: "a.md", content: .text("first"))])
        #expect(draft.send(in: first))
        let original = try #require(draft.pending)
        #expect(await draft.attempt?.value == nil)
        #expect(draft.confirmedWorkspace && !draft.pullUnconfirmed)
        #expect(draft.startNotice(in: first.workspaces) == .kept(214))
        draft.text = "Later"
        draft.restore([PromptAttachment(id: "b", name: "b.md", content: .text("second"))])
        await draft.settled()
        let disk = NewSessionStorage(cache: cache, owner: first.key)
        let before = try #require(try await disk.load()?.attempt)
        let workspace = try #require(before.workspace)
        first.invalidate()

        let second = try await launch(server, cache, scenario: "closedDenied")
        let next = second.newWorkspace
        #expect(next.startNotice(in: second.workspaces) == .kept(214))
        #expect(next.send(in: second, checking: true))
        #expect(await next.attempt?.value == nil)
        #expect(next.startNotice(in: second.workspaces) == .unchecked(214))
        await next.settled()
        let denied = try await disk.load()
        #expect(denied?.attempt?.intent == before.intent && denied?.waiting == original.messages)
        #expect(!next.unsentWaits && next.interrupted == original.request)
        await server.scenario("closedAfterCreate")
        if storageFails { try await cache.attachments.purge(workspace) }
        #expect(next.send(in: second, checking: true))
        if storageFails {
            #expect(await next.attempt?.value == nil)
            await next.settled()
            let saved = try await disk.load()
            #expect(saved?.attempt?.intent == before.intent && saved?.waiting == original.messages)
            #expect(next.interrupted == original.request && next.text == "Later")
            #expect(await server.startAttempts.count == 1)
            #expect(await server.sentAttachments.isEmpty)
            return
        }
        let chat = try #require(await next.attempt?.value)
        #expect(chat.workspace == workspace && chat.chatID == before.sessionID)
        #expect(next.openUnsent(in: second) == chat)
        let kept = try #require(try await cache.attachments.draft(chat))
        #expect(kept.text.string == "Original" && kept.items.first?.file == "a")
        #expect(next.interrupted == nil && next.text == "Later" && next.attachments.map(\.id) == ["b"])
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.isEmpty)
        await next.settled()
        second.invalidate()
        let third = try await launch(server, cache, scenario: "closedAfterCreate")
        #expect(third.newWorkspace.interrupted == nil && third.newWorkspace.text == "Later")
        #expect(third.newWorkspace.attachments.map(\.id) == ["b"])
        #expect(try await cache.attachments.draft(chat)?.text.string == "Original")
        #expect(!third.newWorkspace.send(in: third, checking: true))
        third.newWorkspace.projects.pickStart(.init(scope: key, selected: nil), in: docs)
        #expect(third.newWorkspace.canCreate)
        let fresh = try #require(third.newWorkspace.startRequest(in: third.workspaces, verify: true))
        #expect(fresh.sourceBranch == nil && fresh.isValid)
    }

    @Test func confirmedFailedPendingSourcesReturnTheDraft() async throws {
        for mode in ["changedComputer", "sourceDenied", "sourceTimeout"] {
            let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
            let scope = try await launch(server, cache, scenario: mode)
            let draft = scope.newWorkspace
            draft.text = "Keep this draft"
            draft.restore([PromptAttachment(id: "a", name: "a.md", content: .text("first"))])
            #expect(await draft.create(in: scope) == nil)
            #expect(draft.interrupted == nil && draft.text == "Keep this draft")
            #expect(draft.attachments.first?.ready?.content == .text("first"))
            if mode == "sourceDenied" { #expect(draft.failure == .refused("cloud_source_access_denied")) }
            #expect(await server.sentAttachments.isEmpty)
            await draft.settled()
            scope.invalidate()
            let back = try await launch(server, cache, scenario: "many")
            #expect(back.newWorkspace.interrupted == nil && back.newWorkspace.text == "Keep this draft")
            #expect(back.newWorkspace.attachments.first?.ready?.content == .text("first"))
        }
    }

    @Test func namedRefusalMarksOnlyTheMatchingRepository() async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let scope = try await launch(server, cache, scenario: "many")
        let draft = scope.newWorkspace
        let mobile = try #require(draft.projects.rows?.first { $0.name == "Mobile" })
        let api = try #require(mobile.repositories.last)
        draft.projects.choose(mobile)
        draft.projects.pick("missing-api", in: mobile, repository: api.repository)
        await draft.recheckStarts(in: scope.workspaces)
        #expect(draft.startRequest(in: scope.workspaces, verify: true) != nil)
        draft.text = "Check these files"
        #expect(await draft.create(in: scope) == nil)
        #expect(draft.interrupted == nil && draft.text == "Check these files")
        #expect(draft.selections.compactMap { $0.start.missingBranch } == ["missing-api"])
        #expect(draft.selections.last?.scope == mobile.startScope(api))
        #expect(draft.startRequest(in: scope.workspaces, verify: true) == nil)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func delayedSourceFailureDoesNotPostThePrompt() async throws {
        let server = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let scope = try await launch(server, cache, scenario: "delayedMissing")
        let draft = scope.newWorkspace
        draft.text = "Keep these words"
        #expect(await draft.create(in: scope) == nil)
        #expect(draft.interrupted == nil && draft.text == "Keep these words")
        #expect(draft.selections.first?.start.missingBranch == "main")
        #expect(await server.sentAttachments.isEmpty)
    }
}
