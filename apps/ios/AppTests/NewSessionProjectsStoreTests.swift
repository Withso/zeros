import Foundation
import Testing
import UIKit
import ZerosCore
@testable import Zeros

@MainActor struct NewSessionProjectsStoreTests {
    private let cache = GRDBChatCache.inMemory()
    private let server = FixtureTransport()

    private func launch(_ scenario: String) async throws -> OrganizationStores {
        await server.scenario(scenario)
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.newWorkspace.settled()
        await scope.newWorkspace.projects.refresh(in: scope)
        await scope.newWorkspace.projects.agents.waitForLoad()
        await scope.newWorkspace.projects.waitForAccess()
        return scope
    }

    private func menu(in scope: OrganizationStores, pick: @escaping () -> Void = {}) -> NewSessionMenu {
        let projects = scope.newWorkspace.projects
        return NewSessionMenu(projects: projects, recent: projects.cold ? nil : projects.offered(in: scope.workspaces),
                              project: projects.selected?.name, branch: "main", models: nil,
                              pickProject: pick, pickBranch: {}, choose: { _ in })
    }

    @Test func projectMenuReplacesLoadingWithOriginalRepositoryArtwork() async throws {
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        let projects = scope.newWorkspace.projects
        let button = StayingMenuButton()
        let shown = menu(in: scope).makeCoordinator()
        func update() { shown.update(menu(in: scope), on: button, icons: scope.icons, scale: 2) }
        update()
        #expect(button.menu == nil)
        await shown.pending?.value
        let loading = try #require(button.menu?.children.first as? UIAction)
        #expect(loading.title == "Loading…" && loading.attributes.contains(.disabled))

        await server.scenario("many")
        await projects.refresh(in: scope)
        update()
        await shown.pending?.value
        #expect(button.menu?.identifier == UIMenu.Identifier("projects"))
        #expect(button.menu?.children.last?.title == "All projects")
        let docs = try #require(projects.rows?.first)
        projects.choose(docs)
        update()
        await shown.pending?.value
        #expect(button.menu?.identifier == UIMenu.Identifier("session"))
        let choices = try #require(button.menu?.children.first as? UIMenu)
        #expect(choices.identifier == UIMenu.Identifier("projects"))
        let recent = try #require(choices.children.first as? UIMenu)
        let current = try #require(recent.children.first as? UIAction)
        #expect(current.title == docs.name && current.state == .on)
        let image = try #require(current.image)
        #expect(!image.isSymbolImage && image.renderingMode == .alwaysOriginal)
        #expect(choices.children.last?.title == "All projects")
        await scope.icons.refresh(asked: true)
        guard case .picture = scope.icons.icon(of: "example/docs") else { throw ShellError.missingFixture }
        update()
        await shown.pending?.value
        let submenu = try #require(button.menu?.children.first as? UIMenu)
        let refreshed = try #require(submenu.children.first as? UIMenu)
        let picture = try #require(refreshed.children.first?.image)
        #expect(picture.pngData() != image.pngData())
        #expect(picture.pngData() == shown.images.image(for: "example/docs", icons: scope.icons, scale: 2)?.pngData())
        update()
        #expect(shown.pending == nil)
    }

    /// The menu once had the one row "All projects", so the first project took two taps.
    @Test func theMenuOffersTheListsFirstProjectsUntilOneWasUsed() async throws {
        let scope = try await launch("history")
        let projects = scope.newWorkspace.projects
        let button = StayingMenuButton()
        let shown = menu(in: scope).makeCoordinator()
        func names() async throws -> [String] {
            shown.update(menu(in: scope), on: button)
            await shown.pending?.value
            let menu = try #require(button.menu)
            let choices = menu.identifier == UIMenu.Identifier("projects") ? menu : try #require(menu.children.first as? UIMenu)
            return choices.children.flatMap { ($0 as? UIMenu)?.children.map(\.title) ?? [$0.title] }
        }
        #expect(projects.selected == nil)
        // Until Home's list is known, one may have been used on another device.
        #expect(scope.workspaces.page?.value == nil)
        #expect(try await names() == ["All projects"])
        await scope.workspaces.load()
        try #require(scope.workspaces.page?.value != nil && projects.recent(in: scope.workspaces).isEmpty)
        #expect(try await names() == ["Animations", "Design tokens", "Docs", "Events", "Library", "Mobile", "Paper", "Payments",
                                      "All projects"])
        #expect(projects.listed.map(\.name).suffix(2) == ["Website", "Playground"])
        #expect(projects.selected == nil, "Nothing is chosen for you")

        let group = try #require(button.menu?.children.first as? UIMenu)
        let paper = try #require(group.children.first { $0.title == "Paper" } as? UIAction)
        #expect(paper.image != nil && paper.state == .off)
        button.sendAction(paper)
        #expect(projects.selected?.name == "Paper")
        #expect(try await names() == ["Paper", "All projects"])
    }

    @Test func recentActionsFollowSelectionAccessAndOrganization() async throws {
        await server.scenario("many")
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        let projects = scope.newWorkspace.projects
        await projects.refresh(in: scope)
        let docs = try #require(projects.rows?.first)
        let mobile = try #require(projects.rows?.first { $0.name == "Mobile" })
        projects.choose(docs)
        projects.choose(mobile)
        await projects.waitForAccess()
        let button = StayingMenuButton()
        let shown = menu(in: scope).makeCoordinator()
        var picked = 0
        shown.update(menu(in: scope), on: button)
        await shown.pending?.value
        let original = try #require(button.menu)
        projects.refused(CloudRefusal(status: 403, code: "github_cloud_access_denied", repository: "example/mobile-api"), for: mobile)
        shown.update(menu(in: scope) { picked = 1 }, on: button)
        #expect(button.menu === original)
        await shown.pending?.value
        let choices = try #require(button.menu?.children.first as? UIMenu)
        let recent = try #require(choices.children.first as? UIMenu)
        let denied = try #require(recent.children.first as? UIAction)
        #expect(denied.state == .on && denied.subtitle?.contains("mobile-api") == true)
        let all = try #require(choices.children.last as? UIAction)
        shown.update(menu(in: scope) { picked = 2 }, on: button)
        #expect(shown.pending == nil)
        button.sendAction(all)
        #expect(picked == 2)
        let alternative = try #require(recent.children.first { $0.title == docs.name } as? UIAction)
        button.sendAction(alternative)
        #expect(projects.selected == docs)
        shown.update(menu(in: scope), on: button)
        await shown.pending?.value
        let updated = try #require(button.menu?.children.first as? UIMenu)
        let rows = try #require(updated.children.first as? UIMenu)
        let selected = try #require(rows.children.first as? UIAction)
        #expect(selected.title == docs.name && selected.state == .on)

        let second = try #require(app.session.organizations.first { $0.id != scope.key.organizationID })
        app.session.select(second.id)
        let other = try #require(app.session.scope)
        // Both organizations have the same project IDs. Old actions must never target the new owner.
        let next = other.newWorkspace.projects
        await next.refresh(in: other)
        let nextMobile = try #require(next.rows?.first { $0.id == mobile.id })
        let nextDocs = try #require(next.rows?.first { $0.id == docs.id })
        next.choose(nextMobile)
        next.choose(nextDocs)
        await next.waitForAccess()
        next.refused(CloudRefusal(status: 403, code: "github_cloud_access_denied", repository: "example/mobile-api"), for: nextMobile)
        shown.update(menu(in: other) { picked = 3 }, on: button)
        button.sendAction(all)
        await shown.pending?.value
        button.sendAction(denied)
        button.sendAction(all)
        #expect(picked == 2 && next.selected == nextDocs)
        let picker = try #require(button.menu?.children.first as? UIMenu)
        let current = try #require(picker.children.last as? UIAction)
        button.sendAction(current)
        #expect(picked == 3)
        NewSessionMenu.dismantleUIView(button, coordinator: shown)
        picked = 0
        button.sendAction(current)
        #expect(picked == 0)
    }

    @Test func switchingProjectsPreservesWordsFilesAndEachBaseThroughOfflineRelaunch() async throws {
        let scope = try await launch("many")
        let draft = scope.newWorkspace, projects = draft.projects
        #expect(projects.selected == nil)
        let docs = try #require(projects.rows?.first)
        let mobile = try #require(projects.rows?.first { $0.name == "Mobile" })
        draft.text = "Keep the draft"
        draft.restore([PromptAttachment(id: "file", name: "notes.md", content: .text("test"))])
        projects.choose(docs)
        projects.pick("docs", in: docs, repository: "example/docs")
        projects.choose(mobile)
        projects.pick("release", in: mobile, repository: "example/mobile-api")
        projects.pick("stale", in: docs, repository: "example/docs")
        let request = try #require(projects.request)
        #expect(request.repositories?.map(\.baseBranch) == ["main", "develop", "release"])
        #expect(draft.text == "Keep the draft" && draft.attachments.first?.id == "file")
        await draft.settled()
        scope.invalidate()
        let again = try await launch("offline")
        let restored = again.newWorkspace.projects
        #expect(!restored.failed && restored.request == request)
        #expect(again.newWorkspace.text == "Keep the draft" && again.newWorkspace.attachments.first?.id == "file")
        restored.choose(docs)
        #expect(restored.request?.baseBranch == "docs")
        #expect(restored.recent(in: again.workspaces).map(\.name) == ["Docs", "Mobile"])
    }

    @Test func denialFollowsSourcesAndCannotBlockANewerPick() async throws {
        let scope = try await launch("many")
        let projects = scope.newWorkspace.projects
        let docs = try #require(projects.rows?.first)
        let mobile = try #require(projects.rows?.first { $0.name == "Mobile" })
        let gate = AsyncStream<Void>.makeStream()
        await server.scenario("denied", gate: gate.stream)
        projects.choose(mobile)
        projects.choose(docs)
        gate.continuation.finish()
        await projects.waitForAccess()
        #expect(projects.access(mobile) == .denied("example/mobile-api"))
        #expect(!projects.blocked && projects.selected == docs)
        projects.choose(mobile)
        #expect(projects.blocked)
        await projects.waitForAccess()
        await server.scenario("many")
        await projects.refresh(in: scope)
        await projects.waitForAccess()
        #expect(!projects.blocked)
        for error in [CloudRefusal(status: 404, code: "github_repository_unavailable"),
                      CloudRefusal(status: 404, code: "repository_branch_not_found", repository: "example/mobile-api"),
                      CloudRefusal(status: 403, code: "github_cloud_access_denied", repository: "other/mobile-api")] {
            projects.refused(error, for: mobile)
            #expect(!projects.blocked)
        }
    }

    @Test func changedMembershipInvalidatesDenialBranchAndOldCallbacks() async throws {
        let scope = try await launch("denied")
        let projects = scope.newWorkspace.projects
        let mobile = try #require(projects.rows?.first { $0.name == "Mobile" })
        projects.choose(mobile)
        projects.pick("topic", in: mobile, repository: "example/mobile-api")
        await projects.waitForAccess()
        #expect(projects.blocked)
        await server.scenario("changed")
        await projects.refresh(in: scope)
        await projects.waitForAccess()
        let updated = try #require(projects.selected)
        #expect(updated.id == mobile.id && !updated.sameSources(as: mobile))
        projects.refused(CloudRefusal(status: 403, code: "github_cloud_access_denied", repository: "example/mobile-api"), for: mobile)
        projects.pick("stale", in: mobile, repository: "example/mobile-api")
        #expect(!projects.blocked && projects.branch(for: "example/mobile-api") == nil)
    }

    @Test func recentChoicesAreBoundedAndOnlyTheLastEligibleOneIsRestored() async throws {
        let scope = try await launch("history")
        let projects = scope.newWorkspace.projects
        let rows = try #require(projects.rows)
        for row in rows { projects.choose(row) }
        await projects.waitForAccess()
        let last = try #require(rows.last)
        projects.refused(CloudRefusal(status: 403, code: "github_cloud_access_denied", repository: "example/paper"), for: last)
        #expect(projects.recent(in: scope.workspaces) == Array(rows.suffix(8).reversed()))
        await projects.settled()
        scope.invalidate()
        let again = try await launch("offline")
        let saved = again.newWorkspace.projects
        #expect(saved.selected == rows.dropLast().last)
        #expect(saved.access(last) == .denied("example/paper"))
        let key = OrganizationKey(account: .init(environment: "other", accountID: scope.key.account.accountID),
                                  organizationID: scope.key.organizationID)
        let different = NewSessionProjects(owner: key, journal: cache, saves: SerialSaves())
        await different.settled()
        #expect(different.rows == nil && different.selected == nil)
    }

    @Test func disconnectionRequiresAnExplicitReplacement() async throws {
        let scope = try await launch("first")
        let draft = scope.newWorkspace
        draft.picked = AgentChoice(agent: "codex", model: "gpt-5.5", permissionMode: "")
        draft.text = "Keep the provider"
        #expect(draft.canCreate)
        await server.scenario("disconnected")
        await draft.projects.refresh(in: scope)
        await draft.projects.agents.waitForLoad()
        #expect(!draft.canCreate && !draft.send(in: scope))
        #expect(draft.text == "Keep the provider" && draft.picked?.agent == "codex")
        let previous = try #require(draft.picked)
        let replacement = AgentChoice(agent: "claude", model: "claude-opus-5-5", permissionMode: "")
        draft.replaceAgent(previous, with: replacement, source: nil, in: scope)
        #expect(draft.canCreate && draft.picked?.agent == "claude")
        await server.scenario("agents")
        await draft.projects.refresh(in: scope)
        await draft.projects.agents.waitForLoad()
        #expect(!draft.canCreate && !draft.send(in: scope))
    }

    @Test func organizationSwitchFencesLateDenialAndRestoresOnlyItsOwnChoice() async throws {
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await server.scenario("many")
        await app.session.open()
        let first = try #require(app.session.scope)
        await first.newWorkspace.settled()
        let projects = first.newWorkspace.projects
        await projects.refresh(in: first)
        let mobile = try #require(projects.rows?.first { $0.name == "Mobile" })
        let gate = AsyncStream<Void>.makeStream()
        await server.scenario("denied", gate: gate.stream)
        projects.choose(mobile)
        let second = try #require(app.session.organizations.first { $0.id != first.key.organizationID })
        app.session.select(second.id)
        let other = try #require(app.session.scope)
        gate.continuation.finish()
        await other.newWorkspace.settled()
        #expect(other.newWorkspace.projects.rows == nil)
        await server.scenario("many")
        await other.newWorkspace.projects.refresh(in: other)
        other.newWorkspace.projects.choose(mobile)
        #expect(other.newWorkspace.projects.selected == nil)
        app.session.select(first.key.organizationID)
        let back = try #require(app.session.scope)
        await back.newWorkspace.settled()
        back.newWorkspace.projects.reconcile(in: back)
        #expect(back.newWorkspace.projects.selected == mobile)
        #expect(!back.newWorkspace.projects.blocked)
    }

    @Test func coldFailureEmptyAndPreparingProjectAreDifferent() async throws {
        let scope = try await launch("offline")
        let projects = scope.newWorkspace.projects
        #expect(projects.failed && projects.legacy == nil && !projects.blocked)
        await server.scenario("empty")
        await projects.refresh(in: scope)
        #expect(projects.rows?.isEmpty == true && projects.blocked && !projects.failed)
        #expect(scope.workspaces.repositories.ended == 0)
        await server.scenario("building")
        await projects.refresh(in: scope)
        scope.newWorkspace.text = "Create"
        #expect(projects.selected?.readyCopy == "building" && scope.newWorkspace.canCreate)
        #expect(!projects.computerMissing)
    }

    @Test func oldRepositoryJournalChecksTheOriginalBodyAfterProjectsArrive() async throws {
        let scope = try await launch("receipt")
        let draft = scope.newWorkspace
        let docs = try #require(draft.projects.rows?.first)
        let old = CloudWorkspaceCreateRequest(organizationId: scope.key.organizationID, repository: "Example/Docs", baseBranch: "release")
        var intent = CloudCreateIntent()
        let key = intent.key(for: old) { UUID().uuidString }
        try await cache.save(intent, account: scope.key.account, organizationID: scope.key.organizationID)
        draft.projects.choose(docs)
        draft.text = "Check the original"
        #expect(await draft.create(in: scope) == nil)
        #expect(draft.interrupted == old && draft.text == "Check the original")
        #expect(await server.projectAttempts.isEmpty)
        #expect(draft.interruptedName == "Docs")
        #expect(draft.send(in: scope, checking: true))
        #expect(await draft.attempt?.value == nil)
        let sent = try #require(await server.projectAttempts.first)
        #expect(sent.0 == old && sent.1 == key)
    }

    @Test func denialAfterCommitAndAgainOnReplayKeepsIdentityFilesAndOrder() async throws {
        let scope = try await launch("receipt")
        let draft = scope.newWorkspace
        let mobile = try #require(draft.projects.rows?.first { $0.name == "Mobile" })
        draft.projects.choose(mobile)
        draft.projects.pick("release/2.0", in: mobile, repository: "example/mobile-api")
        draft.text = "Read the file"
        draft.restore([PromptAttachment(id: "file", name: "notes.md", content: .text("example"))])
        #expect(draft.send(in: scope))
        let first = try #require(draft.pending?.messages.first)
        #expect(await draft.attempt?.value == nil)
        await draft.settled()
        scope.invalidate()
        for attempt in 2...3 {
            let next = try await launch("receipt")
            let current = next.newWorkspace
            #expect(current.attempt == nil && current.text == first.text)
            current.projects.choose(mobile)
            await current.projects.waitForAccess()
            #expect(current.projects.blocked && current.interrupted != nil)
            #expect(current.send(in: next, checking: true))
            #expect(current.pending?.messages.first == first)
            let chat = await current.attempt?.value
            if attempt == 2 {
                #expect(chat == nil && current.failure == .uncertain)
            } else {
                let chat = try #require(chat)
                #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
                await next.chats.store(for: chat)?.sender.posting?.value
            }
            await current.settled()
            next.invalidate()
        }
        let tries = await server.projectAttempts
        #expect(tries.count == 3 && Set(tries.map { $0.1 }).count == 1)
        let original = try #require(tries.first?.0)
        #expect(tries.allSatisfy { $0.0 == original })
        #expect(original.repositories?.map(\.baseBranch) == ["main", "develop", "release/2.0"])
        #expect(await server.sentAttachments == [["notes.md"]])
    }
}

extension NewSessionProjectsStoreTests {
    @Test func checkAfterDenialKeepsOriginalMessagesAndLeavesTheNewDraftAlone() async throws {
        let first = try await launch("receipt")
        let draft = first.newWorkspace
        let mobile = try #require(draft.projects.rows?.first { $0.name == "Mobile" })
        let docs = try #require(draft.projects.rows?.first { $0.name == "Docs" })
        draft.projects.choose(mobile)
        draft.projects.pick("release", in: mobile, repository: "example/mobile-api")
        draft.text = "Original"
        draft.restore([PromptAttachment(id: "a", name: "a.md", content: .text("first"))])
        #expect(draft.send(in: first))
        let original = try #require(draft.pending)
        #expect(await draft.attempt?.value == nil)
        #expect(draft.interrupted == original.request)
        draft.projects.choose(docs)
        draft.text = "Later"
        draft.restore([PromptAttachment(id: "b", name: "b.md", content: .text("second"))])
        draft.picked = AgentChoice(agent: "codex", model: "gpt-5.5", permissionMode: "")
        await draft.settled()
        first.invalidate()

        let second = try await launch("receipt")
        let back = second.newWorkspace
        #expect(back.interrupted == original.request)
        #expect(back.text == "Later" && back.projects.selected == docs)
        #expect(back.send(in: second, checking: true))
        #expect(back.pending?.messages == original.messages && back.pending?.agent == original.agent)
        #expect(await back.attempt?.value == nil)
        #expect(back.text == "Later" && back.interrupted == original.request)
        await server.scenario("empty")
        await back.projects.refresh(in: second)
        #expect(back.projects.rows?.isEmpty == true)
        await server.scenario("receipt")
        #expect(back.send(in: second, checking: true))
        let chat = try #require(await back.attempt?.value)
        await second.chats.store(for: chat)?.sender.posting?.value
        let requests = await server.projectAttempts
        #expect(requests.count == 3 && Set(requests.map { $0.1 }).count == 1)
        #expect(requests.allSatisfy { $0.0 == original.request })
        #expect(await server.sentAttachments == [["a.md"]])
        #expect(back.text == "Later" && back.attachments.map(\.id) == ["b"] && back.picked?.agent == "codex")
    }

    @Test func legacyDraftMigratesAnExplicitBaseOnceIgnoringCase() async throws {
        let scope = try await launch("many")
        let draft = scope.newWorkspace
        let choice = RepositoryChoice(repository: "Example/Docs", defaultBranch: "main", level: nil, projectId: nil, readyCopy: nil)
        draft.choose(choice)
        draft.branch = "release"
        draft.text = "Check release"
        await draft.settled()
        scope.invalidate()
        let next = try await launch("many")
        let projects = next.newWorkspace.projects
        let docs = try #require(projects.selected)
        #expect(docs.name == "Docs" && projects.request?.baseBranch == "release")
        projects.pick("topic", in: docs, repository: "example/docs")
        await next.newWorkspace.settled()
        next.invalidate()
        let last = try await launch("many")
        #expect(last.newWorkspace.projects.request?.baseBranch == "topic")
    }

    @Test func legacyExpiryBlocksCachedChoicesUntilAConfirmedRead() async throws {
        let scope = try await launch("legacy")
        let projects = scope.newWorkspace.projects
        guard case .listing(let list) = projects.legacy else { throw ShellError.missingFixture }
        let row = try #require(list.repositories?.first)
        scope.newWorkspace.choose(row)
        scope.newWorkspace.text = "Keep me"
        await server.scenario("legacyExpired")
        await projects.refresh(in: scope)
        #expect(!scope.newWorkspace.canCreate)
        let organization = try #require(scope.organization())
        #expect(projects.notice(in: organization) == "Your GitHub connection ended. Connect it again in Zeros on your Mac.")
        await server.scenario("legacy")
        await projects.refresh(in: scope)
        #expect(scope.newWorkspace.canCreate)
    }

    @Test func reconnectDuringColdReadStartsOneFreshRead() async throws {
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope), projects = scope.newWorkspace.projects
        let gate = AsyncStream<Void>.makeStream()
        await server.scenario("stall", gate: gate.stream)
        let first = Task { await projects.refresh(in: scope) }
        while await server.projectReads == 0 { await Task.yield() }
        await server.scenario("many")
        let reconnect = Task { await projects.reconnect(in: scope) }
        await Task.yield()
        gate.continuation.finish()
        await first.value
        await reconnect.value
        #expect(await server.projectReads == 2)
        #expect(projects.rows?.count == 6 && !projects.failed)
    }
}

extension NewSessionProjectsStoreTests {
    @Test func definiteBranchRejectionAllowsANewChoice() async throws {
        let scope = try await launch("missingBranch")
        let draft = scope.newWorkspace
        let project = try #require(draft.projects.selected)
        draft.projects.pick("removed", in: project, repository: "example/docs")
        draft.text = "Keep the question"
        #expect(await draft.create(in: scope) == nil)
        #expect(draft.interrupted == nil && draft.failure == .refused("repository_branch_not_found"))
        #expect(try await cache.createIntent(scope.key.account, organizationID: scope.key.organizationID).key == nil)
        #expect(draft.text == "Keep the question" && !draft.projects.blocked)
        draft.projects.pick("main", in: project, repository: "example/docs")
        let chat = try #require(await draft.create(in: scope))
        #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
    }
}

extension NewSessionProjectsStoreTests {
    @Test func legacyPickerExpirySurvivesFailedRetryUntilConfirmedListing() async throws {
        let scope = try await launch("legacy")
        let draft = scope.newWorkspace
        guard case .listing(let list) = draft.projects.legacy else { throw ShellError.missingFixture }
        let row = try #require(list.repositories?.first)
        draft.choose(row)
        draft.text = "Keep these words"
        #expect(draft.canCreate)
        for state in ["legacyExpired", "legacyOffline", "legacy"] {
            await server.scenario(state)
            await scope.workspaces.loadRepositories()
            draft.projects.legacyUpdated(in: scope)
            #expect(draft.projects.legacyExpired == (state != "legacy"))
            #expect(draft.canCreate == (state == "legacy"))
            #expect(draft.repository?.id == row.id && draft.text == "Keep these words")
        }
    }

    private func start(_ transport: CreationReplies) async throws -> OrganizationStores {
        let app = AppDependencies(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                  now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.newWorkspace.settled()
        await scope.newWorkspace.projects.refresh(in: scope)
        return scope
    }

    @Test func availableAgentStartsOnceWithoutCorrection() async throws {
        let transport = CreationReplies(server)
        let scope = try await start(transport)
        let draft = scope.newWorkspace
        guard case .listing(let list) = draft.projects.legacy else { throw ShellError.missingFixture }
        draft.choose(try #require(list.repositories?.first))
        draft.picked = AgentChoice(agent: "codex", model: "gpt-5.5", permissionMode: "bypass")
        draft.text = "First request"
        let chat = try #require(await draft.create(in: scope))
        await scope.chats.store(for: chat)?.sender.posting?.value
        #expect(await transport.creates.count == 1)
        let posts = await transport.posts
        #expect(posts.count == 1)
        let sent = try JSONDecoder().decode(CloudPromptRequest.self, from: #require(posts.first))
        #expect(sent.agentId == .codex)
        #expect(draft.interrupted == nil && draft.correctionSource == nil)
        #expect(!draft.send(in: scope, checking: true))
    }

    @Test(arguments: [false, true])
    func explicitAgentReplacementReplaysOnlyTheCommittedPrompt(laterDraft: Bool) async throws {
        let transport = CreationReplies(server, removeOnCreate: true)
        let scope = try await start(transport)
        let draft = scope.newWorkspace
        guard case .listing(let list) = draft.projects.legacy else { throw ShellError.missingFixture }
        let project = try #require(list.repositories?.first)
        draft.choose(project)
        draft.picked = AgentChoice(agent: "codex", model: "gpt-5.5", permissionMode: "bypass")
        draft.text = "First request"
        draft.restore([PromptAttachment(id: "first", name: "first.md", content: .text("first"))])
        #expect(draft.send(in: scope))
        let original = try #require(draft.pending?.messages.first)
        #expect(await draft.attempt?.value == nil)
        let workspace = try #require(draft.correctionSource)
        #expect(await transport.posts.isEmpty)
        #expect(await transport.creates.count == 1)
        if laterDraft {
            draft.text = "Next request"
            draft.restore([PromptAttachment(id: "next", name: "next.md", content: .text("next"))])
            await draft.settled()
            scope.invalidate()
        }
        let current = laterDraft ? try await start(transport) : scope
        let back = current.newWorkspace
        #expect(back.correctionSource == workspace)
        await current.workspaces.loadAgentOptions(workspace)
        guard case .options(let options) = current.workspaces.agentOptions(workspace)?.value else { throw ShellError.missingFixture }
        let replacement = try #require(options.requested(.init(agent: "claude", model: "", permissionMode: ""), keeping: nil))
        let previous = try #require(back.correction(in: current.workspaces)?.choice)
        back.replaceAgent(previous, with: replacement, source: nil, in: current)
        #expect(back.correction(in: current.workspaces)?.choice == previous)
        #expect(!back.send(in: current, checking: true))
        back.replaceAgent(previous, with: replacement, source: workspace, in: current)
        #expect(back.correction(in: current.workspaces)?.choice == replacement)
        #expect(back.canResumeCorrection(in: current.workspaces) == !laterDraft)
        #expect(back.send(in: current, checking: laterDraft))
        #expect(back.pending?.messages == [original] && back.pending?.agent == replacement)
        let chat = try #require(await back.attempt?.value)
        #expect(chat.workspace == workspace)
        await current.chats.store(for: chat)?.sender.posting?.value
        let calls = await transport.creates
        #expect(calls.count == 2 && calls.first?.0 == calls.last?.0 && calls.first?.1 == calls.last?.1)
        let posts = await transport.posts
        #expect(posts.count == 1)
        let sent = try JSONDecoder().decode(CloudPromptRequest.self, from: #require(posts.first))
        #expect(sent.userMessageId == original.id && sent.agentId == .claude)
        #expect((sent.bubble?.displayText ?? PromptAttachment.recover(sent).text) == original.text)
        #expect(await server.sentAttachments == [["first.md"]])
        #expect(!back.send(in: current, checking: true))
        if laterDraft {
            #expect(back.text == "Next request" && back.attachments.map(\.id) == ["next"])
            #expect(back.picked?.agent == "codex")
        }
    }
}
