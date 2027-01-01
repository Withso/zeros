import Foundation
import SwiftUI
import Testing
import UIKit
@testable import ZerosCore
@testable import Zeros

@MainActor struct NewSessionEntryStoreTests {
    private let cache = GRDBChatCache.inMemory()
    private let server = FixtureTransport()

    private func session() -> SessionStore {
        AppDependencies(transport: server, credentials: { FixtureTransport.account }, cache: cache,
                        now: Date.init, uuid: UUID.init).session
    }

    private func target(_ query: String) throws -> SessionEntry {
        let url = try #require(URL(string: "zeros-alpha://create?repo=" + query))
        return .link(try #require(CreateLink(url, channel: .alpha)))
    }

    @Test func coldAndWarmRoutesAreConsumedOnlyByTheirOwner() async throws {
        for channel in [AppChannel.production, .alpha] {
            let app = session()
            let url = try #require(URL(string: channel.createScheme + "://create?repo=example/docs&prompt=Review"))
            let route = try #require(AppDestination(url, bundle: channel.rawValue))
            app.entries.receive(route, in: app)
            await app.open()
            let scope = try #require(app.scope)
            let action = AppEntries.Action.newSession(try target("example/docs&prompt=Review"))
            #expect(app.entries.take(in: app, scope: scope) == action)
            #expect(app.entries.take(in: app, scope: scope) == nil)
            app.entries.receive(route, in: app)
            #expect(app.entries.take(in: app, scope: scope) == action)
            let invalid = try #require(URL(string: channel.createScheme + "://invite?other=one"))
            #expect(AppDestination(invalid, bundle: channel.rawValue) == .home)
            for path in ["auth/callback?repo=example/docs&prompt=Discard", "invite?repo=example/docs&prompt=Discard",
                         "create?repo=example/docs&prompt=Review%E2%80%AEthis",
                         "create?repo=example/docs&branch=ma%F3%A0%81%A1in&prompt=Discard"] {
                let address = try #require(URL(string: channel.createScheme + "://" + path))
                app.entries.receive(route, in: app)
                app.entries.receive(try #require(AppDestination(address, bundle: channel.rawValue)), in: app)
                #expect(app.entries.take(in: app, scope: scope) == .home)
                #expect(app.entries.take(in: app, scope: scope) == nil)
            }
            #expect(scope.newWorkspace.text.isEmpty && scope.newWorkspace.projects.entryID == nil)
            app.entries.receive(route, in: app)
            app.select(app.organizations[1].id)
            let next = try #require(app.scope)
            #expect(app.entries.take(in: app, scope: next) == nil)
            #expect(next.newWorkspace.text.isEmpty)
        }
    }

    @Test func shortcutsRoundTripAndDisappearOnRemoval() async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        await scope.workspaces.load()
        let items = SessionShortcut.menu(in: app)
        #expect(items.count <= 4)
        let id = try #require(items.first?.workspace)
        let other = try #require(items.dropFirst().first?.workspace)
        scope.workspaces.showing(other)
        #expect(SessionShortcut.menu(in: app).first?.workspace == other)
        scope.workspaces.showing(id)
        let workspace = try #require(items.first)
        let newSession = try #require(items.last)
        let action = try #require(SessionShortcut.destination(workspace.item))
        let create = try #require(SessionShortcut.destination(newSession.item))
        app.entries.receive(create, in: app)
        #expect(app.entries.take(in: app, scope: scope) == .newSession(nil))
        let cold = session()
        cold.entries.receive(action, in: cold)
        await cold.open()
        let restored = try #require(cold.scope)
        #expect(cold.entries.take(in: cold, scope: restored) == .workspace(scope.key.workspace(id)))
        app.entries.receive(action, in: app)
        scope.workspaces.revoke(id)
        #expect(app.entries.take(in: app, scope: scope) == nil)
        #expect(!SessionShortcut.menu(in: app).contains { $0.workspace == id })
        app.select(app.organizations[1].id)
        let next = try #require(app.scope)
        app.entries.receive(create, in: app)
        #expect(app.entries.take(in: app, scope: next) == nil)
        #expect(SessionShortcut.menu(in: app).allSatisfy { $0.owner == next.key })
        let otherCold = session()
        otherCold.entries.receive(.shortcut(next.key, workspace: nil), in: otherCold)
        await otherCold.open()
        #expect(otherCold.scope?.key == next.key)
        let wrong = OrganizationKey(account: .init(environment: "other", accountID: scope.key.account.accountID),
                                    organizationID: next.key.organizationID)
        app.entries.receive(.shortcut(wrong, workspace: nil), in: app)
        #expect(app.entries.take(in: app, scope: next) == nil)
    }

    @Test func newSessionShortcutRestoresDiskDraftBeforeAndAfterOpening() async throws {
        let account = FixtureTransport.account
        let directory = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let words = String(repeating: "read the whole file ", count: 9) + "review every change."
        try #require(words.utf16.count == 200)
        let file = PromptAttachment(id: "note", name: "note.txt", content: .text("Keep"))
        func fresh(_ disk: GRDBChatCache) -> SessionStore {
            AppDependencies(transport: server, credentials: { account }, cache: disk,
                            now: Date.init, uuid: UUID.init).session
        }
        func saveAndLeave() async throws -> SessionShortcut {
            let app = fresh(GRDBChatCache(directory: directory))
            await app.open()
            let other = try #require(app.organizations.dropFirst().first)
            app.select(other.id)
            try #require(app.scope?.key.organizationID == other.id)
            let draft = try #require(app.scope?.newWorkspace)
            await draft.settled()
            draft.text = words
            draft.selection = NSRange(location: 200, length: 0)
            draft.restore([file])
            await draft.settled()
            return try #require(SessionShortcut.menu(in: app).first { $0.workspace == nil })
        }

        let disk = GRDBChatCache(directory: directory)
        let shortcut = try await saveAndLeave()
        let route = try #require(SessionShortcut.destination(shortcut.item))
        let app = fresh(disk)
        app.entries.receive(route, in: app)
        await app.open()
        let scope = try #require(app.scope)
        #expect(scope.key == shortcut.owner)
        let draft = scope.newWorkspace
        func consume() {
            guard case .newSession(let target) = app.entries.take(in: app, scope: scope) else {
                Issue.record("Expected a New session shortcut")
                return
            }
            #expect(target == nil)
            draft.openEntry(target, in: scope)
            #expect(app.entries.take(in: app, scope: scope) == nil)
        }
        consume()
        await draft.settled()
        #expect(draft.text == words)
        #expect(draft.attachments.compactMap(\.ready) == [file])
        // Disk restores the end caret. An already presented editor keeps its live selection.
        #expect(draft.selection == NSRange(location: 200, length: 0))
        let page = UUID()
        draft.presenting = page
        let selection = NSRange(location: 23, length: 7)
        draft.selection = selection
        app.entries.receive(route, in: app)
        consume()
        await draft.settled()
        #expect(draft.presenting == page)
        #expect(draft.selection == selection)
        #expect(draft.text == words)
        #expect(draft.attachments.compactMap(\.ready) == [file])
        #expect(await server.startAttempts.isEmpty)
        #expect(await server.promptAttempts.isEmpty)
        try await disk.purge(account)
    }

    @Test func restoredAndOpenDraftKeepWordsFilesAndCaret() async throws {
        await server.scenario("many")
        let first = session()
        await first.open()
        let saved = try #require(first.scope?.newWorkspace)
        await saved.settled()
        saved.text = "My changes"
        saved.restore([PromptAttachment(id: "note", name: "note.txt", content: .text("keep"))])
        await saved.settled()
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        draft.openEntry(try target("EXAMPLE/Docs&branch=develop&prompt=Ignore"), in: scope)
        await draft.settled()
        await draft.projects.refresh(in: scope)
        #expect(draft.text == "My changes" && draft.projects.entryNotice == .kept)
        #expect(draft.attachments.first?.ready?.content == .text("keep"))
        let project = try #require(draft.projects.selected)
        let start = try #require(draft.selections.first?.start)
        draft.projects.pickStart(start.merging(into: "other"), in: project)
        draft.selection = NSRange(location: 1, length: 3)
        draft.openEntry(try target("example/docs&branch=release/2.0&prompt=Ignore"), in: scope)
        draft.text = "Typing"
        await draft.projects.refresh(in: scope)
        #expect(draft.selection == NSRange(location: 1, length: 3))
        #expect(draft.text == "Typing" && draft.attachments.count == 1)
        let request = try #require(draft.startRequest(in: scope.workspaces, verify: false))
        #expect(request.baseBranch == "release/2.0" && request.sourceBranch == nil)
        #expect(draft.selections.first?.start.destination == nil)
        #expect(await server.startAttempts.isEmpty)
        await draft.settled()
        let record = try await NewSessionStorage(cache: cache, owner: scope.key).load()
        #expect(record?.text == "Typing" && record?.attachments.count == 1)
    }

    @Test func simultaneousTypingAndRestorationKeepBothPersonalEdits() async throws {
        let app = session()
        await app.open()
        let draft = try #require(app.scope?.newWorkspace)
        await draft.settled()
        draft.text = "Saved"
        await draft.settled()
        app.select(app.organizations[1].id)
        app.select(app.organizations[0].id)
        let scope = try #require(app.scope)
        let current = scope.newWorkspace
        #expect(!current.loadedDraft)
        current.openEntry(try target("example/project&prompt=Replace"), in: scope)
        current.text = "Typed"
        current.selection = NSRange(location: 2, length: 2)
        await current.settled()
        await current.projects.refresh(in: scope)
        #expect(current.text == "Saved\n\nTyped")
        #expect(current.selection == NSRange(location: 9, length: 2))
        #expect(current.projects.entryNotice == .kept)
    }

    @Test func missingProjectNeverFallsBackToPreviousOrOnlyProject() async throws {
        await server.scenario("one")
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        await draft.projects.refresh(in: scope)
        let only = try #require(draft.projects.selected)
        draft.openEntry(try target("example/docs&branch=develop"), in: scope)
        await draft.projects.refresh(in: scope)
        #expect(draft.projects.entryNotice == nil && draft.text.isEmpty)
        #expect(draft.projects.request?.baseBranch == "develop")
        draft.openEntry(try target("example/tools&prompt=Read+this"), in: scope)
        await draft.projects.refresh(in: scope)
        draft.projects.reconcile(in: scope)
        #expect(draft.projects.selected == nil && !draft.canBegin)
        #expect(draft.text == "Read this" && draft.projects.entryNotice == .missing("tools"))
        draft.projects.choose(only)
        #expect(draft.projects.entryNotice == nil && draft.text == "Read this")
        draft.openEntry(try target("example/docs&prompt=Other"), in: scope)
        draft.text = ""
        await draft.projects.refresh(in: scope)
        #expect(draft.text.isEmpty && draft.projects.entryNotice == nil)
    }

    @Test func onlyRepositoryHeadingsOfferNewSession() async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        await scope.workspaces.openHome()
        let groups = scope.workspaces.groups(now: Date(), starts: [])
        let group = try #require(groups.first { $0.key.repository == "example/project" })
        try #require(!group.rows.isEmpty)
        let entry = SessionEntry.heading(repository: "example/project", projectID: nil)
        #expect(group.sessionEntry == entry)
        let status = RowGroupKey.status(.idle)
        for key in [status, .archived, .part(status, of: group.key)] {
            let other = RowGroup(key: key, rows: group.rows)
            #expect(other.sessionEntry == nil)
        }
        let nested = RowGroup(key: .part(group.key, of: status), rows: group.rows)
        #expect(nested.sessionEntry == entry)
    }

    @Test func projectIdentityBeatsNamesAndOrganizationBeatsPersonal() async throws {
        await server.scenario("many")
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        await scope.newWorkspace.settled()
        await scope.newWorkspace.projects.refresh(in: scope)
        let rows = try #require(scope.newWorkspace.projects.rows)
        let docs = try #require(rows.first)
        let mobile = try #require(rows.first { $0.repositories.count > 1 })
        let source = try #require(mobile.repositories.first)
        let link = try target(source.repository)
        #expect(link.project(in: rows) == nil)
        let heading = SessionEntry.heading(repository: source.repository, projectID: mobile.id)
        #expect(heading.project(in: rows) == mobile)
        let copy = try JSONEncoder().encode(docs)
        var fields = try #require(JSONSerialization.jsonObject(with: copy) as? [String: Any])
        fields["level"] = "personal"
        fields["id"] = UUID().uuidString
        let personal = try JSONDecoder().decode(CloudProject.self, from: JSONSerialization.data(withJSONObject: fields))
        let match = try target("Example/DOCS")
        #expect(match.project(in: [personal, docs]) == docs)
        #expect(match.project(in: [personal]) == personal)
        let clone = try target("Example/DOCS.GiT")
        #expect(clone.repository == "Example/DOCS.GiT")
        #expect(clone.project(in: [personal, docs]) == docs)
    }

    @Test func pendingLookupCannotReplaceEditsOrExplicitChoices() async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        let gate = AsyncStream<Void>.makeStream()
        await server.scenario("stall", gate: gate.stream)
        draft.openEntry(try target("example/docs&prompt=Check"), in: scope)
        let lookup = Task { await draft.projects.refresh(in: scope) }
        while await server.projectReads == 0 { await Task.yield() }
        draft.text = "Edited"
        await server.scenario("many")
        gate.continuation.finish()
        await lookup.value
        #expect(draft.projects.selected == nil && !draft.canBegin)
        await draft.projects.reconnect(in: scope)
        #expect(draft.projects.selected?.name == "Docs" && draft.text == "Edited")
        let docs = try #require(draft.projects.selected)
        draft.openEntry(try target("example/website&prompt=Other"), in: scope)
        draft.projects.choose(docs)
        await draft.projects.refresh(in: scope)
        #expect(draft.projects.selected == docs && draft.projects.entryNotice == nil)
        draft.openEntry(try target("example/website&prompt=Other"), in: scope)
        app.select(app.organizations[1].id)
        await draft.projects.refresh(in: scope)
        #expect(draft.projects.entryID == nil && app.scope?.newWorkspace.text == "")
    }

    @Test func interruptedCreateKeepsItsRequestAndMessages() async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        draft.openEntry(try target("example/notes&prompt=Original"), in: scope)
        await draft.projects.refresh(in: scope)
        draft.pendingShown = true
        #expect(await draft.create(in: scope) == nil)
        await draft.settled()
        let original = try #require(draft.interrupted)
        let count = await server.startAttempts.count
        let cold = session()
        await cold.open()
        let next = try #require(cold.scope)
        let restored = next.newWorkspace
        restored.openEntry(try target("example/project&prompt=Replace"), in: next)
        await restored.settled()
        await restored.projects.refresh(in: next)
        #expect(restored.interrupted == original && restored.text == "Original")
        #expect(restored.projects.entryNotice == nil)
        #expect(await server.startAttempts.count == count)
    }

    @Test(arguments: ["EXAMPLE/Project", "EXAMPLE/Project.git"])
    func legacyLinkClearsPullAndWaitsForSend(repository: String) async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        draft.openEntry(.heading(repository: "example/project", projectID: nil), in: scope)
        await draft.projects.refresh(in: scope)
        let key = try #require(draft.selections.first?.scope)
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        draft.pickStart(.init(scope: key, selected: nil).choosing(pull).merging(into: "trunk"), in: scope)
        draft.openEntry(try target(repository + "&branch=develop&prompt=Review"), in: scope)
        await draft.projects.refresh(in: scope)
        await draft.recheckStarts(in: scope.workspaces)
        let request = try #require(draft.startRequest(in: scope.workspaces, verify: true))
        #expect(request.baseBranch == "develop" && request.sourceBranch == nil)
        #expect(draft.start?.destination == nil && draft.start?.pullNumber == nil)
        #expect(draft.text == "Review" && draft.projects.entryNotice == .review)
        #expect(await server.startAttempts.isEmpty)
        let item = try #require(draft.begin(in: scope, sending: true))
        #expect(item.request == request && item.messages.first?.text == "Review")
        await item.flight?.value
        let attempts = await server.startAttempts
        #expect(attempts.count == 1 && attempts.first?.0 == request && attempts.first?.1 == item.id)
        #expect(draft.projects.entryNotice == nil)
    }

    @Test(arguments: [false, true], [false, true])
    func closingDuringRestoreMergesPersonalEdits(switchOrganization: Bool, fromIcon: Bool) async throws {
        let app = session()
        await app.open()
        let first = try #require(app.scope)
        let other = app.organizations[1].id
        let saved = PromptAttachment(id: "saved", name: "saved.txt", content: .text("Before"))
        let typed = PromptAttachment(id: "typed", name: "typed.txt", content: .text("After"))
        await first.newWorkspace.settled()
        first.newWorkspace.text = "Saved"
        first.newWorkspace.restore([saved])
        await first.newWorkspace.settled()
        app.select(other)
        app.select(first.key.organizationID)
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        try #require(!draft.loadedDraft)
        if fromIcon {
            let shortcut = try #require(SessionShortcut.menu(in: app).first { $0.workspace == nil })
            app.entries.receive(try #require(SessionShortcut.destination(shortcut.item)), in: app)
            try #require(app.entries.take(in: app, scope: scope) == .newSession(nil))
            draft.openEntry(nil, in: scope)
        } else {
            draft.openEntry(try target("example/project&prompt=Discard"), in: scope)
        }
        draft.text = "Typed"
        draft.restore([typed])
        if switchOrganization { app.select(other) } else { draft.projects.leaveEntry() }
        await draft.settled()
        if switchOrganization { #expect(app.scope?.newWorkspace.text == "") }
        let cold = session()
        await cold.open()
        let restored = try #require(cold.scope?.newWorkspace)
        await restored.settled()
        #expect(restored.text == "Saved\n\nTyped")
        #expect(restored.attachments.compactMap(\.ready) == [saved, typed])
        #expect(restored.projects.entryID == nil && restored.projects.entryNotice == nil)
    }

    @Test(arguments: ["one", "replaced", "legacy"])
    func refreshCannotRedirectLinkedWords(scenario: String) async throws {
        await server.scenario("many")
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        let name = scenario == "one" ? "website" : "docs"
        draft.openEntry(try target("example/" + name + "&prompt=Review"), in: scope)
        await draft.projects.refresh(in: scope)
        try #require(draft.projects.selected != nil)
        let tile = PromptAttachment(id: "note", name: "note.txt", content: .text("Keep"))
        draft.restore([tile])
        draft.projects.leaveEntry()
        await server.scenario(scenario)
        await draft.projects.refresh(in: scope)
        #expect(draft.projects.selected == nil && !draft.canBegin)
        #expect(draft.projects.entryNotice == .missing(name) && draft.text == "Review")
        await draft.settled()
        await server.scenario("many")
        let cold = session()
        await cold.open()
        let next = try #require(cold.scope)
        let reopened = next.newWorkspace
        await reopened.settled()
        await reopened.projects.refresh(in: next)
        #expect(!reopened.canBegin && reopened.projects.entryNotice == .missing(name))
        #expect(reopened.text == "Review" && reopened.attachments.compactMap(\.ready) == [tile])
        let docs = try #require(reopened.projects.rows?.first)
        reopened.projects.choose(docs)
        #expect(reopened.projects.selected == docs && reopened.projects.entryNotice == nil)
        #expect(reopened.text == "Review")
        #expect(reopened.attachments.compactMap(\.ready) == [tile])
        #expect(await server.startAttempts.isEmpty)
        #expect(await server.promptAttempts.isEmpty)
    }

    @Test(arguments: ["free", "hold"])
    func planChangeKeepsLinkedDraftEditableWithoutStarting(seat: String) async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        let file = PromptAttachment(id: "note", name: "note.txt", content: .text("Keep"))
        draft.restore([file])
        draft.presenting = UUID()
        await server.scenario(seat)
        let link = try #require(URL(string: "zeros-alpha://create?repo=example/docs&prompt=Review"))
        app.entries.receive(try #require(AppDestination(link, bundle: AppChannel.alpha.rawValue)), in: app)
        guard case .newSession(let target) = app.entries.take(in: app, scope: scope) else {
            Issue.record("The link did not open a draft")
            return
        }
        draft.openEntry(target, in: scope)
        await draft.projects.refresh(in: scope)
        await draft.projects.waitForAccess()
        try #require(scope.organization()?.seat == seat && !scope.canStartWorkspace)
        #expect(scope.canEditWorkspaceDraft)
        #expect(draft.text == "Review" && draft.attachments.first?.ready == file)
        let project = try #require(draft.projects.selected)
        #expect(project.name == "Docs")
        let screen = try #require(draft.presenting)
        draft.dictationInsertion(on: screen, in: scope)("again")
        #expect(draft.text == "Review again")
        draft.text = "Edited"
        draft.selection = NSRange(location: 2, length: 2)
        draft.openEntry(try self.target("example/docs&branch=develop&prompt=Replace"), in: scope)
        await draft.projects.refresh(in: scope)
        await draft.projects.waitForAccess()
        #expect(draft.selection == NSRange(location: 2, length: 2))
        #expect(draft.text == "Edited" && draft.attachments.first?.ready == file)
        #expect(draft.projects.request?.baseBranch == "develop")
        await draft.recheckStarts(in: scope.workspaces)
        try #require(draft.canCreate)
        #expect(draft.begin(in: scope, sending: true) == nil)
        #expect(draft.begin(in: scope, sending: false) == nil)
        #expect(!draft.send(in: scope))
        #expect(draft.starts.isEmpty && draft.pending == nil)
        await draft.settled()

        let shortcut = try #require(SessionShortcut.menu(in: app).first { $0.workspace == nil })
        let cold = session()
        cold.entries.receive(try #require(SessionShortcut.destination(shortcut.item)), in: cold)
        await cold.open()
        let next = try #require(cold.scope)
        try #require(next.key == scope.key && !next.canStartWorkspace)
        guard case .newSession(nil) = cold.entries.take(in: cold, scope: next) else {
            Issue.record("The shortcut did not open the saved draft")
            return
        }
        let restored = next.newWorkspace
        restored.openEntry(nil, in: next)
        await restored.settled()
        await restored.projects.refresh(in: next)
        await restored.projects.waitForAccess()
        #expect(restored.text == "Edited" && restored.attachments.first?.ready == file)
        #expect(restored.projects.selected == project && restored.projects.request?.baseBranch == "develop")
        #expect(!restored.send(in: next))
        #expect(await server.projectWarms == 0)
        #expect(await server.explicitStarts.isEmpty)
        #expect(await server.startAttempts.isEmpty)
        #expect(await server.promptAttempts.isEmpty)
        cold.select(cold.organizations[1].id)
        let other = try #require(cold.scope?.newWorkspace)
        await other.settled()
        #expect(other.text.isEmpty && other.attachments.isEmpty)
    }

    @Test func restrictedMemberCanEditLegacyBranchUntilAccessReturns() async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        draft.openEntry(try target("example/project&prompt=Review"), in: scope)
        await draft.projects.refresh(in: scope)
        let key = try #require(draft.selections.first?.scope)
        await server.scenario("hold")
        await scope.recheckMembership()
        try #require(!scope.canStartWorkspace)
        draft.pickStart(.init(scope: key, selected: "develop"), in: scope)
        #expect(draft.branch == "develop" && draft.text == "Review")
        #expect(!draft.send(in: scope))
        await server.scenario("legacy")
        await scope.recheckMembership()
        await draft.projects.refresh(in: scope)
        await draft.recheckStarts(in: scope.workspaces)
        #expect(scope.canStartWorkspace && draft.canCreate)
        #expect(draft.startRequest(in: scope.workspaces, verify: true)?.baseBranch == "develop")
        #expect(await server.startAttempts.isEmpty)
        #expect(await server.promptAttempts.isEmpty)
    }

    @Test func outsiderCannotEditOrResolveALink() async throws {
        await server.scenario("many")
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        let member = try #require(scope.organization())
        var fields = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(member)) as? [String: Any])
        fields["role"] = "viewer"
        fields["seat"] = "free"
        let viewer = try JSONDecoder().decode(CloudOrganizationSummary.self, from: JSONSerialization.data(withJSONObject: fields))
        scope.organization = { viewer }
        #expect(!scope.canEditWorkspaceDraft)
        draft.openEntry(try target("example/docs&prompt=Ignore"), in: scope)
        await draft.projects.refresh(in: scope)
        #expect(draft.projects.entryID == nil && draft.text.isEmpty)
        #expect(await server.projectReads == 0)
        let screen = UUID()
        draft.presenting = screen
        draft.dictationInsertion(on: screen, in: scope)("Ignore")
        #expect(draft.text.isEmpty)
    }

    @Test func accessReturningAtOpenAppliesOnlyTheCurrentEntry() async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        await server.scenario("off")
        await scope.recheckMembership()
        try #require(!scope.canStartWorkspace)
        draft.openEntry(try target("example/docs&prompt=Discard"), in: scope)
        await draft.projects.refresh(in: scope)
        #expect(draft.projects.entryID == nil && draft.text.isEmpty)
        await server.scenario("many")
        draft.openEntry(try target("example/website&prompt=Review"), in: scope)
        try #require(draft.projects.entryID != nil)
        await draft.projects.refresh(in: scope)
        #expect(scope.canStartWorkspace && draft.projects.selected?.name == "Website")
        #expect(draft.projects.entryID == nil && draft.text == "Review")
    }

    @Test func legacyEntryLoadsOptionsWhenAccessReturnsOnTheSamePage() async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        await scope.workspaces.openHome()
        let source = try #require(scope.workspaces.agentSource)
        await server.scenario("off")
        await scope.recheckMembership()
        try #require(!scope.canStartWorkspace && scope.workspaces.agentSource == source)

        let gate = AsyncStream<Void>.makeStream()
        let confirm = scope.confirmEntryMembership
        var checking = false
        scope.confirmEntryMembership = {
            checking = true
            for await _ in gate.stream { break }
            return await confirm()
        }
        draft.openEntry(try target("example/project&prompt=Review"), in: scope)
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: NavigationStack {
            WorkspaceCreator(scope: scope) { _ in false }
        })
        window.isHidden = false
        defer {
            gate.continuation.finish()
            window.isHidden = true
        }
        try await sessionWait { checking && draft.presenting != nil }
        await sessionSettle()
        let page = try #require(draft.presenting)
        #expect(scope.workspaces.agentOptions(source) == nil)
        await server.scenario("legacy")
        gate.continuation.finish()
        try await sessionWait {
            draft.projects.entryID == nil && scope.workspaces.agentOptions(source)?.value != nil
        }
        #expect(scope.canStartWorkspace && draft.presenting == page && scope.workspaces.agentSource == source)
        #expect(draft.projects.rows == nil && draft.repository?.repository == "example/project")
        #expect(draft.text == "Review" && draft.canCreate)
        #expect(await server.startAttempts.isEmpty)
        #expect(await server.promptAttempts.isEmpty)
    }

    @Test func aReadStartedBeforeDeliveryCannotResolveTheLink() async throws {
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        let gate = AsyncStream<Void>.makeStream()
        await server.scenario("delayedEmpty", gate: gate.stream)
        let stale = Task { await draft.projects.refresh(in: scope) }
        while await server.projectReads == 0 { await Task.yield() }
        draft.openEntry(try target("example/website&prompt=Discard"), in: scope)
        let first = Task { await draft.projects.refresh(in: scope) }
        draft.openEntry(try target("example/docs&prompt=Keep"), in: scope)
        let second = Task { await draft.projects.refresh(in: scope) }
        await server.scenario("many")
        gate.continuation.finish()
        await stale.value
        await first.value
        await second.value
        #expect(await server.projectReads == 2)
        #expect(draft.projects.selected?.name == "Docs" && draft.text == "Keep")
        #expect(draft.projects.entryNotice == .review)
    }

    @Test func cancelledLookupCannotUseTheSavedDirectory() async throws {
        await server.scenario("one")
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        await draft.projects.refresh(in: scope)
        await server.scenario("cancelled")
        draft.openEntry(try target("example/website&prompt=Check"), in: scope)
        await draft.projects.refresh(in: scope)
        #expect(draft.projects.entryID != nil && draft.projects.entryNotice == nil && !draft.canBegin)
        await server.scenario("many")
        await draft.projects.reconnect(in: scope)
        #expect(draft.projects.selected?.name == "Website" && draft.text == "Check")
    }

    @Test func earlierOrganizationRemovalAllowsAMemberWorkspaceLink() async throws {
        let app = session()
        await app.open()
        let me = try #require(app.identity.value)
        let other = app.organizations[1].id
        let data = try JSONEncoder().encode(me)
        var fields = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rows = try #require(fields["organizations"] as? [[String: Any]])
        fields["organizations"] = rows.filter { $0["id"] as? String == other }
        let updated = try JSONDecoder().decode(CloudMeResponse.self, from: JSONSerialization.data(withJSONObject: fields))
        app.identity.retain(updated)
        await app.verified(updated)
        try #require(app.removed != nil && app.scope == nil)
        let bundle = AppChannel.alpha.rawValue
        let id = UUID().uuidString.lowercased()
        let url = try #require(URL(string: bundle + "://workspace/" + other + "/" + id))
        app.entries.receive(try #require(AppDestination(url, bundle: bundle)), in: app)
        let scope = try #require(app.scope)
        #expect(scope.key.organizationID == other && app.removed == nil)
        #expect(app.entries.take(in: app, scope: scope) == .workspace(scope.key.workspace(id)))
    }

    @Test func archivedHistoryDoesNotCrowdOutLiveShortcuts() async throws {
        let app = session()
        await app.open()
        app.select(try #require(app.organizations.first { $0.isPersonal }).id)
        let store = try #require(app.scope?.workspaces)
        store.change { $0.showArchived = true }
        await store.load()
        let live = store.documents.filter { $0.archivedAt == nil }.prefix(3).map(\.id)
        let archived = store.documents.filter { $0.archivedAt != nil }.prefix(5).map(\.id)
        try #require(live.count == 3 && archived.count == 5)
        for id in live + archived { store.showing(id) }
        #expect(SessionShortcut.menu(in: app).compactMap(\.workspace) == Array(live.reversed()))
        #expect(store.recent(in: nil).map(\.id) == Array(archived.reversed()))
    }

    @Test func rejectedDeliveryRecoversTheDraftAndOnlySendPosts() async throws {
        await server.scenario("linkedUpload")
        let app = session()
        await app.open()
        let scope = try #require(app.scope)
        let draft = scope.newWorkspace
        await draft.settled()
        draft.openEntry(try target("example/website.git&branch=develop&prompt=Review"), in: scope)
        await draft.projects.refresh(in: scope)
        let website = try #require(draft.projects.selected)
        #expect(website.name == "Website" && draft.projects.request?.baseBranch == "develop")
        let file = PromptAttachment(id: "note", name: "note.txt", content: .text("Keep"))
        draft.restore([file])
        let bad = try #require(URL(string: "zeros-alpha://create?repo=example/docs&prompt=Discard&%72epo=example/website"))
        app.entries.receive(try #require(AppDestination(bad, bundle: AppChannel.alpha.rawValue)), in: app)
        #expect(app.entries.take(in: app, scope: scope) == .home)
        await draft.settled()
        let cold = session()
        await cold.open()
        let next = try #require(cold.scope)
        let restored = next.newWorkspace
        await restored.settled()
        await restored.projects.refresh(in: next)
        await restored.recheckStarts(in: next.workspaces)
        #expect(restored.projects.entryNotice == nil && restored.projects.selected == website)
        #expect(restored.text == "Review" && restored.attachments.first?.ready == file)
        #expect(restored.attachments.count == 1 && restored.projects.request?.baseBranch == "develop")
        let bytes = try await cache.attachments.newSessionFile(file.id, account: next.key.account,
                                                              organizationID: next.key.organizationID)
        #expect(bytes == Data("Keep".utf8))
        #expect(await server.startAttempts.isEmpty)
        #expect(await server.promptAttempts.isEmpty)
        let item = try #require(restored.begin(in: next, sending: true))
        let message = try #require(item.messages.first)
        #expect(message.attachments == [file])
        await item.flight?.value
        let chat = try #require(item.opened)
        await next.chats.store(for: chat)?.sender.posting?.value
        // The first drain can end while the tile is uploading. Its acknowledgement resumes the queue.
        try await sessionWait(10) { await !server.sentAttachments.isEmpty }
        let creates = await server.startAttempts
        let posts = await server.promptAttempts
        try #require(creates.count == 1 && posts.count == 1)
        let request = creates[0].0
        #expect(request.organizationId == next.key.organizationID && request.projectId == website.id)
        #expect(request.repository == "example/website" && request.baseBranch == "develop")
        #expect(request.sourceBranch == nil && creates[0].1 == item.id)
        #expect(posts[0].creates == 1 && posts[0].prompt.chatId == chat.chatID)
        #expect(posts[0].prompt.userMessageId == message.id)
        #expect(PromptAttachment.recover(posts[0].prompt).text == "Review")
        #expect(await server.sentAttachments == [["note.txt"]])
        let path = AttachmentPolicy.path(id: file.id, name: file.name)
        let reference = PromptAttachment(id: file.id, name: file.name, content: .reference(
            path: path, absolutePath: "/workspace/" + path, mimeType: file.mimeType, size: bytes.count, kind: .file))
        #expect(PromptAttachment.recover(posts[0].prompt).attachments == [reference])
        let saved = try await next.chats.bridges[chat.workspace].request("attachment.write", [
            "attachmentId": .string(file.id), "filename": .string(file.name), "mimeType": .string(file.mimeType),
            "resolve": true, "base64": "",
        ], timeout: .seconds(5))
        #expect(saved.objectValue?["bytes"] == .integer(Int64(bytes.count)))
        let receipts = try await server.prompts(chat, query: .init(chatId: chat.chatID, includePayload: .omitted))
        #expect(receipts.items.map(\.receipt.userMessageId) == [message.id])
    }
}
