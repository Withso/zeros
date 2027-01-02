import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct StoreTests {
    @Test func exactKeyReadsCoalesceAndInvalidationFencesLateCompletion() async throws {
        let gate = Gate()
        let read = Resource<Int>()
        let first = try #require(read.start { await gate.value() })
        await gate.started()
        let second = try #require(read.start { Issue.record("duplicate read"); return 2 })
        #expect(first == second)
        read.invalidate()
        gate.finish(1)
        await first.value
        await second.value
        #expect(read.value == nil)
        #expect(!read.failed)
    }

    @Test func refreshRetainsConfirmedValueThroughFailureAndCancellation() async {
        let read = Resource<Int>()
        await read.load { 1 }
        await read.load { throw URLError(.notConnectedToInternet) }
        #expect(read.value == 1 && read.failed)
        await read.load { throw CancellationError() }
        #expect(read.value == 1 && !read.failed)
        #expect(read.ended == 3, "However a read ends, it is told")
    }

    @Test func homeStatusesFollowLiveTurnsAndAFinishIsUnreadUntilOpened() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let store = try #require(app.session.scope).workspaces
        await store.load()
        let row = try #require(store.documents.first { !$0.machineFailed && !$0.setupFailed })
        let id = row.id.lowercased()
        #expect(store.status(of: row) == .idle)
        store.setLive([id: ["chat": .working]])
        #expect(store.status(of: row) == .working)
        store.setLive([id: ["chat": .waiting]])
        #expect(store.status(of: row) == .needsYou)
        store.setLive([id: ["chat": .working]])
        store.setLive([id: [:]])
        #expect(store.status(of: row) == .needsYou)
        store.showing(row.id)
        #expect(store.status(of: row) == .idle)
        store.setLive([id: ["chat": .working]])
        store.setLive([id: [:]])
        #expect(store.status(of: row) == .idle)
        let groups = store.groups(now: .now)
        #expect(groups.flatMap(\.rows).count == store.documents(store.activeFilter).count)
        #expect(groups.contains { $0.key == .repository(row.repository) && $0.rows.contains { $0.id == row.id } })
        #expect(store.usedRepositories == groups.compactMap(\.key.repository))
    }

    /// As on the Mac, a teammate's workspace stands on Home once you follow or pin it. Search finds every one.
    @Test func homeLeavesOutATeammatesWorkspaceYouDoNotFollow() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
        func list(_ rows: [(id: String, sharing: String)]) -> ListTransport {
            let documents = rows.map { row in
                #"""
                {"id":"\#(row.id)","organizationId":"org","name":"Workspace \#(row.id)","repository":"example/\#(row.id)","branch":"b",
                 "baseBranch":"main","state":"running","createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z",
                 "placement":"cloud","version":2,"capabilities":{"design":false,"browser":false,"simulators":false,"terminal":true,
                 "files":true,"git":true,"agents":["codex"]}\#(row.sharing)}
                """#
            }
            let reply = #"{"teamSharing":1,"workspaces":[\#(documents.joined(separator: ","))],"nextCursor":null}"#
            return ListTransport { _, query in
                try JSONDecoder().decode(CloudWorkspaceListResponse.self, from: query.archived == .only
                    ? Data(#"{"teamSharing":1,"workspaces":[],"nextCursor":null}"#.utf8) : Data(reply.utf8))
            }
        }
        func theirs(following: Bool, pinned: Bool = false) -> String {
            #","creatorUserId":"someone","viewerRole":"member","following":\#(following),"pinned":\#(pinned)"#
        }
        let yours = #","creatorUserId":"\#(owner.account.accountID)","viewerRole":"creator","following":true"#
        let shared = WorkspaceStore(owner: owner, transport: list([
            ("a", yours), ("b", theirs(following: true)), ("c", theirs(following: false)), ("d", theirs(following: false, pinned: true)),
        ]), now: { .now })
        await shared.openHome()
        #expect(shared.sharesTeam)
        shared.change { $0.grouping = .owner }
        #expect(shared.groups(now: .now).map { $0.rows.map(\.id) } == [["a"], ["b", "d"]])
        #expect(shared.filterableRepositories == ["example/a", "example/b", "example/d"])
        #expect(shared.found("Workspace c", in: nil).map(\.id) == ["c"])

        // Nothing of yours, and nothing you follow: Home is empty, not filtered.
        let others = WorkspaceStore(owner: owner, transport: list([("c", theirs(following: false))]), now: { .now })
        await others.openHome()
        #expect(others.home == .empty)

        // Nobody shares here: a choice by owner made in another organization changes nothing.
        let alone = WorkspaceStore(owner: owner, transport: list([("a", ""), ("b", "")]), now: { .now })
        await alone.openHome()
        alone.change {
            $0.grouping = .owner
            $0.owners = [.following]
        }
        #expect(!alone.sharesTeam && alone.groups(now: .now).map(\.key) == [.repository("example/a"), .repository("example/b")])
    }

    /// The account stream closes on every trip to the background and when the connection is lost. An agent at work stays
    /// at work until the stream says otherwise, and one that finished meanwhile is unread, also after a relaunch.
    @Test func anAgentAtWorkStaysAtWorkWhileTheStreamIsAway() async throws {
        let fixture = FixtureTransport(), journal = GRDBChatCache.inMemory()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let transport = ListTransport { try await fixture.workspaces($0, query: $1) }
        func launch(_ journal: any SavedReadJournal) async -> WorkspaceStore {
            let store = WorkspaceStore(owner: owner, transport: transport, now: { .now }, saved: journal)
            await store.unreadRestored()
            await store.load()
            return store
        }
        let first = await launch(journal)
        let row = try #require(first.documents.first { !$0.machineFailed && !$0.setupFailed })
        let id = row.id.lowercased()
        first.setLive([id: ["chat": .working]])
        first.setLive([:])
        #expect(first.status(of: row) == .working)
        await first.savesSettled()

        let second = await launch(journal)
        #expect(second.status(of: row) == .idle)
        second.setLive([id: [:]])
        #expect(second.status(of: row) == .needsYou)
        await second.savesSettled()

        // One that can't read what was kept leaves it for the next.
        let unreadable = await launch(FailsOnce("unread", base: journal))
        #expect(unreadable.status(of: row) == .idle)
        unreadable.setLive(["other": ["chat": .working]])
        await unreadable.savesSettled()

        let third = await launch(journal)
        #expect(third.status(of: row) == .needsYou)
        third.showing(row.id)
        await third.savesSettled()
        #expect(await launch(journal).status(of: row) == .idle)
    }

    /// Someone renamed a workspace elsewhere: its document alone is read, once for a burst.
    @Test func aChangeElsewhereReadsThatWorkspaceAlone() async throws {
        let (owner, transport, store) = try await listed()
        let row = try #require(store.documents.last), before = await transport.queries.count
        await store.openWorkspace(owner.workspace(row.id))
        let opened = await transport.detailReads.count
        await transport.rename(row.id, to: "Renamed on the Mac")
        for _ in 0..<3 { store.hinted(WorkspaceHint(organizationID: owner.organizationID, workspaceID: row.id.uppercased())) }
        await store.hintsRead()
        #expect(store.documents.first { $0.id == row.id }?.name == "Renamed on the Mac")
        guard case .available(let open) = store.detail(owner.workspace(row.id))?.value else { Issue.record("not open"); return }
        #expect(open.name == "Renamed on the Mac")
        let after = await transport.queries.count, details = await transport.detailReads.count
        #expect(after == before && details == opened + 1)
    }

    /// A workspace made elsewhere joins the list, and one of another organization or after the account left reads nothing.
    @Test func aWorkspaceMadeElsewhereJoinsTheList() async throws {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let new = try #require(try await fixture.workspaces(owner, query: .init(organizationId: owner.organizationID)).workspaces.first?.id)
        let transport = ListTransport { _, _ in try Self.noWorkspaces() }
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init)
        store.gathering = .zero
        await store.load()
        #expect(store.documents.isEmpty)
        store.hinted(WorkspaceHint(organizationID: "other", workspaceID: new))
        await store.hintsRead()
        #expect(await transport.detailReads.isEmpty)
        store.hinted(WorkspaceHint(organizationID: owner.organizationID, workspaceID: new))
        await store.hintsRead()
        #expect(store.documents.map(\.id) == [new])
        store.invalidate()
        store.hinted(WorkspaceHint(organizationID: owner.organizationID, workspaceID: new))
        await store.hintsRead()
        #expect(await transport.detailReads.count == 1)
    }

    /// More than one change, a deleted workspace, and a document that can't be read all ask the list, once.
    @Test func otherChangesElsewhereReadTheList() async throws {
        let (owner, transport, store) = try await listed()
        let ids = store.documents.map(\.id)
        func reads(_ hints: [WorkspaceHint]) async -> (lists: Int, details: Int) {
            let lists = await transport.lists, details = await transport.detailReads.count
            for hint in hints { store.hinted(hint) }
            await store.hintsRead()
            return (await transport.lists - lists, await transport.detailReads.count - details)
        }
        #expect(await reads(ids.prefix(2).map { WorkspaceHint(organizationID: owner.organizationID, workspaceID: $0) }) == (1, 0))
        #expect(await reads([WorkspaceHint(organizationID: owner.organizationID, workspaceID: ids[0], deleted: true)]) == (1, 0))
        await transport.failDetails(true)
        #expect(await reads([WorkspaceHint(organizationID: owner.organizationID, workspaceID: ids[0])]) == (1, 1))
    }

    private func listed() async throws -> (OrganizationKey, ListTransport, WorkspaceStore) {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let transport = ListTransport { try await fixture.workspaces($0, query: $1) }
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init)
        store.gathering = .zero
        await store.load()
        return (owner, transport, store)
    }

    /// The turn ended and the machine went to sleep while the stream was away: a list read since then says so.
    @Test func aMachineReadAsStoppedEndsTheWorkKnownBefore() async throws {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let store = WorkspaceStore(owner: owner, transport: ListTransport { try await fixture.workspaces($0, query: $1) }, now: { .now })
        await store.load()
        let row = try #require(store.documents.first { $0.machineAtRest && !$0.setupFailed })
        let id = row.id.lowercased()
        // Woken after that read, so the read says nothing about this turn.
        store.setLive([id: ["chat": .working]])
        store.setLive([:])
        #expect(store.status(of: row) == .working && !store.stoppedSince(row.id))
        await store.load()
        #expect(store.status(of: row) == .idle && store.stoppedSince(row.id))
        store.setLive([id: ["chat": .working]])
        #expect(store.status(of: row) == .working)
    }

    @Test func switchingOrganizationsReplacesScopeEvenWhenReturningToFirst() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let first = try #require(app.session.scope)
        await first.workspaces.load()
        let document = try #require(first.workspaces.documents.first)
        let route = Route.workspace(first.key.workspace(document.id))
        #expect(first.authorizes(route))
        let workspace = first.key.workspace(document.id)
        await first.workspaces.loadSessions(in: workspace)
        let chatID = try #require(first.workspaces.sessions(in: workspace)?.value?.chats.first?.id)
        let key = ChatCacheKey(workspace: workspace, chatID: chatID)
        let chat = try #require(first.chats.store(for: key))
        #expect(chat.metadata?.id == chatID)
        chat.picked = AgentChoice(agent: "claude", model: "fixture-model", permissionMode: "bypass")
        await chat.loadQueue()
        #expect(chat.queue.value?.everyoneInChat.isEmpty == true)
        #expect(first.chats.store(for: key)?.picked?.model == "fixture-model")
        let secondID = try #require(app.session.organizations.first { $0.id != first.key.organizationID }?.id)
        app.session.select(secondID)
        let second = try #require(app.session.scope)
        #expect(!second.authorizes(route))
        #expect(first.workspaces.documents.isEmpty)
        #expect(chat.queue.value == nil && chat.metadata == nil && chat.picked == nil)
        await second.workspaces.load()
        #expect(second.workspaces.documents.isEmpty)
        app.session.select(first.key.organizationID)
        let again = try #require(app.session.scope)
        #expect(again !== first && again.workspaces.documents.isEmpty)
        await again.workspaces.load()
        #expect(again.authorizes(route))
        #expect(!first.authorizes(route))
    }

    /// The server pages by creation: a workspace made long ago and busy today is on a later page, and Home shows it first.
    @Test func aListIsReadToItsEndAndARefreshReplacesItOnlyOnceItsLastPageIsIn() async throws {
        let fixture = FixtureTransport()
        let org = try await fixture.identity(for: FixtureTransport.account).organizations[0]
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: org.id)
        let gate = Gate()
        let transport = ListTransport { owner, query in
            if query.cursor != nil, await gate.hasStarted { _ = await gate.value() }
            return try await fixture.workspaces(owner, query: query)
        }
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init)
        await store.load()
        #expect(await transport.queries.map { $0.cursor == nil } == [true, false])
        #expect(await transport.queries.allSatisfy { $0.limit == 200 })
        let full = store.documents.map(\.id)
        #expect(store.documents.first?.name == "Recently revisited")
        #expect(store.page?.value?.ids.last == full.first && full.count == 3)
        gate.hasStarted = true
        let refresh = Task { await store.load() }
        await gate.started()
        #expect(store.documents.map(\.id) == full)
        gate.finish(0)
        await refresh.value
        #expect(store.documents.map(\.id) == full && store.page?.failed == false)
    }

    @Test func aPageThatFailsKeepsTheListAsLastRead() async throws {
        let fixture = FixtureTransport()
        let org = try await fixture.identity(for: FixtureTransport.account).organizations[0]
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: org.id)
        let failing = ReadSwitch()
        let transport = ListTransport { owner, query in
            if query.cursor != nil, await failing.on { throw URLError(.timedOut) }
            return try await fixture.workspaces(owner, query: query)
        }
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init)
        await store.load()
        #expect(store.documents.isEmpty && store.page?.failed == true)
        failing.on = false
        await store.load()
        let full = store.documents.map(\.id)
        #expect(full.count == 3 && store.page?.failed == false)
        failing.on = true
        await store.load()
        #expect(store.documents.map(\.id) == full && store.page?.failed == true)
    }

    @Test func aPageThatNamesItsOwnCursorAgainEndsTheList() async throws {
        let fixture = FixtureTransport()
        let org = try await fixture.identity(for: FixtureTransport.account).organizations[0]
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: org.id)
        let transport = ListTransport { owner, query in
            let reply = try await fixture.workspaces(owner, query: query)
            guard let cursor = query.cursor else { return reply }
            guard var object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(reply)) as? [String: Any] else {
                throw ShellError.missingFixture
            }
            object["nextCursor"] = cursor
            return try JSONDecoder().decode(CloudWorkspaceListResponse.self,
                                            from: JSONSerialization.data(withJSONObject: object))
        }
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init)
        await store.load()
        #expect(store.documents.count == 3)
        #expect(await transport.queries.count == 2)
    }

    @Test func archiveAndMineEachReadTheirOwnPages() async throws {
        let fixture = FixtureTransport()
        let org = try await fixture.identity(for: FixtureTransport.account).organizations[0]
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: org.id)
        let transport = ListTransport { try await fixture.workspaces($0, query: $1) }
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init)
        await store.load()
        #expect(store.documents.count == 3)
        store.filter.archived = .include
        await store.load()
        #expect(store.documents.count == 4)
        store.filter.mine = true
        await store.load()
        #expect(!store.documents.contains { $0.name == "Shared workspace" })
        #expect(await transport.queries.map(\.cursor)
                == [nil, "exclude:false+next", nil, "include:false+next", nil, "include:true+next"])
    }

    @Test func personalFiltersOneMixedPageWithoutFetchingReplacements() async throws {
        let fixture = FixtureTransport()
        let orgs = try await fixture.identity(for: FixtureTransport.account).organizations
        let org = try #require(orgs.first { $0.isPersonal })
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: org.id)
        let transport = ListTransport { try await fixture.workspaces($0, query: $1) }
        let store = WorkspaceStore(owner: owner, transport: transport, isPersonal: true, now: Date.init)
        await store.load()
        #expect(store.documents.count == 100)
        store.filter.archived = .only
        #expect(store.documents.count == 100 && store.documents.allSatisfy { $0.archivedAt != nil })
        store.filter.archived = .include
        #expect(store.documents.count == 200)
        #expect(await transport.queries.count == 1)
    }

    @Test(arguments: [FixtureTransport.teamLinkID, FixtureTransport.refusedLinkID])
    func teamOwnershipIsScopedAndNeverRetriesRefusedDetail(id: String) async throws {
        let fixture = FixtureTransport()
        let org = try await fixture.identity(for: FixtureTransport.account).organizations[0]
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: org.id)
        let key = owner.workspace(id)
        let transport = ListTransport { try await fixture.workspaces($0, query: $1) }
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init)
        await store.load()
        #expect(!store.documents.contains { $0.id == id })
        #expect(store.detail(key) == nil)
        await store.openWorkspace(key)
        await store.openWorkspace(key)
        guard case .unavailableInThisVersion = store.detail(key)?.value else {
            Issue.record("Expected a version-specific refusal")
            return
        }
        #expect(await transport.detailReads == [key])
        #expect(store.document(key) == nil)
        #expect(store.sessions(in: key)?.value?.chats.first?.id == "chat-1")
        let foreign = OrganizationKey(account: owner.account, organizationID: "other").workspace(id)
        await store.openWorkspace(foreign)
        #expect(store.detail(foreign) == nil && store.sessions(in: foreign) == nil)
    }

    @Test func repositorySelectionRetainsCreateIdentityAndMissingBranches() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let store = try #require(app.session.scope?.workspaces)
        await store.loadRepositories()
        guard case .listing(let reply) = store.repositories.value else {
            Issue.record("Expected repositories")
            return
        }
        let project = try #require(reply.repositories?.last)
        #expect(project.defaultBranch == nil && project.level == "private" && project.readyCopy == "ready")
        #expect(project.projectId != nil && reply.repositories?.first?.projectId == nil)
        #expect(reply.repositories?.first?.defaultBranch == "trunk")
    }

    @Test func missingComputerAndEmptyRepositoryListRemainDistinct() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let personal = try #require(app.session.organizations.first { $0.isPersonal })
        let empty = try #require(app.session.organizations.first { $0.name == "Empty organization" })
        for org in [personal, empty] {
            app.session.select(org.id)
            let store = try #require(app.session.scope?.workspaces)
            await store.loadRepositories()
            guard case .listing(let reply) = store.repositories.value else {
                Issue.record("Expected a successful repository listing")
                return
            }
            #expect(org.isPersonal ? reply.repositories == nil : reply.repositories?.isEmpty == true)
        }
    }

    @Test func routesRoundTripWithFullOwnerAndChatIdentity() throws {
        let key = ChatCacheKey(environment: "fixture", accountID: "viewer", organizationID: "org",
                               workspaceID: "workspace", chatID: "session")
        let route = Route.chat(key)
        #expect(try JSONDecoder().decode(Route.self, from: JSONEncoder().encode(route)) == route)
    }

    @Test func checkAgainFindsAnOrganizationMadeElsewhere() async throws {
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in try await fixture.workspaces(owner, query: query) }
        await transport.hideOrganizations(true)
        let store = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: GRDBChatCache.inMemory(),
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        #expect(store.scope == nil && store.organizations.isEmpty && store.identity.value != nil)
        // Another open keeps the answer it has: only Check again reads it again.
        await transport.hideOrganizations(false)
        await store.open()
        #expect(store.scope == nil)
        await store.checkAgain()
        let scope = try #require(store.scope)
        #expect(scope.key.organizationID == store.organizations.first?.id)
    }

    /// Only a refusal that says the organization isn't there asks whether access ended; an outage doesn't.
    @Test func onlyANotFoundListAsksWhetherAccessEnded() async throws {
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in try await fixture.workspaces(owner, query: query) }
        let store = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: GRDBChatCache.inMemory(),
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        let workspaces = try #require(store.scope?.workspaces)
        let asked = Calls()
        workspaces.accessRefused = { asked.count += 1 }
        await workspaces.load()
        #expect(asked.count == 0 && workspaces.page?.value != nil)
        await transport.refuseList(of: store.scope?.key.organizationID)
        await workspaces.load(filter: workspaces.archivedFilter)
        #expect(asked.count == 1)
        #expect(WorkspaceStore.refusesOrganization(CloudRefusal(status: 404, code: "not_found")))
        #expect(!WorkspaceStore.refusesOrganization(CloudRefusal(status: 403, code: "workspace_read_only")))
        #expect(!WorkspaceStore.refusesOrganization(CloudReadFailure.transient))
        #expect(!WorkspaceStore.refusesOrganization(CloudRefusal(status: 409, code: "team_ownership_required")))
    }

    /// Losing the organization on screen doesn't sign you out: once the account no longer names it, its stores end,
    /// its saved chats and queues go, and the next organization waits to be picked. One it still names stays.
    @Test func endedAccessClearsTheOrganizationAndWaitsForAnotherPick() async throws {
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in try await fixture.workspaces(owner, query: query) }
        let cache = GRDBChatCache.inMemory()
        let store = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        let scope = try #require(store.scope)
        let lost = scope.key
        #expect(store.organizations.first?.name == "Example organization" && lost.organizationID == store.organizations.first?.id)
        let other = try #require(store.organizations.first { $0.name == "Empty organization" })
        let lostChat = ChatCacheKey(workspace: lost.workspace("44444444-4444-4444-8444-444444444444"), chatID: "chat-1")
        let keptChat = ChatCacheKey(workspace: OrganizationKey(account: lost.account, organizationID: other.id)
            .workspace("99999999-9999-4999-8999-999999999999"), chatID: "chat-1")
        try await cache.save(queued("00000000-0000-4000-8000-000000000001"), for: lostChat)
        try await cache.save(queued("00000000-0000-4000-8000-000000000002"), for: keptChat)

        // Still a member: a refused read alone changes nothing.
        await store.accessMayHaveEnded(lost)
        #expect(store.scope === scope && store.removed == nil)

        await transport.endAccess(to: lost.organizationID)
        let reads = await transport.identityReads
        await store.accessMayHaveEnded(lost)
        #expect(await transport.identityReads == reads + 1)
        #expect(store.scope == nil && store.removed == "Example organization")
        #expect(!store.organizations.contains { $0.id == lost.organizationID })
        #expect(try await cache.chatsWithSends(lost.account) == [keptChat])
        // A save still on its way when access ended can't bring the queue back.
        let late = try queued("00000000-0000-4000-8000-000000000003")
        await #expect(throws: ChatCacheError.workspacePurged) { try await cache.save(late, for: lostChat) }
        // Opening again doesn't pick the next organization for you.
        await store.open()
        #expect(store.scope == nil && store.removed != nil)

        store.select(other.id)
        #expect(store.scope?.key.organizationID == other.id && store.removed == nil)
    }

    /// The server says that what the account may do changed: the organization on screen goes with its open chat.
    @Test func readingAgainTakesTheOrganizationOnScreenWithItsOpenChat() async throws {
        let (store, transport, cache) = await opened()
        let scope = try #require(store.scope), lost = scope.key
        let chat = ChatCacheKey(workspace: lost.workspace("44444444-4444-4444-8444-444444444444"), chatID: "chat-1")
        await scope.workspaces.openWorkspace(chat.workspace)
        let open = try #require(scope.chats.store(for: chat))
        await open.open()
        #expect(open.transcript.value?.read.snapshot != nil)

        await transport.endAccess(to: lost.organizationID)
        await store.readAgain()
        #expect(store.place == .removed("Example organization") && store.scope == nil)
        #expect(!scope.authorizes(.chat(chat)) && open.transcript.value == nil)
        await #expect(throws: ChatCacheError.workspacePurged) { _ = try await cache.read(chat) }
    }

    /// The same for an organization that isn't on screen. The one that is stays, and its list is read again.
    @Test func readingAgainTakesAnOrganizationThatIsNotOnScreen() async throws {
        let (store, transport, cache) = await opened()
        let scope = try #require(store.scope)
        let lost = try #require(store.organizations.first { $0.name == "Empty organization" })
        let chat = ChatCacheKey(workspace: OrganizationKey(account: scope.key.account, organizationID: lost.id)
            .workspace("99999999-9999-4999-8999-999999999999"), chatID: "chat-1")
        try await cache.save(queued("00000000-0000-4000-8000-000000000001"), for: chat)
        let lists = await transport.lists

        await transport.endAccess(to: lost.id)
        await store.readAgain()
        #expect(store.scope === scope && store.place == .home)
        #expect(!store.organizations.contains { $0.id == lost.id })
        #expect(try await cache.chatsWithSends(scope.key.account).isEmpty)
        #expect(await transport.lists == lists + 1)
    }

    /// Without an answer nothing is proven, and everything stays.
    @Test func readingAgainWithoutAnAnswerKeepsEverything() async throws {
        let (store, transport, _) = await opened()
        let scope = try #require(store.scope), names = store.organizations.map(\.id)
        await transport.failIdentity(true)
        await store.readAgain()
        #expect(store.scope === scope && store.organizations.map(\.id) == names)
    }

    private func opened() async -> (SessionStore, ListTransport, GRDBChatCache) {
        let fixture = FixtureTransport(), cache = GRDBChatCache.inMemory()
        let transport = ListTransport { owner, query in try await fixture.workspaces(owner, query: query) }
        let store = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        return (store, transport, cache)
    }

    /// A refusal for the organization you switched to while another one's check reads the account waits for that
    /// read, then gets a read of its own: a confirmed loss still ends it.
    @Test func aRefusalDuringAnotherOrganizationsCheckIsCheckedAfterIt() async throws {
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in try await fixture.workspaces(owner, query: query) }
        let store = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: GRDBChatCache.inMemory(),
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        let first = try #require(store.scope).key
        let other = try #require(store.organizations.first { $0.name == "Empty organization" })
        await transport.holdNextIdentity()
        let checking = Task { await store.accessMayHaveEnded(first) }
        await transport.waitForHeldIdentity()
        store.select(other.id)
        let second = try #require(store.scope)
        await transport.endAccess(to: other.id)
        let reads = await transport.identityReads
        await store.accessMayHaveEnded(second.key)
        #expect(store.scope === second)
        await transport.releaseIdentity()
        await checking.value
        #expect(await transport.identityReads == reads + 1)
        #expect(store.scope == nil && store.removed == "Empty organization")
    }

    /// What the check of the saved sign-in found gives way to an account read sent after it, whether that read is still
    /// on its way or already answered when the check's answer lands: Home goes by the newer answer.
    @Test(arguments: [true, false]) func anAccountReadAfterTheCheckOutlastsWhatItFound(onItsWay: Bool) async throws {
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in try await fixture.workspaces(owner, query: query) }
        let cache = GRDBChatCache.inMemory()
        let first = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: Date.init, uuid: UUID.init)
        await first.open()
        await first.identitySaved()
        // The next launch can't reach the server and opens on the saved copy.
        await transport.failIdentity(true)
        let store = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        let shown = try #require(store.scope)
        let key = shown.key
        await transport.failIdentity(false)
        // The check found the account outside the organization on show; a read sent after it finds it back in.
        await transport.endAccess(to: key.organizationID)
        let checked = try await transport.identity(for: FixtureTransport.account)
        await transport.endAccess(to: nil)
        if onItsWay {
            await transport.holdNextIdentity()
            let reading = Task { await store.accessMayHaveEnded(key) }
            await transport.waitForHeldIdentity()
            // This runs only once the check's answer waits for the read on its way.
            let release = Task { await transport.releaseIdentity() }
            await store.verified(checked)
            await release.value
            await reading.value
        } else {
            await store.accessMayHaveEnded(key)
            await store.verified(checked)
        }
        #expect(store.scope === shown)
        #expect(store.organizations.contains { $0.id == key.organizationID })
    }

    /// Check again keeps the Access removed screen while the account is read, and when the read fails or still names
    /// no organization: only one to open replaces it.
    @Test func checkAgainKeepsTheRemovedScreenUntilThereIsAnOrganizationToOpen() async throws {
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in try await fixture.workspaces(owner, query: query) }
        let store = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: GRDBChatCache.inMemory(),
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        let lost = try #require(store.scope).key
        await transport.endAccess(to: lost.organizationID)
        await store.accessMayHaveEnded(lost)
        #expect(store.scope == nil && store.removed == "Example organization")
        await transport.failIdentity(true)
        await store.checkAgain()
        #expect(store.identity.failed && store.scope == nil && store.removed == "Example organization")
        await transport.failIdentity(false)
        await transport.hideOrganizations(true)
        await store.checkAgain()
        #expect(store.organizations.isEmpty && store.scope == nil && store.removed == "Example organization")
        await transport.hideOrganizations(false)
        await store.checkAgain()
        #expect(store.removed == nil && store.scope?.key.organizationID == store.organizations.first?.id)
    }

    private func queued(_ id: String) throws -> ChatSendQueue {
        let request = CloudPromptRequest(chatId: "chat-1", userMessageId: id, agentId: .claude,
                                         prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
        var queue = ChatSendQueue()
        queue.enqueue(QueuedSend(try CloudPendingSend(request), id: id, text: "hello", createdAt: Date(timeIntervalSince1970: 1)))
        return queue
    }

    @Test func latePageCannotRestoreWorkspaceAfterAccountRoundTrip() async throws {
        let gate = Gate()
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in
            _ = await gate.value()
            return try await fixture.workspaces(owner, query: query)
        }
        var account = FixtureTransport.account
        let store = SessionStore(transport: transport, credentials: { account }, cache: GRDBChatCache.inMemory(),
                                 now: Date.init, uuid: UUID.init)
        await store.open()
        let original = try #require(store.scope)
        let pending = Task { await original.workspaces.load() }
        await gate.started()
        account = .init(environment: "other", accountID: account.accountID)
        await store.open()
        #expect(store.scope == nil && store.identity.failed)
        account = FixtureTransport.account
        await store.open()
        let replacement = try #require(store.scope)
        gate.finish(1)
        await pending.value
        #expect(original !== replacement)
        #expect(original.workspaces.documents.isEmpty && replacement.workspaces.documents.isEmpty)
    }

    /// The View menu is the account's (Home board, Decision 3): saved in its store, it comes back after a relaunch before
    /// Home's first read, so that read asks for what Home shows; a saved copy read late never undoes a change made here.
    @Test func theViewMenuIsKeptForTheAccountAndShapesHomesFirstRead() async throws {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let transport = ListTransport { try await fixture.workspaces($0, query: $1) }
        let cache = GRDBChatCache.inMemory()
        let views = ViewPreferences(journal: cache, account: owner.account)
        let store = WorkspaceStore(owner: owner, transport: transport, now: { .now }, views: views)
        await store.viewRestored()
        #expect(store.view == WorkspaceView())
        store.change {
            $0.showArchived = true
            $0.showProjectName = true
            $0.grouping = .status
            $0.fold(.archived, true)
        }
        #expect(store.activeFilter.archived == .include && store.readFilter.archived == .include)
        await views.settled()

        let relaunched = WorkspaceStore(owner: owner, transport: transport, now: { .now },
                                        views: ViewPreferences(journal: cache, account: owner.account))
        await relaunched.openHome()
        #expect(relaunched.view.showProjectName)
        #expect(relaunched.view.showArchived && relaunched.view.grouping == .status)
        #expect(await transport.queries.map(\.archived) == [.include, .include])
        // Archived workspaces have a group of their own, the last, never a status.
        let groups = relaunched.groups(now: .now)
        #expect(groups.last?.key == .archived && groups.last?.rows.count == 1)
        #expect(groups.dropLast().allSatisfy { $0.rows.allSatisfy { $0.archivedAt == nil } })

        // Another organization of the account shares the copy at once. A change made before a slow read lands on
        // the saved copy, so the choices saved earlier stay, and the result is saved.
        let shared = WorkspaceStore(owner: owner, transport: transport, now: { .now }, views: views)
        #expect(shared.view.grouping == .status)
        let other = ViewPreferences(journal: cache, account: owner.account)
        let early = WorkspaceStore(owner: owner, transport: transport, now: { .now }, views: other)
        early.change {
            $0.compact = true
            $0.fold(.archived, true)
        }
        #expect(early.view.compact)
        await early.viewRestored()
        var expected = WorkspaceView()
        expected.grouping = .status
        expected.showArchived = true
        expected.compact = true
        expected.showProjectName = true
        // Folded here and in the saved copy too: made again on that copy, the change doesn't unfold it.
        expected.fold(.archived, true)
        #expect(early.view == expected)
        #expect(early.activeFilter.archived == .include)
        await other.settled()
        let saved = try await cache.preference(WorkspaceView.preferenceName, account: owner.account)
        #expect(WorkspaceView.decoded(saved) == early.view)

        // Switching organizations before the saved copy is read keeps the change for the account.
        let third = ViewPreferences(journal: cache, account: owner.account)
        var leaving: WorkspaceStore? = WorkspaceStore(owner: owner, transport: transport, now: { .now }, views: third)
        leaving?.change { $0.compact = false }
        leaving?.invalidate()
        leaving = nil
        let next = WorkspaceStore(owner: owner, transport: transport, now: { .now }, views: third)
        await next.viewRestored()
        #expect(!next.view.compact && next.view.grouping == .status && next.view.showArchived)
        await third.settled()
        let kept = try await cache.preference(WorkspaceView.preferenceName, account: owner.account)
        #expect(WorkspaceView.decoded(kept) == next.view)
    }

    /// A saved View menu that couldn't be read is read again as soon as the menu changes, so the change lands on the
    /// choices saved earlier and Home shows them, instead of waiting for another list to read the copy.
    @Test func aChangeAfterAnUnreadableViewMenuReadsTheSavedCopyAgain() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "organization")
        var earlier = WorkspaceView()
        earlier.grouping = .status
        let journal = UnreadableOnce(WorkspaceView.preferenceName, try JSONEncoder().encode(earlier))
        let views = ViewPreferences(journal: journal, account: owner.account)
        let store = WorkspaceStore(owner: owner, transport: FixtureTransport(), now: { .now }, views: views)
        await store.viewRestored()
        // Unreadable for now: the defaults stand in.
        #expect(store.view == WorkspaceView())
        store.change { $0.compact = true }
        #expect(store.view.compact)
        await store.viewRestored()
        await views.settled()
        var expected = earlier
        expected.compact = true
        #expect(store.view == expected)
        #expect(views.current == expected)
        #expect(WorkspaceView.decoded(await journal.saved) == expected)
        #expect(await journal.reads == 2)
    }

    /// A change made while the saved View menu is read never puts the defaults over the saved copy when that read
    /// fails: the change shows on the defaults and waits for a read that works.
    @Test func aFailedViewMenuReadNeverSavesTheDefaultsOverTheCopy() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "organization")
        var earlier = WorkspaceView()
        earlier.grouping = .status
        let journal = UnreadableOnce(WorkspaceView.preferenceName, try JSONEncoder().encode(earlier))
        let views = ViewPreferences(journal: journal, account: owner.account)
        let store = WorkspaceStore(owner: owner, transport: FixtureTransport(), now: { .now }, views: views)
        store.change { $0.compact = true }
        await store.viewRestored()
        await views.settled()
        var shown = WorkspaceView()
        shown.compact = true
        #expect(store.view == shown)
        #expect(await journal.saved == nil)
        // The next change reads the copy again, and both changes land on it.
        store.change { $0.showArchived = true }
        await store.viewRestored()
        await views.settled()
        var expected = earlier
        expected.compact = true
        expected.showArchived = true
        #expect(store.view == expected)
        #expect(WorkspaceView.decoded(await journal.saved) == expected)
        #expect(await journal.reads == 2)
    }

    /// Every list shares one copy of each row: a row the archived list reads as archived leaves the active list at
    /// once, though the active list's page still names it until it is read again.
    @Test func aRowArchivedElsewhereLeavesTheActiveListAtOnce() async throws {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let transport = ListTransport { owner, query in
            guard query.archived == .only else { return try await fixture.workspaces(owner, query: query) }
            // Another device archived the first active workspace since Home read it.
            let active = try await fixture.workspaces(owner, query: CloudWorkspaceListQuery(
                organizationId: owner.organizationID, archived: .exclude, cursor: nil, mine: query.mine))
            guard var body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(active)) as? [String: Any],
                  var rows = body["workspaces"] as? [[String: Any]], !rows.isEmpty else { throw ShellError.missingFixture }
            rows[0]["archivedAt"] = "2026-03-02T00:00:00.000Z"
            body["workspaces"] = [rows[0]]
            body["nextCursor"] = NSNull()
            return try JSONDecoder().decode(CloudWorkspaceListResponse.self, from: JSONSerialization.data(withJSONObject: body))
        }
        let store = WorkspaceStore(owner: owner, transport: transport, now: { .now })
        await store.load()
        let active = Set(store.documents(store.activeFilter).map(\.id))
        await store.load(filter: store.archivedFilter)
        let archived = try #require(store.documents(store.archivedFilter).first)
        #expect(active.contains(archived.id))
        #expect(!store.documents(store.activeFilter).contains { $0.id == archived.id })
        #expect(!store.groups(now: .now).contains { group in group.rows.contains { $0.id == archived.id } })
    }

    @Test func emptyPageAdvancesOpaqueCursorWithoutLosingDocumentsOrMixingFilters() async throws {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let transport = ListTransport { owner, query in
            if query.archived == .exclude && query.cursor == nil {
                return try JSONDecoder().decode(CloudWorkspaceListResponse.self, from:
                    Data(#"{"teamSharing":1,"workspaces":[],"nextCursor":"next+1"}"#.utf8))
            }
            let first = CloudWorkspaceListQuery(organizationId: owner.organizationID, archived: query.archived, mine: true)
            return try await fixture.workspaces(owner, query: first)
        }
        let now = Date(timeIntervalSince1970: 45)
        let store = WorkspaceStore(owner: owner, transport: transport, now: { now })
        await store.load()
        let document = try #require(store.documents.first { $0.id != FixtureTransport.writableID })
        #expect(store.page?.value?.confirmedAt == now)
        #expect(document.access(for: owner.account.accountID).allowsExecution == false)
        store.filter.archived = .only
        #expect(store.page == nil)
        await store.load()
        #expect(store.documents.map(\.name) == ["Archived workspace"])
        #expect(store.document(owner.workspace(document.id))?.name == document.name)
        store.filter.archived = .exclude
        #expect(store.documents.count == 2 && store.documents.contains { $0.id == document.id })
        #expect(await transport.queries.map(\.cursor) == [nil, "next+1", nil])
        #expect(await transport.queries.map(\.archived) == [.exclude, .exclude, .only])
    }

    /// "New session" goes back to one started here whose words were never sent, but not from itself, and carries the
    /// words of a deleted one into a new one.
    @Test func aNewSessionTakesUpWordsNeverSent() async throws {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        let transport = ListTransport { try await fixture.workspaces($0, query: $1) }, drafts = UnsentDrafts()
        let store = WorkspaceStore(owner: owner, transport: transport, now: { .now }, drafts: drafts)
        await store.load()
        let workspace = owner.workspace(FixtureTransport.writableID)
        await store.loadSessions(in: workspace)
        let listed = try #require(store.sessions(in: workspace)?.value?.chats.first)
        drafts.keep("In a listed session", files: false, for: ChatCacheKey(workspace: workspace, chatID: listed.id))

        let first = try #require(store.startSession(in: workspace))
        #expect(first.chatID != listed.id)
        drafts.keep("Fix the menu", files: false, for: first)
        #expect(store.startSession(in: workspace) == first)
        let second = try #require(store.startSession(in: workspace, from: first.chatID))
        #expect(second != first && drafts.text(second).isEmpty)

        await transport.delete(first.chatID)
        await store.loadSessions(in: workspace, fresh: true)
        let third = try #require(store.startSession(in: workspace))
        #expect(third != first && drafts.text(third) == "Fix the menu" && drafts.text(first).isEmpty)
    }

    @Test func aSessionStartedHereOpensBeforeTheServerListsItAndFindsItsSummaryOnceAccepted() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.load()
        let writable = scope.key.workspace(FixtureTransport.writableID)
        await scope.workspaces.openWorkspace(writable)
        let listed = try #require(scope.workspaces.sessions(in: writable)?.value?.chats.count)
        let chat = try #require(scope.workspaces.startSession(in: writable))
        #expect(chat.workspace == writable && UUID(uuidString: chat.chatID) != nil && chat.chatID == chat.chatID.lowercased())
        #expect(scope.authorizes(.chat(chat)) && scope.workspaces.session(chat) == nil)
        let store = try #require(scope.chats.store(for: chat))
        store.isVisible = true
        try await store.sender.send("Start the parity run", options: SendOptions())
        await store.sender.posting?.value
        #expect(store.created)
        await store.summaryLookup?.value
        #expect(store.metadata?.id == chat.chatID)
        #expect(scope.workspaces.sessions(in: writable)?.value?.chats.count == listed + 1)
        #expect(store.transcript.value?.groups.count == 1, "What you sent")

        // Only where you can send: never in a read-only or archived workspace, nor one whose access ended.
        for id in ["44444444-4444-4444-8444-444444444444", FixtureTransport.archivedID] {
            let other = scope.key.workspace(id)
            await scope.workspaces.openWorkspace(other)
            #expect(scope.workspaces.startSession(in: other) == nil)
        }
        let unsent = try #require(scope.workspaces.startSession(in: writable))
        scope.workspaces.revoke(writable.workspaceID)
        #expect(!scope.authorizes(.chat(unsent)) && scope.workspaces.startSession(in: writable) == nil)
    }

    @Test func theUsualWorkspaceChoiceKeepsTwoMessagesSeparate() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.load()
        let source = try #require(scope.workspaces.agentSource)
        await scope.workspaces.loadAgentOptions(source)
        await scope.workspaces.loadRepositories()
        guard case .listing(let list) = scope.workspaces.repositories.value,
              let project = list.repositories?.first(where: { $0.repository == "example/project" }) else {
            Issue.record("No fixture repository")
            return
        }
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.text = "One"
        #expect(draft.send(in: scope))
        #expect(draft.pending?.agent?.model == "claude-opus-5-5")
        draft.text = "Two"
        draft.queue(in: scope)
        let key = try #require(await draft.attempt?.value)
        let store = try #require(scope.chats.store(for: key))
        await store.sender.posting?.value
        let messages = (store.sender.queue.delivered.map { [$0.text] } ?? []) + store.sender.queue.entries.map(\.text)
        #expect(messages == ["One", "Two"])
        #expect(store.draft.isEmpty && store.picked?.model == "claude-opus-5-5")
    }

    @Test func aNewWorkspaceIsCreatedOnceAndItsFirstMessageStartsItsFirstSession() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        #expect(scope.workspaces.agentSource == nil)
        await scope.workspaces.load()
        #expect(scope.workspaces.agentSource == scope.key.workspace(FixtureTransport.writableID))
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let project = listing.repositories?.first(where: { $0.repository == "example/project" }) else {
            Issue.record("No fixture repository")
            return
        }
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.branch = "release/2.0"
        draft.text = "  "
        #expect(!draft.canCreate)
        draft.text = "Plan the next change"
        let chat = try #require(await draft.create(in: scope))
        #expect(draft.text.isEmpty && draft.failure == nil && !draft.creating)
        #expect(scope.workspaces.document(chat.workspace)?.repository == "example/project")
        #expect(scope.authorizes(.chat(chat)))
        let store = try #require(scope.chats.store(for: chat))
        await store.sender.posting?.value
        await store.summaryLookup?.value
        #expect(store.metadata?.id == chat.chatID)
        #expect(store.draft.isEmpty)
        // Choosing another repository forgets the branch picked for the last one.
        let notes = try #require(listing.repositories?.first { $0.repository == "example/notes" })
        draft.choose(notes)
        #expect(draft.branch == nil)

        // A refusal keeps the create's key: trying again finds the workspace the refused answer made, not a second.
        draft.text = "Tidy the notes"
        #expect(await draft.create(in: scope) == nil)
        #expect(draft.failure == .refused("github_authorization_changed") && draft.text == "Tidy the notes")
        let again = try #require(await draft.create(in: scope))
        #expect(again.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000002")
        #expect(scope.workspaces.document(again.workspace)?.repository == "example/notes")
    }

    @Test func aNewWorkspacesFirstMessageCarriesItsFilesAndKeepsOnesThatDidNotFit() async throws {
        let fixture = FixtureTransport()
        let app = AppDependencies(transport: fixture, credentials: { FixtureTransport.account }, cache: GRDBChatCache.inMemory(),
                                  now: { Date(timeIntervalSince1970: 0) }, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let project = listing.repositories?.first(where: { $0.repository == "example/project" }) else {
            Issue.record("No fixture repository")
            return
        }
        let draft = scope.newWorkspace
        draft.choose(project)
        let notes = try #require(AttachmentImport.text(Data("# Plan\n".utf8), name: "notes.md", id: "notes"))
        draft.attachments = [DraftAttachment(id: "reading", name: "Photo", state: .preparing)]
        #expect(!draft.canCreate)
        // A file alone is a message; one still preparing holds it back.
        draft.attachments.append(DraftAttachment(id: notes.id, name: notes.name, state: .ready(notes)))
        #expect(!draft.canCreate)
        draft.removeAttachment("reading")
        let big = PromptAttachment(id: "big", name: "big.md", content: .text(String(repeating: "x", count: 9 * 1024 * 1024)))
        draft.attachments.append(DraftAttachment(id: big.id, name: big.name, state: .ready(big)))
        draft.refit()
        #expect(draft.attachments.last?.ready == nil && draft.canCreate)
        let chat = try #require(await draft.create(in: scope))
        let store = try #require(scope.chats.store(for: chat))
        await store.sender.posting?.value
        #expect(await fixture.sentAttachments == [["notes.md"]])
        #expect(draft.failure == nil && draft.attachments.map(\.id) == ["big"])
    }

    @Test func aCreateCutShortByARelaunchReusesItsKeyAndMakesNoSecondWorkspace() async throws {
        let fixture = FixtureTransport()
        let cache = GRDBChatCache.inMemory()
        func launch() async throws -> (OrganizationStores, RepositoryChoice) {
            let app = AppDependencies(transport: fixture, credentials: { FixtureTransport.account }, cache: cache,
                                      now: { Date(timeIntervalSince1970: 0) }, uuid: UUID.init)
            await app.session.open()
            let scope = try #require(app.session.scope)
            await scope.workspaces.loadRepositories()
            guard case .listing(let listing) = scope.workspaces.repositories.value,
                  let notes = listing.repositories?.first(where: { $0.repository == "example/notes" }) else {
                throw ShellError.missingFixture
            }
            return (scope, notes)
        }
        // The fixture makes the notes workspace, then refuses the answer, as when the reply never reaches the phone.
        let (first, notes) = try await launch()
        first.newWorkspace.choose(notes)
        first.newWorkspace.text = "Tidy the notes"
        #expect(await first.newWorkspace.create(in: first) == nil)
        let saved = try await cache.createIntent(first.key.account, organizationID: first.key.organizationID)
        #expect(saved.key != nil && saved.request?.repository == "example/notes")

        let (second, again) = try await launch()
        second.newWorkspace.choose(again)
        second.newWorkspace.text = "Tidy the notes"
        let chat = try #require(await second.newWorkspace.create(in: second))
        #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
        #expect(try await cache.createIntent(second.key.account, organizationID: second.key.organizationID).key == nil)
    }

    /// The New workspace board's Creating and Couldn't create frames (Decision 8): the session's screen shows at once,
    /// and its messages wait in the card until the workspace exists.
    @Test func aNewWorkspacesSessionShowsAtOnceAndKeepsItsMessagesUntilItIsMade() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let notes = listing.repositories?.first(where: { $0.repository == "example/notes" }) else {
            Issue.record("No fixture repository")
            return
        }
        let draft = scope.newWorkspace
        draft.pendingShown = true
        draft.choose(notes)
        draft.text = "Tidy the notes"
        #expect(draft.send(in: scope, agentName: "Claude Code"))
        #expect(draft.creating && !draft.canCreate && draft.text.isEmpty)
        #expect(draft.pending?.agentName == "Claude Code" && draft.pending?.messages.map(\.text) == ["Tidy the notes"])
        let one = try #require(draft.pending)
        let since = try #require(one.since)
        #expect(SessionWaitingPreview(one.waitingWords).lines == ["Tidy the notes"])
        #expect(one.waitingReason(at: since.addingTimeInterval(89)) == "Creating the workspace…")
        #expect(one.waitingReason(at: since.addingTimeInterval(90)) == "It takes longer than usual…")
        // What you write meanwhile joins the card, after it.
        draft.text = "Then the README"
        draft.queue(in: scope)
        #expect(draft.pending?.messages.map(\.text) == ["Tidy the notes", "Then the README"] && draft.text.isEmpty)

        let two = try #require(draft.pending)
        #expect(SessionWaitingPreview(two.waitingWords).lines == ["Tidy the notes", "Then the README"])
        #expect(two.waitingReason(at: since) == "Creating the workspace…")

        // The fixture refuses the notes workspace's first answer: the screen keeps both messages, with Retry.
        #expect(await draft.attempt?.value == nil)
        #expect(draft.pending?.failure == .refused("github_authorization_changed") && !draft.creating)
        #expect(draft.pending?.messages.count == 2 && draft.failure == nil && draft.text.isEmpty)
        #expect(draft.pending?.waitingReason(at: since) == "Not sent")
        // Edit puts a message back in the composer; once the card holds none, its failure goes with it.
        let waiting = try #require(draft.pending?.messages)
        draft.edit(waiting[0].id)
        #expect(draft.text == "Tidy the notes" && draft.pending?.messages.map(\.id) == [waiting[1].id])
        draft.remove(waiting[1].id)
        #expect(draft.pending?.messages.isEmpty == true && draft.pending?.failure == nil)

        // Sending again tries the same create: it finds the workspace the refused answer made, not a second.
        draft.queue(in: scope)
        #expect(draft.creating && draft.text.isEmpty)
        let retried = try #require(draft.pending?.messages.first?.id)
        let chat = try #require(await draft.attempt?.value)
        #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
        #expect(draft.opened == chat && draft.pending?.made == true && !draft.creating)
        let store = try #require(scope.chats.store(for: chat))
        let queued = (store.sender.queue.delivered.map { [$0.text] } ?? []) + store.sender.queue.entries.map(\.text)
        #expect(queued == ["Tidy the notes"])
        #expect(store.startNotice?.firstID == retried)
        // Its screen turns into the session, then lets it go: nothing comes back to the New workspace composer.
        draft.leftPending()
        #expect(draft.pending == nil && draft.failure == nil && draft.text.isEmpty && draft.canQueue == false)
    }

    @Test func leavingTheWaitingSessionHandsItsMessagesBackToTheComposer() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let notes = listing.repositories?.first(where: { $0.repository == "example/notes" }) else {
            Issue.record("No fixture repository")
            return
        }
        let draft = scope.newWorkspace
        draft.choose(notes)
        draft.pendingShown = true
        draft.text = "Tidy the notes"
        #expect(draft.send(in: scope))
        // Leaving while the workspace is made lets the try carry on…
        draft.pendingShown = false
        draft.leftPending()
        #expect(draft.creating && draft.pending != nil && draft.text.isEmpty)
        // …and when it isn't made, with nobody looking, the message and why come back to the composer.
        #expect(await draft.attempt?.value == nil)
        #expect(draft.pending == nil && draft.text == "Tidy the notes")
        #expect(draft.failure == .refused("github_authorization_changed") && draft.canCreate)

        // A different base and new words cannot replace the saved attempt or be sent with its key.
        draft.branch = "drafts"
        draft.text = "Also the README"
        #expect(!draft.send(in: scope))
        #expect(draft.interrupted?.repository == notes.repository && draft.interrupted?.baseBranch == nil)
        #expect(draft.pending == nil && draft.text == "Also the README")
        #expect(draft.send(in: scope, checking: true))
        #expect(draft.pending?.messages.map(\.text) == ["Tidy the notes"])
        let chat = try #require(await draft.attempt?.value)
        #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
        #expect(draft.branch == "drafts" && draft.text == "Also the README")
    }

    /// What the composer under the waiting session holds goes where that composer goes: into the session that takes
    /// its screen's place, a photo still being read included, or, once you went back, it stays in the New workspace
    /// composer, words and files together. Words spoken there that land late follow it, unsent.
    @Test func theWaitingComposerGoesWhereItsScreenGoes() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let project = listing.repositories?.first(where: { $0.repository == "example/project" }) else {
            Issue.record("No fixture repository")
            return
        }
        let notes = DraftAttachment(id: "notes", name: "notes.txt",
                                    state: .ready(PromptAttachment(id: "notes", name: "notes.txt", content: .text("notes"))))
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.pendingShown = true
        draft.text = "Run the tests"
        #expect(draft.send(in: scope))
        // Under the waiting card, not added to its queue: a caption, a file and a photo still being read.
        draft.text = "And the README"
        draft.attachments = [notes, DraftAttachment(id: "photo", name: "Photo", state: .preparing)]
        let chat = try #require(await draft.attempt?.value)
        let store = try #require(scope.chats.store(for: chat))
        #expect(draft.opened == chat && store.draft == "And the README" && store.composer.items.map(\.id) == ["notes", "photo"])
        #expect(draft.text.isEmpty && draft.attachments.isEmpty)
        let photo = PromptAttachment(id: "photo", name: "Photo.jpg", content: .text("photo"))
        draft.imported(DraftAttachment(id: "photo", name: "Photo.jpg", state: .ready(photo)))
        #expect(draft.attachments.isEmpty)
        // Both lie on this iPhone for the session's composer to bring up, and nothing went by itself.
        try await waitUntil { store.composer.items.allSatisfy { $0.file != nil } }
        #expect(store.composer.items.map(\.name) == ["notes.txt", "Photo.jpg"] && !store.composer.isLeaving)
        let first = try #require(draft.pending?.round)
        draft.keep(spoken: "with the logs", in: scope, from: first)
        #expect(store.draft == "And the README with the logs" && draft.text.isEmpty)
        draft.leftPending()

        // Gone back while the next one was made: its composer's words and file stay together, here.
        draft.pendingShown = true
        draft.text = "Tidy the docs"
        #expect(draft.send(in: scope))
        let second = try #require(draft.pending?.round)
        draft.text = "Caption"
        draft.attachments = [notes]
        draft.pendingShown = false
        draft.leftPending()
        let next = try #require(await draft.attempt?.value)
        let nextStore = try #require(scope.chats.store(for: next))
        #expect(draft.text == "Caption" && draft.attachments.map(\.id) == ["notes"])
        #expect(nextStore.composer.isEmpty)
        draft.keep(spoken: "later", in: scope, from: second)
        #expect(draft.text == "Caption later" && nextStore.draft.isEmpty)
    }

    @Test func dictationDuringThePhotoSaveKeepsItOnlyInChat() async throws {
        try await replayPhotoArrival(.dictation)
    }

    @Test func aFailedChatDraftSaveKeepsThePhotoOnlyInChat() async throws {
        try await replayPhotoArrival(.draftFailure)
    }

    @Test func aFailedPhotoWriteRetriesTheOriginalBytesInChat() async throws {
        try await replayPhotoArrival(.fileFailure)
    }

    @Test func losingWriteAccessEndsTheHandedOverPhotoAndItsPendingSend() async throws {
        try await replayPhotoArrival(.accessDenied)
    }

    private enum PhotoArrival { case dictation, draftFailure, fileFailure, accessDenied }

    private func replayPhotoArrival(_ arrival: PhotoArrival) async throws {
        let (app, scope, project) = try await creator(sending: FixtureTransport())
        defer { withExtendedLifetime(app) {} }
        let draft = scope.newWorkspace
        await draft.settled()
        draft.choose(project)
        draft.pendingShown = true
        draft.text = "Run the tests"
        try #require(draft.send(in: scope))
        let round = try #require(draft.pending?.round)
        draft.text = "And the README"
        draft.attachments = [DraftAttachment(id: "photo", name: "Photo", state: .preparing)]
        let chat = try #require(await draft.attempt?.value)
        let composer = try #require(scope.chats.store(for: chat)?.composer)
        try #require(composer.items.map(\.id) == ["photo"] && draft.attachments.isEmpty)
        await composer.settled()
        draft.leftPending()
        draft.text = "Next session"
        let disk = NewSessionStorage(cache: scope.cache, owner: scope.key)
        let url = try #require(composer.files.url("photo", in: chat))
        let record = url.deletingLastPathComponent().appending(path: "draft.json")
        let previous = record.appendingPathExtension("previous")
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFUlEQVR42mP4XxW5YfJTBiB26fwPADcvB+9mZ8Q6AAAAAElFTkSuQmCC"
        let image = try #require(Data(base64Encoded: png))
        let (photo, _) = try #require(AttachmentImport.image(image, name: "Photo", id: "photo"))
        guard case .image(let bytes, _) = photo.content else { throw ShellError.missingFixture }

        switch arrival {
        case .dictation:
            composer.didSaveDraft = { saved in
                guard saved.items.first?.file == "photo" else { return }
                composer.didSaveDraft = nil
                #expect(saved.text.string == "And the README")
                draft.keep(spoken: "with the logs", in: scope, from: round)
                await draft.settled()
                let duringSave = try? await disk.load()
                #expect(duringSave?.attachments.isEmpty == true)
            }
        case .draftFailure:
            try FileManager.default.moveItem(at: record, to: previous)
            try FileManager.default.createDirectory(at: record, withIntermediateDirectories: false)
        case .fileFailure:
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
        case .accessDenied:
            composer.send { _ in Issue.record("The message must not go without its photo") }
            try #require(composer.isLeaving)
            scope.organization = { nil }
        }

        draft.imported(DraftAttachment(id: photo.id, name: photo.name, state: .ready(photo)))
        await draft.importTask?.value
        await composer.settled()
        await draft.settled()
        #expect(draft.text == "Next session" && draft.attachments.isEmpty)
        let next = try #require(try await disk.load())
        #expect(next.text == "Next session" && next.attachments.isEmpty)
        #expect(composer.items.map(\.id) == ["photo"])
        if arrival == .accessDenied {
            let tile = try #require(composer.items.first)
            #expect(tile.state == .notFound && tile.file == nil)
            #expect(!composer.isLeaving && composer.waits.isEmpty)
            #expect(!FileManager.default.fileExists(atPath: url.path))
            #expect(!FileManager.default.fileExists(atPath: url.appendingPathExtension("source").path))
            composer.remove(tile.id)
            #expect(composer.items.isEmpty && composer.text.string == "And the README")
            return
        }
        if arrival == .draftFailure {
            #expect(composer.items.first?.file == "photo")
            try FileManager.default.removeItem(at: record)
            try FileManager.default.moveItem(at: previous, to: record)
            // Relaunch with the last successful draft, before a keystroke can repair it.
            try await composer.files.sweep(chat.workspace.account, before: .distantFuture)
            let restored = try #require(try await composer.files.draft(chat))
            #expect(restored.text.string == "And the README")
            let tile = try #require(restored.items.first)
            #expect(tile.state == .waiting && tile.file == photo.id && tile.kind == .photo)
            #expect(tile.name == photo.name && tile.mimeType == photo.mimeType && tile.size == bytes.count)
            #expect(try Data(contentsOf: url) == bytes)
        }
        if arrival != .dictation { composer.add(spoken: "with the logs") }
        if arrival == .fileFailure {
            try FileManager.default.removeItem(at: url)
            try #require(composer.items.first?.state == .preparing)
            composer.send { _ in Issue.record("Send was cancelled") }
            composer.stopWaiting()
            try await waitUntil { composer.items.first?.file == photo.id }
        }
        await composer.settled()
        #expect(composer.text.string == "And the README with the logs")
        #expect(composer.items.compactMap(\.file) == ["photo"])
        let saved = try #require(try await composer.files.draft(chat))
        #expect(saved.text == composer.text && saved.items.map(\.id) == ["photo"])
        #expect(saved.items.first?.file == "photo")
        #expect(try Data(contentsOf: url) == bytes)
    }

    /// The server takes no photo inside a message, only small ones fit. It goes up from the session's composer, and then
    /// the message goes by itself, once, with what was queued behind it.
    @Test func aNewWorkspacesPhotoGoesUpFirstAndItsMessageGoesOnce() async throws {
        let fixture = FixtureTransport()
        let (app, scope, project) = try await creator(sending: fixture)
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.pendingShown = true
        draft.text = "Make it look like this"
        draft.attachments = [Self.photo]
        #expect(draft.send(in: scope))
        draft.text = "Then run the tests"
        draft.queue(in: scope)
        let chat = try #require(await draft.attempt?.value)
        let store = try #require(scope.chats.store(for: chat)), composer = store.composer
        #expect(composer.isLeaving && composer.text == ComposerText("Make it look like this\n\nThen run the tests"))
        #expect(composer.items.map(\.id) == ["photo"] && store.sender.queue.isEmpty)
        // It is on its way: no way back says it wasn't sent, but one is kept in case it stays.
        draft.pendingShown = false
        draft.leftPending()
        #expect(!draft.unsentWaits && draft.shownFailure == nil && draft.unsent.map(\.chat) == [chat])
        await composer.load()
        composer.place(Self.uploaded)
        try await waitUntil { composer.isEmpty && !composer.isLeaving }
        await store.sender.posting?.value
        #expect(await fixture.sentAttachments == [["Photo.jpg"]])
        #expect(store.sender.queue.entries.isEmpty && store.sender.queue.delivered?.text == "Make it look like this\n\nThen run the tests")
        withExtendedLifetime(app) {}
    }

    /// Words written under a photo's message, or spoken there and read late, go only when you send them. So all of it
    /// waits in the session's composer, and nothing goes by itself.
    @Test func wordsUnderAPhotosMessageKeepItInTheComposer() async throws {
        let fixture = FixtureTransport()
        let (app, scope, project) = try await creator(sending: fixture)
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.pendingShown = true
        draft.text = "Make it look like this"
        draft.attachments = [Self.photo]
        #expect(draft.send(in: scope))
        draft.text = "Not sure about this one"
        let chat = try #require(await draft.attempt?.value)
        let first = try #require(scope.chats.store(for: chat))
        #expect(!first.composer.isLeaving && first.draft == "Make it look like this\n\nNot sure about this one")
        #expect(first.composer.items.map(\.id) == ["photo"] && draft.text.isEmpty)
        draft.leftPending()
        #expect(draft.unsentWaits && draft.shownFailure == .unsent)

        draft.text = "Make it look like this"
        draft.attachments = [Self.photo]
        #expect(draft.send(in: scope))
        let round = try #require(draft.pending?.round)
        let next = try #require(await draft.attempt?.value)
        let second = try #require(scope.chats.store(for: next))
        #expect(second.composer.isLeaving)
        draft.keep(spoken: "with the logs", in: scope, from: round)
        #expect(!second.composer.isLeaving && second.draft == "Make it look like this with the logs")
        for composer in [first.composer, second.composer] {
            await composer.load()
            composer.place(Self.uploaded)
        }
        #expect(first.sender.queue.isEmpty && second.sender.queue.isEmpty)
        #expect(await fixture.sentAttachments.isEmpty)
        withExtendedLifetime(app) {}
    }

    private static let photo = DraftAttachment(id: "photo", name: "Photo.jpg", state: .ready(PromptAttachment(
        id: "photo", name: "Photo.jpg", content: .image(Data(count: 400 * 1024), mimeType: "image/jpeg"))))
    private static let uploaded = ComposerItem(
        id: "photo", kind: .photo, name: "Photo.jpg", detail: "400 KB", mimeType: "image/jpeg", size: 400 * 1024, file: "photo",
        state: .uploaded(path: ".zeros/photo.jpg", absolutePath: "/workspace/.zeros/photo.jpg"))

    /// Words spoken under one waiting screen stay with its send, however late they land: in the session that took
    /// that screen's place, never in a later send's session, or in the New workspace composer when none did.
    @Test func lateWordsStayWithTheSendTheyWereSpokenFor() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let project = listing.repositories?.first(where: { $0.repository == "example/project" }) else {
            Issue.record("No fixture repository")
            return
        }
        let draft = scope.newWorkspace
        draft.choose(project)
        func made(_ words: String, watched: Bool) async throws -> (round: Int, store: ChatStore) {
            draft.pendingShown = true
            draft.text = words
            #expect(draft.send(in: scope))
            let round = try #require(draft.pending?.round)
            if !watched {
                draft.pendingShown = false
                draft.leftPending()
            }
            let chat = try #require(await draft.attempt?.value)
            if watched { draft.leftPending() }
            return (round, try #require(scope.chats.store(for: chat)))
        }
        // The first session is made after you left its screen; the next two take their waiting screens' places.
        let first = try await made("Run the tests", watched: false)
        let second = try await made("Tidy the docs", watched: true)
        let third = try await made("Check the build", watched: true)
        #expect(Set([first.round, second.round, third.round]).count == 3)
        #expect(!draft.handed(first.round) && draft.handed(second.round) && draft.handed(third.round))
        #expect(draft.text.isEmpty && second.store.draft.isEmpty && third.store.draft.isEmpty)

        draft.keep(spoken: "with the logs", in: scope, from: first.round)
        #expect(draft.text == "with the logs" && first.store.draft.isEmpty)
        #expect(second.store.draft.isEmpty && third.store.draft.isEmpty)
        draft.keep(spoken: "and the README", in: scope, from: second.round)
        #expect(second.store.draft == "and the README" && third.store.draft.isEmpty)
        draft.keep(spoken: "later", in: scope, from: third.round)
        #expect(third.store.draft == "later" && second.store.draft == "and the README" && draft.text == "with the logs")
    }

    /// Words a new workspace's session couldn't send wait in its composer. That session isn't listed anywhere until a
    /// message creates it, so the New workspace composer keeps a way back to it until the server takes them or they are
    /// cleared, even after its screen took the waiting one's place. A message still being saved there can come back
    /// to the composer, and one saved says nothing about words still in it, so neither ends the way back.
    @Test func unsentWordsKeepAWayBackUntilTheyAreSentOrCleared() async throws {
        let cache = HeldQueueSaves()
        let app = AppDependencies(transport: FixtureExcept(agentsUnreadable: true), credentials: { FixtureTransport.account },
                                  cache: cache, now: { Date(timeIntervalSince1970: 0) }, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let project = listing.repositories?.first(where: { $0.repository == "example/project" }) else {
            Issue.record("No fixture repository")
            return
        }
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.pendingShown = true
        draft.text = "Run the tests"
        #expect(draft.send(in: scope))
        let chat = try #require(await draft.attempt?.value)
        let store = try #require(scope.chats.store(for: chat))
        #expect(draft.opened == chat && store.draft == "Run the tests" && store.sender.queue.isEmpty)
        draft.pendingShown = false
        draft.leftPending()
        #expect(draft.unsentWaits && draft.shownFailure == .unsent)
        #expect(draft.openUnsent(in: scope) == chat && draft.unsentWaits)
        // Cleared there, nothing is left to go back for; written again, it is.
        store.composer.text = ComposerText()
        #expect(!draft.unsentWaits && draft.shownFailure == nil)
        store.composer.text = ComposerText("Run the tests")
        #expect(draft.unsentWaits)

        // Sent from there, then back to New workspace while it saves: until the save answers, the way back stays.
        await store.sender.load()
        await cache.hold()
        let options = SendOptions(continuing: nil)
        let sending = Task { try await store.sender.send("Run the tests", attachments: [], options: options) }
        try await waitUntil { await cache.heldSaves == 1 }
        #expect(store.sender.queue.entries.map(\.text) == ["Run the tests"])
        draft.settleUnsent()
        #expect(!draft.unsent.isEmpty && draft.unsentWaits)
        // The message on its way keeps it on its own, even with the composer emptied meanwhile.
        store.composer.text = ComposerText()
        #expect(draft.unsentWaits)
        store.composer.text = ComposerText("Run the tests")
        // It wasn't saved: it leaves the queue, the words are still in the composer, and so is the way back to them.
        await cache.release(failing: true)
        await #expect(throws: SendError.diskFull) { try await sending.value }
        draft.settleUnsent()
        #expect(store.sender.queue.entries.isEmpty && store.draft == "Run the tests")
        #expect(draft.unsentWaits && draft.openUnsent(in: scope) == chat)

        // Saved and taken by the server, with more words left in the composer: those still wait to be sent.
        try await store.sender.send("Run the tests", attachments: [], options: options)
        store.composer.text = ComposerText("And the README")
        await store.sender.posting?.value
        #expect(store.sender.queue.entries.isEmpty && store.sender.queue.delivered?.text == "Run the tests")
        #expect(draft.unsentWaits && draft.shownFailure == .unsent)
        // Cleared there: nothing is left to go back for.
        store.composer.text = ComposerText()
        #expect(!draft.unsentWaits && draft.shownFailure == nil)
        draft.settleUnsent()
        #expect(draft.unsent.isEmpty && draft.failure == nil)
    }

    /// A message edited back out of its card while the workspace is made goes into the new session's composer with the
    /// screen that turns into it. No message created that session, so nothing lists it: the way back to those words
    /// stays once you leave it, as it does for words it couldn't send, and words spoken there that land later bring it
    /// back.
    @Test func wordsEditedBackWhileTheWorkspaceIsMadeKeepAWayBack() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let project = listing.repositories?.first(where: { $0.repository == "example/project" }) else {
            Issue.record("No fixture repository")
            return
        }
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.pendingShown = true
        draft.text = "Run the tests"
        #expect(draft.send(in: scope))
        let round = try #require(draft.pending?.round)
        let message = try #require(draft.pending?.messages.first)
        draft.edit(message.id)
        #expect(draft.text == "Run the tests" && draft.pending?.messages.isEmpty == true)
        let chat = try #require(await draft.attempt?.value)
        let store = try #require(scope.chats.store(for: chat))
        #expect(draft.opened == chat && store.draft == "Run the tests" && store.sender.queue.isEmpty)
        draft.leftPending()
        draft.pendingShown = false
        #expect(draft.text.isEmpty && draft.unsentWaits && draft.shownFailure == .unsent)
        #expect(draft.openUnsent(in: scope) == chat)
        // Cleared there, nothing is left to go back for; words spoken there that land later are. Why a later try
        // failed, shown since, stays.
        store.composer.text = ComposerText()
        draft.settleUnsent()
        #expect(draft.unsent.isEmpty && !draft.unsentWaits && draft.shownFailure == nil)
        guard let notes = listing.repositories?.first(where: { $0.repository == "example/notes" }) else {
            Issue.record("No fixture repository")
            return
        }
        draft.choose(notes)
        draft.text = "Tidy the notes"
        #expect(draft.send(in: scope))
        #expect(await draft.attempt?.value == nil)
        draft.leftPending()
        let refused = CreateFailure.refused("github_authorization_changed")
        #expect(draft.shownFailure == refused)
        draft.keep(spoken: "with the logs", in: scope, from: round)
        #expect(store.draft == "with the logs" && draft.unsentWaits && draft.openUnsent(in: scope) == chat)
        #expect(draft.shownFailure == refused)
    }

    /// A message saved on this iPhone for a new workspace's session may never leave it, and nothing lists that session
    /// until the server takes a message there. So the save alone doesn't end the way back: with the post never leaving,
    /// the message waiting in that session can still be reached once you leave it.
    @Test func aMessageSavedButNeverPostedKeepsAWayBackToItsSession() async throws {
        let (app, scope, project) = try await creator(sending: FixtureExcept(postsNeverLeave: true))
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.pendingShown = true
        draft.text = "Run the tests"
        #expect(draft.send(in: scope))
        let chat = try #require(await draft.attempt?.value)
        let store = try #require(scope.chats.store(for: chat))
        await store.sender.posting?.value
        #expect(store.sender.queue.entries.map(\.text) == ["Run the tests"] && store.draft.isEmpty)
        draft.pendingShown = false
        draft.leftPending()
        #expect(draft.unsentWaits && draft.shownFailure == .unsent)
        #expect(draft.openUnsent(in: scope) == chat)
        withExtendedLifetime(app) {}
    }

    /// Each session a create opened with words it couldn't send keeps its own way back: a later one's never takes an
    /// earlier one's. Open session goes to the latest that still waits, then to the one before once that one is done.
    @Test func eachSessionWithUnsentWordsKeepsItsOwnWayBack() async throws {
        let (app, scope, project) = try await creator(sending: FixtureExcept(agentsUnreadable: true))
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.text = "Run the tests"
        let first = try #require(await draft.create(in: scope))
        draft.text = "Check the build"
        let second = try #require(await draft.create(in: scope))
        let earlier = try #require(scope.chats.store(for: first))
        let later = try #require(scope.chats.store(for: second))
        #expect(first != second && earlier.draft == "Run the tests" && later.draft == "Check the build")
        #expect(draft.unsentWaits && draft.shownFailure == .unsent && draft.openUnsent(in: scope) == second)
        later.composer.text = ComposerText()
        #expect(draft.unsentWaits && draft.openUnsent(in: scope) == first)
        earlier.composer.text = ComposerText()
        #expect(!draft.unsentWaits && draft.shownFailure == nil && draft.openUnsent(in: scope) == nil)
        #expect(draft.unsent.isEmpty)
        withExtendedLifetime(app) {}
    }

    /// Open session goes to the latest session the screen shows a way back for. A later session whose messages are only
    /// on their way, the first posted with no answer yet and the next queued behind it, shows none, so the button never
    /// opens it in that one's place.
    @Test func openSessionNeverOpensASessionWhoseMessagesAreOnlyOnTheirWay() async throws {
        let transport = FixtureExcept(agentsUnreadable: true)
        let (app, scope, project) = try await creator(sending: transport)
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.text = "Run the tests"
        let first = try #require(await draft.create(in: scope))
        #expect(scope.chats.store(for: first)?.draft == "Run the tests")
        await transport.readAgents()
        await transport.holdPosts()
        draft.text = "Check the build"
        let second = try #require(await draft.create(in: scope))
        let later = try #require(scope.chats.store(for: second))
        try await waitUntil { later.sender.queue.entries.map(\.state) == [.sending] }
        try await later.sender.send("And the README", attachments: [], options: SendOptions(continuing: nil))
        #expect(later.sender.queue.entries.map(\.state) == [.sending, .waiting] && later.draft.isEmpty)
        #expect(draft.unsentWaits && draft.openUnsent(in: scope) == first)
        await transport.releasePosts()
        withExtendedLifetime(app) {}
    }

    /// A message whose answer was lost is on its way while the phone finds out whether it arrived. Once that read
    /// fails, only Check in its session settles it, and nothing lists that session yet: the way back to it shows again,
    /// saying its delivery is unconfirmed rather than that it wasn't sent.
    @Test func aMessageThePhoneCouldNotConfirmKeepsAWayBackToItsSession() async throws {
        let transport = FixtureExcept(agentsUnreadable: true)
        let (app, scope, project) = try await creator(sending: transport)
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.text = "Run the tests"
        let chat = try #require(await draft.create(in: scope))
        let store = try #require(scope.chats.store(for: chat))
        #expect(store.draft == "Run the tests" && draft.shownFailure == .unsent)
        await transport.goOfflineMidPost()
        try await store.sender.send("Run the tests", attachments: [], options: SendOptions(continuing: nil))
        store.composer.text = ComposerText()
        try await waitUntil { store.sender.queue.entries.first?.state == .unconfirmed }
        #expect(store.sender.confirming && !draft.unsentWaits && draft.shownFailure == nil)
        // The read waits for a request still on its way to land first.
        try await waitUntil(seconds: 8) { !store.sender.confirming }
        #expect(store.sender.queue.entries.map(\.state) == [.unconfirmed])
        #expect(draft.unsentWaits && draft.shownFailure == .unconfirmed && draft.openUnsent(in: scope) == chat)
        // Words written there again are what it says wait.
        store.composer.text = ComposerText("And the README")
        #expect(draft.shownFailure == .unsent)
        withExtendedLifetime(app) {}
    }

    /// The New workspace screen that gives its place to the session it made doesn't show that session's way back as
    /// it goes, so nothing says "not sent" on the way out. It shows once the screen shows again, if the words still wait.
    @Test func theWayBackToASessionTheScreenOpenedShowsOnlyOnceTheScreenShowsAgain() async throws {
        let (app, scope, project) = try await creator(sending: FixtureExcept(postsNeverLeave: true))
        let draft = scope.newWorkspace
        draft.choose(project)
        draft.presenting = UUID()
        draft.text = "Run the tests"
        let chat = try #require(await draft.create(in: scope))
        let store = try #require(scope.chats.store(for: chat))
        await store.sender.posting?.value
        #expect(draft.opened == chat && store.sender.queue.entries.map(\.text) == ["Run the tests"])
        #expect(!draft.unsentWaits && draft.shownFailure == nil)
        draft.settleUnsent()
        #expect(draft.unsentWaits && draft.shownFailure == .unsent && draft.openUnsent(in: scope) == chat)
        withExtendedLifetime(app) {}
    }

    /// The app open on the fixture's organization, sending through `transport`, and the fixture's project to create in.
    private func creator(sending transport: any ShellTransport) async throws
        -> (AppDependencies, OrganizationStores, RepositoryChoice) {
        let app = AppDependencies(transport: transport, credentials: { FixtureTransport.account }, cache: GRDBChatCache.inMemory(),
                                  now: { Date(timeIntervalSince1970: 0) }, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let project = listing.repositories?.first(where: { $0.repository == "example/project" }) else {
            throw ShellError.missingFixture
        }
        return (app, scope, project)
    }

    /// A Home read cut short, as when the app goes inactive while it runs, may have skipped the archived list: the next
    /// visit reads Home again instead of counting it as read.
    @Test func aHomeReadCutShortIsReadAgainOnTheNextVisit() async throws {
        let (owner, fixture) = try await archivedOnly()
        let gate = Gate(), gated = ReadSwitch()
        let transport = ListTransport { owner, query in
            if query.archived == .exclude, await gated.on { _ = await gate.value() }
            return try await fixture(owner, query)
        }
        let scope = OrganizationStores(key: owner, generation: UUID(), transport: transport, cache: GRDBChatCache.inMemory(),
                                       isPersonal: false, now: { .now })
        let reads = WorkspaceReads()
        let first = Task { await reads.open(nil, in: scope, live: true) }
        await gate.started()
        first.cancel()
        gated.on = false
        gate.finish(1)
        await first.value
        #expect(scope.workspaces.page(scope.workspaces.activeFilter)?.value != nil)
        #expect(scope.workspaces.home == .loading)
        await reads.open(nil, in: scope, live: true)
        #expect(scope.workspaces.home == .onlyArchived)
        // Read to its end, a return within the minute reads nothing more.
        let queries = await transport.queries.count
        await reads.open(nil, in: scope, live: true)
        #expect(await transport.queries.count == queries)
    }

    /// With nothing active, Home says there are no workspaces only once it knows the archived list too: until that
    /// read answers it shows its loading rows, and after a failed one it says so, with a retry. Unknown is never none.
    @Test func homeNeverTakesAnUnreadArchivedListForNone() async throws {
        let (owner, fixture) = try await archivedOnly()
        let failing = ReadSwitch()
        let transport = ListTransport { owner, query in
            if query.archived == .only, await failing.on { throw URLError(.timedOut) }
            return try await fixture(owner, query)
        }
        let store = WorkspaceStore(owner: owner, transport: transport, now: { .now })
        #expect(store.home == .loading)
        await store.load()
        #expect(store.page(store.activeFilter)?.value?.ids.isEmpty == true)
        #expect(store.home == .loading)
        await store.openHome()
        #expect(store.home == .unavailable && store.missed)
        // Try again reads it.
        failing.on = false
        await store.openHome()
        #expect(store.home == .onlyArchived && !store.missed)
        #expect(await transport.queries.map(\.archived) == [.exclude, .only, .only])
        // The View menu shows them.
        store.change { $0.showArchived = true }
        await store.openHome()
        #expect(store.home == .rows)
        #expect(store.groups(now: .now).map(\.key) == [.archived])
    }

    /// Asking for archived workspaces keeps the active ones on screen until the wider list is in, also when it fails.
    @Test func homeKeepsItsRowsUntilTheArchivedOnesAreIn() async throws {
        let (owner, _) = try await archivedOnly()
        let fixture = FixtureTransport()
        let failing = ReadSwitch()
        let transport = ListTransport { owner, query in
            if query.archived == .include, await failing.on { throw URLError(.timedOut) }
            return try await fixture.workspaces(owner, query: query)
        }
        let store = WorkspaceStore(owner: owner, transport: transport, now: { .now })
        await store.openHome()
        let active = store.groups(now: .now).map(\.key)
        #expect(!active.isEmpty && !active.contains(.archived))
        let followed = store.followTargets(open: nil)
        #expect(!followed.isEmpty)
        store.change { $0.showArchived = true }
        #expect(store.home == .rows && store.groups(now: .now).map(\.key) == active)
        // Their agents are heard of meanwhile, too.
        #expect(store.followTargets(open: nil) == followed)
        await store.openHome()
        #expect(store.page(store.activeFilter)?.failed == true)
        #expect(store.home == .rows && store.groups(now: .now).map(\.key) == active)
        #expect(HomeNotice.of(store.page(store.shownFilter), missed: store.page(store.activeFilter)?.missed == true, online: true)
            == .notUpToDate)
        failing.on = false
        await store.openHome()
        #expect(store.groups(now: .now).map(\.key) == active + [.archived])
    }

    /// A repository that is still chosen when its last workspace leaves can be taken off again.
    @Test func aChosenRepositoryStaysInTheFilterWhenItsWorkspacesAreGone() async throws {
        let (owner, _) = try await archivedOnly()
        let store = WorkspaceStore(owner: owner, transport: FixtureTransport(), now: { .now })
        await store.openHome()
        let used = store.usedRepositories
        #expect(!used.isEmpty && store.filterableRepositories == used)
        store.change { $0.filter("example/gone", true, in: owner.organizationID) }
        #expect(store.filterableRepositories == used + ["example/gone"])
        #expect(store.home == .rows && store.groups(now: .now).isEmpty)
        store.change { $0.reset(.filter, in: owner.organizationID) }
        #expect(store.filterableRepositories == used && !store.groups(now: .now).isEmpty)
    }

    /// Before you type Search shows what you opened last, in one repository when you chose it; then what matches.
    @Test func searchShowsWhatWasOpenedLastThenWhatMatches() async throws {
        let (owner, _) = try await archivedOnly()
        let fixture = FixtureTransport()
        let transport = ListTransport { owner, query in
            // Seven copies of one workspace, w0 worked in last, the odd ones in a second repository.
            let answer = try JSONEncoder().encode(try await fixture.workspaces(owner, query: query))
            var body = try #require(JSONSerialization.jsonObject(with: answer) as? [String: Any])
            let sample = try #require((body["workspaces"] as? [[String: Any]])?.first)
            body["workspaces"] = (0..<7).map { index in
                sample.merging([
                    "id": "w\(index)", "name": "Copy \(index)", "branch": "zeros/branch-\(index)",
                    "repository": index % 2 == 0 ? "example/project" : "example/notes",
                    "activeAt": Date(timeIntervalSince1970: 1_790_000_000 - Double(index) * 60).formatted(.iso8601),
                ]) { $1 }
            }
            body["nextCursor"] = nil
            return try JSONDecoder().decode(CloudWorkspaceListResponse.self, from: JSONSerialization.data(withJSONObject: body))
        }
        let store = WorkspaceStore(owner: owner, transport: transport, now: { .now })
        await store.openHome()
        func recent(_ repository: String? = nil) -> [String] { store.recent(in: repository).map(\.id) }
        // Nothing was opened here yet: those worked in last.
        #expect(recent() == ["w0", "w1", "w2", "w3", "w4"])
        #expect(recent("example/notes") == ["w1", "w3", "w5"])
        // A link can spell an id differently from the list.
        for id in ["w3", "W6", nil] { store.showing(id) }
        #expect(recent() == ["w6", "w3"])
        #expect(recent("example/notes") == ["w3"] && recent("Example/Project") == ["w6"])

        #expect(store.found("COPY 5", in: nil).map(\.id) == ["w5"])
        #expect(store.found("branch-5", in: "example/notes").map(\.id) == ["w5"])
        #expect(store.found("Copy 5", in: "example/project").isEmpty)
        #expect(store.found("notes", in: nil).map(\.id) == ["w1", "w3", "w5"])
    }

    @Test func homeSaysThereAreNoneOnceBothListsAreReadAndUnavailableWhenItsReadFails() async throws {
        let (owner, _) = try await archivedOnly()
        let failing = ReadSwitch()
        let transport = ListTransport { _, _ in
            if await failing.on { throw URLError(.timedOut) }
            return try Self.noWorkspaces()
        }
        let store = WorkspaceStore(owner: owner, transport: transport, now: { .now })
        await store.openHome()
        #expect(store.home == .unavailable)
        failing.on = false
        await store.openHome(refresh: true)
        #expect(store.home == .empty)
    }

    nonisolated private static func noWorkspaces() throws -> CloudWorkspaceListResponse {
        try JSONDecoder().decode(CloudWorkspaceListResponse.self,
                                 from: Data(#"{"teamSharing":1,"workspaces":[],"nextCursor":null}"#.utf8))
    }

    /// The fixture's organization with nothing active: only the archived list holds a workspace.
    private func archivedOnly() async throws -> (OrganizationKey, ArchivedOnly) {
        let fixture = FixtureTransport()
        let me = try await fixture.identity(for: FixtureTransport.account)
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: try #require(me.organizations.first?.id))
        return (owner, ArchivedOnly(fixture: fixture))
    }

    private struct ArchivedOnly {
        let fixture: FixtureTransport

        func callAsFunction(_ owner: OrganizationKey, _ query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
            if query.archived == .exclude { return try StoreTests.noWorkspaces() }
            return try await fixture.workspaces(owner, query: CloudWorkspaceListQuery(
                organizationId: owner.organizationID, archived: .only, cursor: nil, mine: query.mine))
        }
    }

    /// An open chat keeps showing its agent at work while the account stream is away. What you write doesn't wait for that:
    /// only the stream itself can say the chat is busy.
    @Test func anOpenChatStaysAtWorkWhileTheStreamIsAway() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
        let registry = ChatRegistry(owner: owner, cache: GRDBChatCache.inMemory(), transport: FixtureTransport(),
                                    metadata: { _ in nil })
        let workspace = owner.workspace("workspace")
        let open = try #require(registry.store(for: ChatCacheKey(workspace: workspace, chatID: "chat")))
        registry.setLive(["workspace": ["chat": .working, "other": .waiting]]) { $0 }
        #expect(open.sender.busy && open.sender.atWork)
        registry.setLive([:]) { $0 }
        #expect(!open.sender.busy && open.sender.atWork && open.sender.canStop)
        registry.machineStopped = { $0 == "workspace" }
        #expect(!open.sender.atWork && !open.sender.canStop)
        registry.machineStopped = { _ in false }
        // A chat opened meanwhile shows it too.
        let later = try #require(registry.store(for: ChatCacheKey(workspace: workspace, chatID: "other")))
        #expect(!later.sender.busy && later.sender.shownLive == .waiting)
        registry.setLive(["workspace": [:]]) { $0 }
        #expect(!open.sender.atWork && !open.sender.canStop && !later.sender.atWork)
    }

    /// The chat you looked at last in a workspace is still known after the app was closed, until you lose the workspace.
    @Test func theLastChatOfAWorkspaceIsKeptPastTheLaunch() throws {
        let name = "last-chats-\(UUID().uuidString)", settings = try #require(UserDefaults(suiteName: name))
        defer { settings.removePersistentDomain(forName: name) }
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
        func launched(_ settings: UserDefaults?, as account: OrganizationKey? = nil) -> ChatRegistry {
            ChatRegistry(owner: account ?? owner, cache: GRDBChatCache.inMemory(), transport: FixtureTransport(), metadata: { _ in nil },
                         settings: settings)
        }
        let one = owner.workspace("ONE"), two = owner.workspace("two")
        settings.set(["one/unknown"], forKey: ChatRegistry.lastChatsKey)
        let first = launched(settings)
        #expect(first.lastShown(in: one) == nil)
        for (workspace, chat) in [(one, "a"), (two, "b"), (one, "c")] { first.shown(ChatCacheKey(workspace: workspace, chatID: chat)) }
        #expect(first.lastShown(in: one) == "c" && first.lastShown(in: two) == "b")

        for other in [OrganizationKey(account: .init(environment: "other", accountID: owner.account.accountID), organizationID: "org"),
                      OrganizationKey(account: .init(environment: owner.account.environment, accountID: "other"), organizationID: "org"),
                      OrganizationKey(account: owner.account, organizationID: "other")] {
            let visitor = launched(settings, as: other), shared = other.workspace("ONE")
            #expect(visitor.lastShown(in: shared) == nil)
            visitor.shown(ChatCacheKey(workspace: shared, chatID: "visitor"))
            #expect(launched(settings).lastShown(in: one) == "c")
        }

        // Leaving the organization or signing in again keeps them.
        first.invalidate()
        let second = launched(settings)
        #expect(second.lastShown(in: one) == "c" && second.lastShown(in: two) == "b")
        second.invalidate(workspace: one)
        #expect(second.lastShown(in: one) == nil && launched(settings).lastShown(in: one) == nil)
        #expect(launched(settings).lastShown(in: two) == "b" && launched(nil).lastShown(in: two) == nil)

        // Only so many, and the oldest goes first.
        let third = launched(settings)
        for number in 0..<130 { third.shown(ChatCacheKey(workspace: owner.workspace("w\(number)"), chatID: "x")) }
        #expect(settings.stringArray(forKey: ChatRegistry.lastChatsKey)?.count == 128)
        #expect(third.lastShown(in: two) == nil && third.lastShown(in: owner.workspace("w1")) == nil)
        #expect(third.lastShown(in: owner.workspace("w2")) == "x")
    }

    @Test func chatRetentionDoesNotDuplicateLiveStoresOrMixOwners() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
        let registry = ChatRegistry(owner: owner, cache: GRDBChatCache.inMemory(), transport: FixtureTransport(),
                                    metadata: { _ in nil }, capacity: 1)
        let key = ChatCacheKey(workspace: owner.workspace("one"), chatID: "same-id")
        let other = ChatCacheKey(workspace: owner.workspace("two"), chatID: key.chatID)
        let first = try #require(registry.store(for: key))
        weak var evicted: ChatStore?
        evicted = registry.store(for: other)
        #expect(evicted !== first)
        #expect(registry.store(for: key) === first)
        #expect(evicted == nil)
        let foreign = ChatCacheKey(environment: "production", accountID: owner.account.accountID,
                                   organizationID: owner.organizationID, workspaceID: "one", chatID: key.chatID)
        #expect(registry.store(for: foreign) == nil)
        await first.open()
        #expect(first.transcript.value == nil)
        registry.invalidate()
        await first.open()
        #expect(registry.store(for: key) == nil && first.transcript.value == nil)
    }

    /// Where you left a chat outlasts its store: opened again after other chats in the same launch, it starts there,
    /// until access to its workspace ends.
    @Test func aChatsPlaceOutlastsItsStore() throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
        let registry = ChatRegistry(owner: owner, cache: GRDBChatCache.inMemory(), transport: FixtureTransport(),
                                    metadata: { _ in nil }, capacity: 1)
        let key = ChatCacheKey(workspace: owner.workspace("one"), chatID: "kept")
        weak var evicted: ChatStore?
        do {
            let first = try #require(registry.store(for: key))
            first.place = "entry-7"
            evicted = first
        }
        _ = registry.store(for: ChatCacheKey(workspace: owner.workspace("two"), chatID: "other"))
        #expect(evicted == nil)
        let reopened = try #require(registry.store(for: key))
        #expect(reopened.place == "entry-7")

        registry.invalidate(workspace: key.workspace)
        // A late write from the old screen keeps nothing either.
        reopened.place = "entry-9"
        #expect(registry.store(for: key)?.place == nil)
    }

    /// What you wrote and didn't send comes back with the chat after a relaunch, until access to its workspace ends.
    @Test func aChatOpensWithTheWordsLeftInItBefore() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
        let journal = GRDBChatCache.inMemory()
        let key = ChatCacheKey(workspace: owner.workspace("one"), chatID: "chat")
        func launch() -> (ChatRegistry, UnsentDrafts) {
            let drafts = UnsentDrafts(copy: SavedCopy(journal: journal, owner: owner))
            return (ChatRegistry(owner: owner, cache: journal, transport: FixtureTransport(), metadata: { _ in nil },
                                 drafts: drafts), drafts)
        }
        let (first, written) = launch()
        try #require(first.store(for: key)).composer.text = ComposerText("Fix the menu")
        await written.settled()

        let (second, kept) = launch()
        // Opened before the saved copy is read.
        let open = try #require(second.store(for: key))
        #expect(open.draft.isEmpty)
        await second.restoreDrafts()
        #expect(open.draft == "Fix the menu")
        second.invalidate(workspace: key.workspace)
        // A late write from the old screen keeps nothing either.
        open.composer.text = ComposerText("Fix the row")
        #expect(kept.workspaces.isEmpty && second.store(for: key)?.draft.isEmpty == true)
    }

    /// Files wait like words, so Home shows their workspace after a relaunch too. What no message needs is erased.
    @Test func filesLeftInAChatAreKnownAfterARelaunch() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
        let journal = GRDBChatCache.inMemory(), files = journal.attachments
        let key = ChatCacheKey(workspace: owner.workspace("one"), chatID: "chat")
        try await files.write(Data("four".utf8), as: "kept", in: key)
        try await files.write(Data("four".utf8), as: "left", in: key)
        let item = ComposerItem(id: "kept", kind: .file, name: "notes.md", detail: "4 bytes", mimeType: "text/markdown",
                                size: 4, file: "kept", state: .waiting)
        try await files.save(ComposerDraft(items: [item], changedAt: .now), for: key)
        let drafts = UnsentDrafts(copy: SavedCopy(journal: journal, owner: owner))
        let registry = ChatRegistry(owner: owner, cache: journal, transport: FixtureTransport(), metadata: { _ in nil },
                                    drafts: drafts, now: { .now.addingTimeInterval(5) })
        await registry.restoreDrafts()
        #expect(drafts.contains("one"))
        await #expect(throws: AttachmentFilesError.notFound) { try await files.open("left", in: key) }
        _ = try await files.open("kept", in: key)
        let store = try #require(registry.store(for: key))
        await store.composer.load()
        #expect(store.composer.items.map(\.id) == ["kept"])
        store.composer.remove("kept")
        #expect(!drafts.contains("one"))
    }

    @Test func transcriptLoadsOnlyTailUntilAskedAndNeverDuplicatesOpening() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let key = ChatCacheKey(workspace: owner.workspace(FixtureTransport.refusedLinkID), chatID: "chat-2")
        let transport = ListTransport { _, _ in throw ShellError.missingFixture }
        let summary = try #require(try await transport.sessions(key.workspace).result.chats.first { $0.id == key.chatID })
        let store = ChatStore(key: key, cache: GRDBChatCache.inMemory(), transport: transport, metadata: { _ in summary })
        await store.open()
        let tail = try #require(store.transcript.value)
        #expect(tail.read.snapshot?.rows.count == 500 && tail.read.snapshot?.rows[2] == nil)
        #expect(tail.groups.first?.id == "entry-0")
        // A cached tail is visible while an unchanged refresh still owns the read.
        let refresh = Task.immediate { await store.open() }
        #expect(store.transcript.loading)
        await store.open(older: true)
        await refresh.value
        let all = try #require(store.transcript.value)
        #expect(all.read.nextRangeRequest == nil && all.read.snapshot?.rows.count == 503)
        #expect(all.groups.map(\.id) == (0..<503).map { "entry-\($0)" })
        #expect(await transport.historyReads == [.range(chatId: "chat-2", fromIndex: 3, toIndex: 503),
                                                 .since(chatId: "chat-2", revision: 1),
                                                 .range(chatId: "chat-2", fromIndex: 0, toIndex: 3)])
        await transport.refuseHistory()
        await store.open()
        #expect(store.transcript.failed && store.transcript.value?.groups.count == 503)
    }

    @Test func retriesDuringPagingReadTheNewsOnceAfterThePage() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let key = ChatCacheKey(workspace: owner.workspace(FixtureTransport.writableID), chatID: "chat-2")
        let transport = ListTransport { _, _ in throw ShellError.missingFixture }
        let scope = OrganizationStores(key: owner, generation: UUID(), transport: transport, cache: GRDBChatCache.inMemory(),
                                       isPersonal: false, now: { .now })
        await scope.workspaces.openWorkspace(key.workspace)
        let store = try #require(scope.chats.store(for: key))
        let model = SessionModel(store: store, scope: scope)
        await store.open()
        await transport.refuseHistory()
        await store.open()
        try #require(model.notice?.id == "not-up-to-date")

        let page = Gate()
        await transport.holdNextRange(page)
        let earlier = Task { await store.open(older: true) }
        await page.started()
        let pull = Task.immediate { await store.open() }
        let tap = Task.immediate { await store.open() }
        #expect(model.notice?.id == "not-up-to-date")
        #expect(await transport.historyReads.count == 3)
        page.finish(1)
        await earlier.value
        await pull.value
        await tap.value
        #expect(await transport.historyReads == [.range(chatId: key.chatID, fromIndex: 3, toIndex: 503),
                                                 .since(chatId: key.chatID, revision: 1),
                                                 .range(chatId: key.chatID, fromIndex: 0, toIndex: 3),
                                                 .since(chatId: key.chatID, revision: 1)])
        #expect(store.transcript.value?.read.snapshot?.rows.count == 503)
        #expect(model.notice == nil)
    }

    @Test func transcriptResyncReplacesOldIndexesWithOneFreshTail() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let key = ChatCacheKey(workspace: owner.workspace(FixtureTransport.teamLinkID), chatID: "chat-2")
        let cache = GRDBChatCache.inMemory()
        let transport = ListTransport { _, _ in throw ShellError.missingFixture }
        let base = try await cache.read(key)
        let obsolete = TranscriptSnapshot(revision: 0, messageCount: 1, rows: [:], historyState: nil)
        guard case .committed = try await cache.commit(obsolete, replacing: base) else {
            Issue.record("Failed to seed the previous snapshot")
            return
        }
        let reader = TranscriptReader(transport: transport, cache: cache)
        let current = try await reader.read(cache.read(key), count: 1, older: false)
        #expect(current.snapshot?.revision == 1 && current.snapshot?.messageCount == 503)
        #expect(current.snapshot?.rows.count == 500 && current.snapshot?.rows[0] == nil)
        #expect(await transport.historyReads == [.since(chatId: key.chatID, revision: 0),
                                                 .range(chatId: key.chatID, fromIndex: 3, toIndex: 503)])
    }

    @Test func transcriptToolsKeepDistinctRowIDs() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        let key = scope.key.workspace(FixtureTransport.teamLinkID)
        await scope.workspaces.openWorkspace(key)
        let store = try #require(scope.chats.store(for: .init(workspace: key, chatID: "chat-1")))
        await store.open()
        let groups = try #require(store.transcript.value?.groups)
        #expect(groups.map(\.id) == ["plan-1", "plan-2", "plan-3", "plan-6"])
        #expect(groups[2].entries.map(\.id) == ["plan-3", "plan-4", "plan-5"])
    }

    @Test func aRowSaysOnlyWhatTheAppAsksOfIt() {
        let cases: [(String, String, TranscriptEntry.Content)] = [
            ("thinking", #"{"text":"Considering"}"#, .thinking),
            ("text", #"{"role":"thought","redacted":true}"#, .thinking),
            ("text", #"{"role":"system","text":"Ready"}"#, .other),
            ("text", #"{"role":"user","retracted":true,"text":"omit"}"#, .hidden),
            ("text", #"{"role":"user","text":"Match this"}"#, .user("Match this")),
            ("text", #"{"role":"agent","text":"Done."}"#, .answer),
            ("text", #"{"role":"agent","display":"quiet","text":"omit"}"#, .hidden),
            ("error_notice", #"{"severity":"error","message":"Stop","display":"quiet"}"#, .hidden),
            ("question", #"{"questions":[{"prompt":"Which file?"}]}"#, .question),
            ("question", #"{"questions":[]}"#, .unsupported),
            ("mode_switch", #"{"from":"build","to":"plan"}"#, .other),
            ("subagent", #"{"marker":"end","parentToolId":"p","summary":"omit"}"#, .hidden),
            ("new-kind", #"{"text":"omit"}"#, .unsupported),
            ("text", "{bad", .unsupported),
        ]
        for (kind, payload, expected) in cases {
            #expect(TranscriptEntry(id: "row", kind: kind, payload: payload).content == expected, "\(kind) \(payload)")
        }
    }

    @Test func missingListCountersUseAuthoritativeHistoryNotAnAssumedEmptyChat() async throws {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        for (chat, expected) in [("chat-2", 503), ("chat-3", 0)] {
            let summary = try JSONDecoder().decode(CloudChatSummary.self, from: Data(#"{"id":"\#(chat)"}"#.utf8))
            let key = ChatCacheKey(workspace: owner.workspace(FixtureTransport.teamLinkID), chatID: chat)
            let transport = ListTransport { _, _ in throw URLError(.badServerResponse) }
            let store = ChatStore(key: key, cache: GRDBChatCache.inMemory(), transport: transport, metadata: { _ in summary })
            await store.open()
            #expect(!store.transcript.failed && store.transcript.value?.read.snapshot?.messageCount == expected)
            #expect(await transport.historyReads == [.since(chatId: chat, revision: 0),
                    .range(chatId: chat, fromIndex: max(0, expected - 500), toIndex: expected)])
        }
    }

    @Test func toolHierarchyFoldsByParentAndMergeKeyWithoutShowingHiddenRows() throws {
        let payloads: [(String, String, String)] = [
            ("parent", "tool", #"{"title":"Agent","toolCallId":"p"}"#),
            ("begin", "subagent", #"{"marker":"start","parentToolId":"p"}"#),
            ("old", "tool", #"{"title":"Old","toolCallId":"c1","parentToolId":"p","mergeKey":"status"}"#),
            ("root", "tool", #"{"title":"Root","toolCallId":"r","mergeKey":"status"}"#),
            ("new", "tool", #"{"title":"New","toolCallId":"c2","parentToolId":"p","mergeKey":"status"}"#),
            ("error", "error_notice", #"{"parentToolId":"c1","severity":"error","message":"Child error"}"#),
            ("withdrawn", "text", #"{"role":"agent","text":"withdrawn text","retracted":true}"#),
            ("orphan", "text", #"{"role":"agent","text":"orphaned output","parentToolId":"withdrawn-parent"}"#),
            ("quiet", "error_notice", #"{"message":"quiet text","severity":"warning","display":"quiet"}"#),
            ("end", "subagent", #"{"marker":"end","parentToolId":"p"}"#)
        ]
        var rows: [Int: CloudIndexedMessage] = [:]
        for (index, record) in payloads.enumerated() {
            let data = try JSONSerialization.data(withJSONObject: ["index": index, "msgId": record.0,
                "kind": record.1, "payload": record.2, "createdAt": index])
            rows[index] = try JSONDecoder().decode(CloudIndexedMessage.self, from: data)
        }
        let key = ChatCacheKey(environment: "fixture", accountID: "a", organizationID: "o", workspaceID: "w", chatID: "c")
        let snapshot = TranscriptSnapshot(revision: 1, messageCount: rows.count, rows: rows, historyState: nil)
        let page = TranscriptPage(read: .init(key: key, generation: UUID(), snapshot: snapshot))
        #expect(page.groups.flatMap(\.entries).map(\.id) == ["parent", "root"])
        #expect(page.children["p"]?.map(\.id) == ["new"])
        #expect(page.children["c1"]?.map(\.id) == ["error"])
    }

    @Test func setAsidePlanIsAnswerableUntilYouWriteAgain() throws {
        let review = "5f0c8a2e-3b7d-4c1e-9a6f-2d8e4b1c7a90"
        func page(_ payloads: [(String, String, String)]) throws -> TranscriptPage {
            var rows: [Int: CloudIndexedMessage] = [:]
            for (index, record) in payloads.enumerated() {
                let data = try JSONSerialization.data(withJSONObject: ["index": index, "msgId": record.0,
                    "kind": record.1, "payload": record.2, "createdAt": index * 1000])
                rows[index] = try JSONDecoder().decode(CloudIndexedMessage.self, from: data)
            }
            let key = ChatCacheKey(environment: "fixture", accountID: "a", organizationID: "o", workspaceID: "w", chatID: "c")
            let snapshot = TranscriptSnapshot(revision: 1, messageCount: rows.count, rows: rows, historyState: nil)
            return TranscriptPage(read: .init(key: key, generation: UUID(), snapshot: snapshot))
        }
        let ask = ("ask", "text", #"{"role":"user","text":"Plan it"}"#)
        let plan = ("plan", "tool", #"{"title":"ExitPlanMode","toolCallId":"x","status":"pending","rawInput":{"plan":"1. Do it"},"rawOutput":{"zerosPlanReview":""# + review + #""}}"#)
        let parked = try page([ask, plan])
        #expect(parked.parkedPlan == TranscriptPlan(text: "1. Do it", reviewID: review, pending: true))
        #expect(try page([ask, plan, ("later", "text", #"{"role":"user","text":"Change step 1"}"#)]).parkedPlan == nil)
        let live = ("plan", "tool", #"{"title":"ExitPlanMode","toolCallId":"x","status":"pending","rawInput":{"plan":"1. Do it"}}"#)
        #expect(try page([ask, live]).parkedPlan == nil)
        let done = ("plan", "tool", #"{"title":"ExitPlanMode","toolCallId":"x","status":"completed","rawInput":{"plan":"1. Do it"},"rawOutput":{"zerosPlanReview":""# + review + #""}}"#)
        #expect(try page([ask, done]).parkedPlan == nil)
    }

    @Test func theChatKnowsWhatItsLastTurnChanged() throws {
        let rows: [(String, String, String, Int)] = [
            ("ask", "text", #"{"role":"user","text":"Check it"}"#, 0),
            ("first", "text", #"{"role":"agent","text":"Looking."}"#, 1000),
            ("t1", "tool", #"{"title":"Read","toolCallId":"a"}"#, 2000),
            ("t2", "tool", #"{"title":"Read","toolCallId":"b"}"#, 3000),
            ("answer", "text", #"{"role":"agent","text":"**Done.**"}"#, 12000),
        ]
        var indexed: [Int: CloudIndexedMessage] = [:]
        for (index, record) in rows.enumerated() {
            let data = try JSONSerialization.data(withJSONObject: ["index": index, "msgId": record.0,
                "kind": record.1, "payload": record.2, "createdAt": record.3])
            indexed[index] = try JSONDecoder().decode(CloudIndexedMessage.self, from: data)
        }
        let key = ChatCacheKey(environment: "fixture", accountID: "a", organizationID: "o", workspaceID: "w", chatID: "c")
        let snapshot = TranscriptSnapshot(revision: 1, messageCount: indexed.count, rows: indexed, historyState: nil)
        let page = TranscriptPage(read: .init(key: key, generation: UUID(), snapshot: snapshot))
        #expect(page.changes.isEmpty)
        #expect(plainText(markdown: "**Done.** See `x`") == "Done. See x")
        let edits: [(String, String, String, Int)] = [
            ("ask", "text", #"{"role":"user","text":"Fix it"}"#, 0),
            ("e1", "tool", #"{"title":"Edit","toolCallId":"a","mergeKey":"edit:/r/A.swift","toolKind":"edit","status":"completed","rawInput":{"file_path":"/r/A.swift","old_string":"a","new_string":"b\nc"}}"#, 1000),
            ("e2", "tool", #"{"title":"Edit","toolCallId":"b","mergeKey":"edit:/r/A.swift","toolKind":"edit","status":"completed","rawInput":{"file_path":"/r/A.swift","old_string":"x","new_string":"y"}}"#, 2000),
            ("e3", "tool", #"{"title":"Edit","toolCallId":"c","toolKind":"edit","status":"failed","rawInput":{"file_path":"/r/B.swift","old_string":"x","new_string":"y"}}"#, 3000),
            ("e4", "tool", #"{"title":"Edit","toolCallId":"d","toolKind":"edit","status":"completed","rawInput":{"file_path":"/r/a/index.ts","old_string":"x","new_string":"y"}}"#, 3100),
            ("e5", "tool", #"{"title":"Delete","toolCallId":"e","toolKind":"delete","status":"completed","rawInput":{"file_path":"/r/b/index.ts"}}"#, 3200),
            ("done", "text", #"{"role":"agent","text":"Done."}"#, 4000),
        ]
        var editRows: [Int: CloudIndexedMessage] = [:]
        for (index, record) in edits.enumerated() {
            let data = try JSONSerialization.data(withJSONObject: ["index": index, "msgId": record.0,
                "kind": record.1, "payload": record.2, "createdAt": record.3])
            editRows[index] = try JSONDecoder().decode(CloudIndexedMessage.self, from: data)
        }
        let edited = TranscriptPage(read: .init(key: key, generation: UUID(), snapshot: TranscriptSnapshot(
            revision: 1, messageCount: editRows.count, rows: editRows, historyState: nil)))
        // Two edits to one file add up; a failed edit changed nothing; two files with one name stay apart.
        #expect(edited.groups.flatMap(\.entries).map(\.id).contains("e1") == false)
        let changes = edited.changes
        #expect(changes.map(\.file) == ["A.swift", "index.ts", "index.ts"])
        // Both edits to A.swift count, though the second folds the first: "a" -> "b\nc", then "x" -> "y".
        #expect(changes.first?.added == 3 && changes.first?.removed == 2)
        #expect(changes.map(\.path) == ["/r/A.swift", "/r/a/index.ts", "/r/b/index.ts"])
        #expect(changes.map(\.kind) == [.modified, .modified, .deleted])
        #expect(changes[1].added == 1 && changes[1].removed == 1)
    }

    @Test func aChatEndingInAQuestionListensForTheLiveAsk() throws {
        func page(_ payloads: [(String, String)]) throws -> TranscriptPage {
            var rows: [Int: CloudIndexedMessage] = [:]
            for (index, record) in payloads.enumerated() {
                let data = try JSONSerialization.data(withJSONObject: ["index": index, "msgId": "m\(index)",
                    "kind": record.0, "payload": record.1, "createdAt": index * 1000])
                rows[index] = try JSONDecoder().decode(CloudIndexedMessage.self, from: data)
            }
            let key = ChatCacheKey(environment: "fixture", accountID: "a", organizationID: "o", workspaceID: "w", chatID: "c")
            let snapshot = TranscriptSnapshot(revision: 1, messageCount: rows.count, rows: rows, historyState: nil)
            return TranscriptPage(read: .init(key: key, generation: UUID(), snapshot: snapshot))
        }
        let ask = ("text", #"{"role":"user","text":"Fix it"}"#)
        let question = ("question", #"{"questions":[{"id":"q","prompt":"Which one?"}]}"#)
        #expect(try page([ask, question]).asksQuestion)
        #expect(try page([ask, question, ("thinking", #"{"text":"Waiting"}"#)]).asksQuestion)
        #expect(try !page([ask, question, ("text", #"{"role":"agent","text":"Done."}"#)]).asksQuestion)
        #expect(try !page([ask]).asksQuestion)
    }

    private func waitUntil(seconds: Int = 2, _ condition: @MainActor () async -> Bool) async throws {
        for _ in 0..<(seconds * 100) {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("Timed out")
    }
}

@MainActor private final class Calls { var count = 0 }

/// Turns a test transport's behaviour on and off between reads.
@MainActor private final class ReadSwitch { var on = true }

/// The in-memory store, except that a send queue's saves can wait, and the next one can then fail.
private actor HeldQueueSaves: ChatCache, SendJournal, CreateJournal, PreferenceJournal, SavedReadJournal, AttachmentJournal {
    private let base = GRDBChatCache.inMemory()
    nonisolated var attachments: AttachmentFiles { base.attachments }
    private var holding = false
    private var failing = false
    private var held: [CheckedContinuation<Void, Never>] = []

    var heldSaves: Int { held.count }
    func hold() { holding = true }
    /// Lets the waiting saves go; with `failing`, the first of them fails.
    func release(failing fails: Bool) {
        holding = false
        failing = fails
        for save in held { save.resume() }
        held = []
    }

    func save(_ queue: ChatSendQueue, for chat: ChatCacheKey) async throws {
        if holding { await withCheckedContinuation { held.append($0) } }
        if failing {
            failing = false
            throw CocoaError(.fileWriteOutOfSpace)
        }
        try await base.save(queue, for: chat)
    }
    func sendQueue(_ chat: ChatCacheKey) async throws -> ChatSendQueue { try await base.sendQueue(chat) }
    func chatsWithSends(_ account: ChatCacheKey.Account) async throws -> [ChatCacheKey] {
        try await base.chatsWithSends(account)
    }
    func read(_ key: ChatCacheKey) async throws -> ChatCacheRead { try await base.read(key) }
    func commit(_ next: TranscriptSnapshot, replacing read: ChatCacheRead) async throws -> ChatCacheCommit {
        try await base.commit(next, replacing: read)
    }
    func eraseTranscripts(_ ids: Set<String>, in workspace: ChatCacheKey.Workspace) async throws {
        try await base.eraseTranscripts(ids, in: workspace)
    }
    func purge(_ scope: ChatCacheKey.Workspace) async throws { try await base.purge(scope) }
    func activate(_ scope: ChatCacheKey.Workspace) async throws { try await base.activate(scope) }
    func purgeOrganizations(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) async throws {
        try await base.purgeOrganizations(of: account, keeping: organizationIDs)
    }
    func purge(_ scope: ChatCacheKey.Account) async throws { try await base.purge(scope) }
    func activate(_ account: ChatCacheKey.Account) async throws { try await base.activate(account) }
    func createIntent(_ account: ChatCacheKey.Account, organizationID: String) async throws -> CloudCreateIntent {
        try await base.createIntent(account, organizationID: organizationID)
    }
    func save(_ intent: CloudCreateIntent, account: ChatCacheKey.Account, organizationID: String) async throws {
        try await base.save(intent, account: account, organizationID: organizationID)
    }
    func preference(_ name: String, account: ChatCacheKey.Account) async throws -> Data? {
        try await base.preference(name, account: account)
    }
    func save(preference value: Data?, named name: String, account: ChatCacheKey.Account) async throws {
        try await base.save(preference: value, named: name, account: account)
    }
    func savedRead(_ name: String, in scope: SavedReadScope, of account: ChatCacheKey.Account) async throws -> SavedRead? {
        try await base.savedRead(name, in: scope, of: account)
    }
    func savedReads(_ name: String, inWorkspacesOf organizationID: String,
                    of account: ChatCacheKey.Account) async throws -> [String: SavedRead] {
        try await base.savedReads(name, inWorkspacesOf: organizationID, of: account)
    }
    func save(_ changes: [SavedReadChange], of account: ChatCacheKey.Account, at date: Date) async throws {
        try await base.save(changes, of: account, at: date)
    }
}

private actor ListTransport: ShellTransport {
    var historyReads: [CloudHistoryRequest] = []
    private var historyRefused = false
    func refuseHistory() { historyRefused = true }
    private var rangeGate: Gate?
    func holdNextRange(_ gate: Gate) {
        historyRefused = false
        rangeGate = gate
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        historyReads.append(request)
        guard !historyRefused else { throw ShellError.missingFixture }
        if let gate = rangeGate {
            rangeGate = nil
            _ = await gate.value()
        }
        return try await FixtureTransport().range(key, request: request)
    }

    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        historyReads.append(.since(chatId: key.chatID, revision: revision))
        guard !historyRefused else { throw ShellError.missingFixture }
        return try await FixtureTransport().since(key, revision: revision)
    }
    let list: @Sendable (OrganizationKey, CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse
    var queries: [CloudWorkspaceListQuery] = []
    /// How often a list was read, whatever its number of pages.
    var lists: Int { queries.count { $0.cursor == nil } }

    init(list: @escaping @Sendable (OrganizationKey, CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse) {
        self.list = list
    }

    private var withoutOrganizations = false
    func hideOrganizations(_ hidden: Bool) { withoutOrganizations = hidden }
    /// The account's access to this organization ended: the account leaves it out and its list answers 404.
    private var ended: String?
    func endAccess(to organizationID: String?) { ended = organizationID }
    /// The organization's list answers 404 while the account still names it.
    private var refused: String?
    func refuseList(of organizationID: String?) { refused = organizationID }
    var identityReads = 0
    private var identityFails = false
    func failIdentity(_ fails: Bool) { identityFails = fails }
    private var holdingIdentity = false
    private var heldIdentity: CheckedContinuation<Void, Never>?, identityStarted: CheckedContinuation<Void, Never>?
    /// The next account read waits for `releaseIdentity`, and answers with the account as it is then.
    func holdNextIdentity() { holdingIdentity = true }
    func waitForHeldIdentity() async { if heldIdentity == nil { await withCheckedContinuation { identityStarted = $0 } } }
    func releaseIdentity() { heldIdentity?.resume(); heldIdentity = nil }

    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse {
        identityReads += 1
        if identityFails { throw CloudReadFailure.transient }
        if holdingIdentity {
            holdingIdentity = false
            await withCheckedContinuation {
                heldIdentity = $0
                identityStarted?.resume()
                identityStarted = nil
            }
        }
        let me = try await FixtureTransport().identity(for: account)
        guard withoutOrganizations || ended != nil else { return me }
        var fields = try JSONDecoder().decode([String: CloudJSONValue].self, from: JSONEncoder().encode(me))
        if withoutOrganizations { fields["organizations"] = .array([]) }
        else if case .array(let all) = fields["organizations"] {
            fields["organizations"] = .array(all.filter { organizationID($0) != ended })
        }
        return try JSONDecoder().decode(CloudMeResponse.self, from: JSONEncoder().encode(fields))
    }

    private func organizationID(_ value: CloudJSONValue) -> String? {
        if case .object(let fields) = value, case .string(let id) = fields["id"] { return id }
        return nil
    }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        queries.append(query)
        if owner.organizationID == ended || owner.organizationID == refused {
            throw CloudRefusal(status: 404, code: "not_found")
        }
        return try await list(owner, query)
    }

    var detailReads: [ChatCacheKey.Workspace] = []
    /// Another name for the workspace in its own document, whose list still gives the old one.
    private var renamed: [String: String] = [:]
    func rename(_ id: String, to name: String) { renamed[id] = name }
    private var detailsFail = false
    func failDetails(_ fails: Bool) { detailsFail = fails }
    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        detailReads.append(key)
        if detailsFail { throw CloudReadFailure.transient }
        let reply = try await FixtureTransport().detail(key)
        guard let name = renamed[key.workspaceID] else { return reply }
        var body = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(reply)) as? [String: Any])
        var row = try #require(body["workspace"] as? [String: Any])
        row["name"] = name
        body["workspace"] = row
        return try JSONDecoder().decode(CloudWorkspaceResponse.self, from: JSONSerialization.data(withJSONObject: body))
    }

    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing {
        try await FixtureTransport().repositories(owner)
    }

    private var deleted: [String] = []
    func delete(_ chat: String) { deleted.append(chat) }
    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        let reply = try await FixtureTransport().sessions(workspace)
        var body = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(reply)) as? [String: Any])
        var result = try #require(body["result"] as? [String: Any])
        result["chatDeletions"] = deleted
        body["result"] = result
        return try JSONDecoder().decode(CloudHistoryReply<CloudChatListResult>.self,
                                        from: JSONSerialization.data(withJSONObject: body))
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse {
        throw ShellError.missingFixture
    }
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome { .refused("unexpected_send") }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) throws -> CloudPromptStopOutcome {
        throw ShellError.missingFixture
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? { nil }
}

@MainActor
private final class Gate {
    var hasStarted = false
    var continuation: CheckedContinuation<Int, Never>?
    var onStart: CheckedContinuation<Void, Never>?

    func value() async -> Int {
        await withCheckedContinuation {
            continuation = $0
            onStart?.resume()
        }
    }

    func started() async {
        if continuation == nil { await withCheckedContinuation { onStart = $0 } }
    }

    func finish(_ value: Int) { continuation?.resume(returning: value) }
}

/// The fixture, except that no workspace's agent options can be read, or no message leaves this iPhone, or each post
/// waits on its way.
private actor FixtureExcept: ShellTransport {
    private let fixture = FixtureTransport()
    private var agentsUnreadable: Bool
    private let postsNeverLeave: Bool
    private var holdingPosts = false
    private var heldPosts: [CheckedContinuation<Void, Never>] = []
    private var offlineMidPost = false

    init(agentsUnreadable: Bool = false, postsNeverLeave: Bool = false) {
        self.agentsUnreadable = agentsUnreadable
        self.postsNeverLeave = postsNeverLeave
    }

    /// From now on agent options read as the fixture's.
    func readAgents() { agentsUnreadable = false }
    /// From now on each post's answer is lost and no read of a session's messages answers, as when the network goes
    /// while a message is posted.
    func goOfflineMidPost() { offlineMidPost = true }
    /// From now on each post waits on its way until `releasePosts()`.
    func holdPosts() { holdingPosts = true }
    func releasePosts() {
        holdingPosts = false
        for post in heldPosts { post.resume() }
        heldPosts = []
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        try await fixture.range(key, request: request)
    }
    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        try await fixture.since(key, revision: revision)
    }
    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await fixture.detail(key) }
    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing { try await fixture.repositories(owner) }
    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse { try await fixture.identity(for: account) }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        try await fixture.workspaces(owner, query: query)
    }
    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        try await fixture.sessions(workspace)
    }
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        if offlineMidPost { throw URLError(.notConnectedToInternet) }
        return try await fixture.prompts(key, query: query)
    }
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        if holdingPosts { await withCheckedContinuation { heldPosts.append($0) } }
        if postsNeverLeave { return .neverLeft }
        if offlineMidPost { return .lost }
        return await fixture.send(key, body: body)
    }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        try await fixture.stop(key, stop)
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions? {
        if agentsUnreadable { throw CloudReadFailure.transient }
        return try await fixture.agentOptions(key)
    }
    func branches(_ owner: OrganizationKey, repository: String) async throws -> [CloudSourceBranches.Branch] {
        try await fixture.branches(owner, repository: repository)
    }
    func createWorkspace(_ owner: OrganizationKey, _ request: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply {
        try await fixture.createWorkspace(owner, request, key: key)
    }
}

/// A preference store whose first read fails, as one that can't be opened for a moment does.
private actor UnreadableOnce: PreferenceJournal {
    private var values: [String: Data]
    private(set) var reads = 0
    private(set) var saved: Data?

    init(_ name: String, _ value: Data) {
        values = [name: value]
    }

    func preference(_ name: String, account: ChatCacheKey.Account) async throws -> Data? {
        reads += 1
        if reads == 1 { throw CocoaError(.fileReadUnknown) }
        return values[name]
    }

    func save(preference value: Data?, named name: String, account: ChatCacheKey.Account) async throws {
        values[name] = value
        saved = value
    }
}
