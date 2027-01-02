import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The saved copy an offline launch opens on (Access board, Opening the app; Home board, Offline).
@MainActor
struct SavedCopyTests {
    private static let firstLaunch = Date(timeIntervalSince1970: 1_790_000_000)
    private static let secondLaunch = firstLaunch.addingTimeInterval(3600)

    private func owner() async throws -> OrganizationKey {
        let organization = try await FixtureTransport().identity(for: FixtureTransport.account).organizations[0]
        return OrganizationKey(account: FixtureTransport.account, organizationID: organization.id)
    }

    @Test func homeOpensOnTheSavedCopyWhileTheServerCantBeReachedAndReadsAgainOnceItCan() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        let shown = first.documents.map(\.id)
        try #require(!shown.isEmpty)
        await first.savesSettled()

        await transport.set(.unreachable)
        let relaunched = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch }, saved: cache)
        await relaunched.openHome()
        let page = try #require(relaunched.page)
        #expect(page.value?.confirmedAt == Self.firstLaunch)
        #expect(page.failed)
        #expect(relaunched.documents.map(\.id) == shown)
        #expect(HomeNotice.of(page, online: false) == .offline)
        #expect(HomeNotice.of(page, online: true) == .notUpToDate)

        // Back online, Home reads what showed only the saved copy, and keeps the new answer for next time.
        await transport.set(.reachable)
        await relaunched.openHome()
        #expect(relaunched.page?.value?.confirmedAt == Self.secondLaunch)
        #expect(relaunched.page?.failed == false)
        await relaunched.savesSettled()
        await transport.set(.unreachable)
        let third = WorkspaceStore(owner: owner, transport: transport, now: { .distantFuture }, saved: cache)
        await third.load()
        #expect(third.page?.value?.confirmedAt == Self.secondLaunch)
    }

    /// A launch with saved rows, its list's answer still held: what every test below begins with.
    private func opening(_ cache: GRDBChatCache, _ owner: OrganizationKey,
                         _ transport: SwitchTransport) async throws -> (store: WorkspaceStore, reading: Task<Void, Never>) {
        await transport.holdList()
        let store = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch }, saved: cache)
        let reading = Task { await store.load() }
        await transport.waitForList()
        return (store, reading)
    }

    @Test func homeShowsTheSavedListUntilTheServerAnswers() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        let answer = first.documents
        try #require(answer.count > 1)
        await first.savesSettled()
        // Saved before the others were made.
        await SavedCopy(journal: cache, owner: owner).save([answer[1]], at: Self.firstLaunch, filter: first.activeFilter)

        let (next, reading) = try await opening(cache, owner, transport)
        try await sessionWait { next.page?.value != nil }
        #expect(next.documents.map(\.id) == [answer[1].id])
        #expect(next.page?.loading == true && next.page?.failed == false)
        #expect(HomeNotice.of(next.page, online: true) == nil)
        // Only what the server confirmed in this launch is followed, or offered outside the app.
        #expect(next.followTargets(open: nil).isEmpty && next.shortcutRows.isEmpty)
        #expect(next.isOnlySaved(owner.workspace(answer[1].id)))

        await transport.releaseList()
        await reading.value
        #expect(next.documents.map(\.id) == answer.map(\.id))
        #expect(next.page?.value?.confirmedAt == Self.secondLaunch)
        #expect(!next.followTargets(open: nil).isEmpty && !next.shortcutRows.isEmpty)
        #expect(!next.isOnlySaved(owner.workspace(answer[1].id)))
    }

    /// Refused while the saved list shows, as once your access ended: it leaves the screen, and the saved copy too.
    @Test func aRefusalTakesTheSavedListAway() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        await first.savesSettled()

        let (next, reading) = try await opening(cache, owner, transport)
        var refused = false
        next.accessRefused = { refused = true }
        try await sessionWait { next.page?.value != nil }
        await transport.set(.refusing)
        await transport.releaseList()
        await reading.value
        #expect(refused)
        #expect(next.page?.value == nil && next.page?.failed == true)
        #expect(next.documents.isEmpty)
        await next.savesSettled()
        let left = await SavedCopy(journal: cache, owner: owner).page(next.activeFilter)
        #expect(left == nil)
    }

    /// An answer that can't be used says nothing about the list: it stays, as not up to date. Without a store nothing shows.
    @Test func aFailedReadKeepsTheSavedListAsNotUpToDate() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        await first.savesSettled()
        await transport.set(.failing)
        let next = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch }, saved: cache)
        await next.load()
        #expect(next.documents.map(\.id) == first.documents.map(\.id))
        #expect(HomeNotice.of(next.page, online: true) == .notUpToDate)

        await transport.set(.unreachable)
        let unsaved = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch })
        await unsaved.load()
        #expect(unsaved.page?.value == nil)
    }

    /// "No workspaces yet" is never said from the saved copy while the server is asked, and nobody sees another's list.
    @Test func anEmptySavedListAndAnotherOwnersShowNothingEarly() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        await first.savesSettled()
        let account = ChatCacheKey.Account(environment: owner.account.environment, accountID: "someone-else")
        let others = [OrganizationKey(account: account, organizationID: owner.organizationID),
                      OrganizationKey(account: owner.account, organizationID: "another-organization"), owner]
        for other in others {
            if other == owner { await SavedCopy(journal: cache, owner: owner).save([], at: Self.firstLaunch, filter: first.activeFilter) }
            let (next, reading) = try await opening(cache, other, transport)
            try await Task.sleep(for: .milliseconds(100))
            #expect(next.page?.value == nil && next.page?.loading == true)
            await transport.releaseList()
            await reading.value
        }
    }

    @Test func switchingBackShowsTheSavedListUntilAccessEnds() async throws {
        let cache = GRDBChatCache.inMemory(), transport = SwitchTransport()
        let session = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                   now: { Self.firstLaunch }, uuid: UUID.init)
        await session.open()
        let first = try #require(session.scope)
        await first.workspaces.load()
        let shown = first.workspaces.documents.map(\.id)
        try #require(!shown.isEmpty)
        await first.workspaces.savesSettled()
        session.select(try #require(session.organizations.first { $0.id != first.key.organizationID }).id)
        session.select(first.key.organizationID)
        let back = try #require(session.scope)
        try #require(back !== first)
        await transport.holdList()
        let reading = Task { await back.workspaces.load() }
        await transport.waitForList()
        try await sessionWait { back.workspaces.page?.value != nil }
        #expect(back.workspaces.documents.map(\.id) == shown)

        await transport.leaveOrganizations()
        await session.accessMayHaveEnded(first.key)
        #expect(session.scope == nil && back.workspaces.documents.isEmpty)
        await transport.releaseList()
        await reading.value
        #expect(back.workspaces.documents.isEmpty)
        let left = await SavedCopy(journal: cache, owner: first.key).page(back.workspaces.activeFilter)
        #expect(left == nil)
    }

    @Test func aRelaunchShowsTheSavedChatBeforeDetailAnswersAndStillRefreshesAfterNavigation() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), server = SwitchTransport()
        let key = owner.workspace(FixtureTransport.writableID)
        let first = WorkspaceStore(owner: owner, transport: server, now: { Self.firstLaunch }, saved: cache)
        await first.openWorkspace(key)
        await first.savesSettled()

        let next = WorkspaceStore(owner: owner, transport: server, now: { Self.secondLaunch }, saved: cache)
        next.showing(key.workspaceID)
        await server.holdDetail()
        let opening = Task { await next.openWorkspace(key) }
        await server.waitForDetail()
        #expect(next.detail(key)?.value != nil)
        #expect(next.session(ChatCacheKey(workspace: key, chatID: "chat-1")) != nil)
        #expect(next.detail(key)?.loading == true)
        // Replacing the workspace with its chat cancels the workspace route's task.
        opening.cancel()
        await server.releaseDetail()
        await opening.value
        #expect(await server.sessionReads == 2)
        #expect(next.sessions(in: key)?.ended == 1)
    }

    @Test func anEmptyOrDeletedSavedListCannotStartOrOpenAChatOffline() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), server = SwitchTransport()
        let key = owner.workspace(FixtureTransport.writableID)
        let first = WorkspaceStore(owner: owner, transport: server, now: { Self.firstLaunch }, saved: cache)
        await first.openWorkspace(key)
        await first.savesSettled()
        await server.set(.unreachable)
        let data = Data(#"{"chats":[],"chatDeletions":["gone"]}"#.utf8)
        let list = try JSONDecoder().decode(CloudChatListResult.self, from: data)
        await SavedCopy(journal: cache, owner: owner).save(list, of: key.workspaceID, at: Self.secondLaunch)
        let next = WorkspaceStore(owner: owner, transport: server, now: { Self.secondLaunch }, saved: cache)
        await next.openWorkspace(key)
        #expect(next.sessions(in: key)?.failed == true)
        #expect(next.sessions(in: key)?.value == nil)
    }

    @Test func theFirstReplyCanRefuseAnOrdinarySavedList() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), server = SwitchTransport()
        let key = owner.workspace(FixtureTransport.writableID)
        let first = WorkspaceStore(owner: owner, transport: server, now: { Self.firstLaunch }, saved: cache)
        await first.openWorkspace(key)
        await first.savesSettled()
        let next = WorkspaceStore(owner: owner, transport: server, now: { Self.secondLaunch }, saved: cache)
        await server.holdDetail()
        let opening = Task { await next.openWorkspace(key) }
        await server.waitForDetail()
        #expect(next.sessions(in: key)?.value?.chats.isEmpty == false)
        await server.setSessions(.refusing)
        await server.releaseDetail()
        await opening.value
        await next.savesSettled()
        #expect(next.sessions(in: key)?.value == nil)
        #expect(await SavedCopy(journal: cache, owner: owner).sessions(key.workspaceID) == nil)
    }

    @Test func aShortSavedRangeStillFindsTheNewestRowsWithoutScrolling() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), server = SwitchTransport()
        let workspace = owner.workspace(FixtureTransport.writableID)
        let key = ChatCacheKey(workspace: workspace, chatID: "chat-2")
        let fresh = try await server.sessions(workspace).result.chats.first { $0.id == key.chatID }
        let summary = try #require(fresh)
        let count = try #require(summary.historyCache?.messageCount)
        let base = try await cache.read(key)
        // A range for zero rows used the count an earlier launch saved. The server already had more.
        let empty = TranscriptSnapshot(revision: 1, messageCount: count, rows: [:], historyState: nil)
        _ = try await cache.commit(empty, replacing: base)
        let store = ChatStore(key: key, cache: cache, transport: server, metadata: { _ in summary })
        await store.open()
        #expect(store.transcript.value?.read.snapshot?.rows[count - 1] != nil)
    }

    @Test func aWorkspaceAndItsSessionsOpenOnTheSavedCopyUntilTheServerAnswers() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        let key = owner.workspace(try #require(first.documents.first).id)
        await first.openWorkspace(key)
        let sessions = try #require(first.sessions(in: key)?.value?.chats.map(\.id))
        try #require(!sessions.isEmpty)
        await first.savesSettled()

        await transport.set(.unreachable)
        let relaunched = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch }, saved: cache)
        await relaunched.openWorkspace(key)
        guard case .available(let row) = relaunched.detail(key)?.value else { Issue.record("no saved workspace"); return }
        #expect(row.id == key.workspaceID)
        #expect(relaunched.detail(key)?.failed == true)
        #expect(relaunched.sessions(in: key)?.value?.chats.map(\.id) == sessions)
        #expect(relaunched.sessions(in: key)?.failed == true)

        await transport.set(.reachable)
        let reads = await transport.detailReads
        await relaunched.refreshSaved()
        #expect(await transport.detailReads == reads + 1)
        #expect(relaunched.detail(key)?.failed == false)
        #expect(relaunched.sessions(in: key)?.failed == false)
    }

    /// A workspace whose access ended leaves the saved copy with its chats: an offline launch never shows it again.
    @Test func aWorkspaceWhoseAccessEndedLeavesTheSavedCopy() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        let removed = owner.workspace(try #require(first.documents.first).id)
        await first.openWorkspace(removed)
        await first.savesSettled()
        try await cache.purge(removed)

        await transport.set(.unreachable)
        let relaunched = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch }, saved: cache)
        await relaunched.load()
        #expect(relaunched.page?.value != nil)
        #expect(!relaunched.documents.contains { $0.id == removed.workspaceID })
        await relaunched.openWorkspace(removed)
        #expect(relaunched.detail(removed)?.value == nil)
        #expect(relaunched.sessions(in: removed)?.value == nil)
    }

    /// A refusal answering a read that showed only the saved copy ends that copy: it leaves the screen and the saved
    /// copy, so no later offline launch opens on it again.
    @Test func aRefusalEndsTheSavedCopyItAnswers() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        let key = owner.workspace(try #require(first.documents.first).id)
        await first.openWorkspace(key)
        await first.savesSettled()

        await transport.set(.unreachable)
        let relaunched = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch }, saved: cache)
        await relaunched.load()
        await relaunched.openWorkspace(key)
        try #require(relaunched.page?.value != nil)
        try #require(relaunched.detail(key)?.value != nil)
        try #require(relaunched.sessions(in: key)?.value != nil)

        await transport.set(.refusing)
        await relaunched.refreshSaved()
        #expect(relaunched.page?.value == nil)
        #expect(relaunched.page?.failed == true)
        #expect(relaunched.detail(key)?.value == nil)
        #expect(relaunched.detail(key)?.failed == true)
        #expect(relaunched.sessions(in: key)?.value == nil)
        #expect(!relaunched.documents.contains { $0.id == key.workspaceID })
        await relaunched.savesSettled()

        await transport.set(.unreachable)
        let third = WorkspaceStore(owner: owner, transport: transport, now: { .distantFuture }, saved: cache)
        await third.load()
        await third.openWorkspace(key)
        #expect(third.page?.value == nil)
        #expect(third.detail(key)?.value == nil)
        #expect(third.sessions(in: key)?.value == nil)
    }

    /// A session list showing only the saved copy goes, from the screen and the saved copy, once the server refuses
    /// it, while the workspace this launch read stays.
    @Test func aRefusedSessionListLeavesTheSavedCopy() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await first.load()
        let key = owner.workspace(try #require(first.documents.first).id)
        await first.openWorkspace(key)
        await first.savesSettled()

        await transport.setSessions(.unreachable)
        let relaunched = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch }, saved: cache)
        await relaunched.openWorkspace(key)
        #expect(relaunched.detail(key)?.failed == false)
        try #require(relaunched.sessions(in: key)?.value != nil)
        #expect(relaunched.sessions(in: key)?.failed == true)

        await transport.setSessions(.refusing)
        await relaunched.loadSessions(in: key)
        #expect(relaunched.sessions(in: key)?.value == nil)
        #expect(relaunched.sessions(in: key)?.failed == true)
        #expect(relaunched.detail(key)?.value != nil)
        await relaunched.savesSettled()

        // Offline again, the workspace opens on what this launch saved, and its sessions on nothing.
        await transport.set(.unreachable)
        await transport.setSessions(nil)
        let third = WorkspaceStore(owner: owner, transport: transport, now: { .distantFuture }, saved: cache)
        await third.openWorkspace(key)
        #expect(third.detail(key)?.value != nil)
        #expect(third.sessions(in: key)?.value == nil)
    }

    /// Checked once the server answers, the account no longer names the organization the saved copy showed: it leaves
    /// at once, as a refused read would take it, instead of staying on what was saved.
    @Test func anOrganizationLeftSinceTheSavedCopyLeavesOnceTheAccountIsChecked() async throws {
        let cache = GRDBChatCache.inMemory(), transport = SwitchTransport()
        let first = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: { Self.firstLaunch }, uuid: UUID.init)
        await first.open()
        let shown = try #require(first.scope?.key)
        await first.identitySaved()

        await transport.set(.unreachable)
        let relaunched = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                      now: { Self.secondLaunch }, uuid: UUID.init)
        await relaunched.open()
        #expect(relaunched.scope?.key == shown)

        await transport.set(.reachable)
        await transport.leaveOrganizations()
        await relaunched.verified()
        #expect(relaunched.scope == nil)
        #expect(relaunched.removed != nil)
    }

    /// The check found the account no longer names the organization on show, and the connection went before anything
    /// else was read: Home goes by what the check found, now and at the next launch without a connection.
    @Test func whatTheCheckFoundStandsWhenTheConnectionGoesRightAfter() async throws {
        let cache = GRDBChatCache.inMemory(), transport = SwitchTransport()
        let first = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: { Self.firstLaunch }, uuid: UUID.init)
        await first.open()
        let shown = try #require(first.scope?.key)
        await first.identitySaved()

        await transport.set(.unreachable)
        let relaunched = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                      now: { Self.secondLaunch }, uuid: UUID.init)
        await relaunched.open()
        #expect(relaunched.scope?.key == shown)

        await transport.set(.reachable)
        await transport.leaveOrganizations()
        let checked = try await transport.identity(for: FixtureTransport.account)
        await transport.set(.unreachable)
        await relaunched.verified(checked)
        #expect(relaunched.scope == nil)
        #expect(relaunched.removed != nil)
        await relaunched.identitySaved()

        let third = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: { .distantFuture }, uuid: UUID.init)
        await third.open()
        #expect(third.organizations.isEmpty)
        #expect(third.scope == nil)
    }

    /// Only a server's answer says which organizations' saved data goes. An offline launch opens on who the account
    /// was when last read, but erases nothing by it: that copy can be older than what was saved after it.
    @Test func anOfflineLaunchErasesNothingByTheSavedCopyOfTheAccount() async throws {
        let cache = GRDBChatCache.inMemory(), owner = try await owner(), transport = SwitchTransport()
        let first = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: { Self.firstLaunch }, uuid: UUID.init)
        await first.open()
        await first.identitySaved()
        let home = WorkspaceStore(owner: owner, transport: transport, now: { Self.firstLaunch }, saved: cache)
        await home.load()
        let shown = home.documents.map(\.id)
        try #require(!shown.isEmpty)
        await home.savesSettled()

        // The saved copy of the account names no organization: it is older than the organization's saved data.
        await transport.leaveOrganizations()
        let older = try await transport.identity(for: FixtureTransport.account)
        await SavedIdentity.save(older, cache, FixtureTransport.account, at: Self.firstLaunch)

        await transport.set(.unreachable)
        let relaunched = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                      now: { Self.secondLaunch }, uuid: UUID.init)
        await relaunched.open()
        #expect(relaunched.organizations.isEmpty)
        let offline = WorkspaceStore(owner: owner, transport: transport, now: { Self.secondLaunch }, saved: cache)
        await offline.load()
        #expect(offline.documents.map(\.id) == shown)
    }

    @Test func aSavedPlanIsOnlyForReadingUntilRightsAreConfirmed() async throws {
        let cache = GRDBChatCache.inMemory(), transport = SwitchTransport()
        let first = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: { Self.firstLaunch }, uuid: UUID.init)
        await first.open()
        let scope = try #require(first.scope), workspace = scope.key.workspace(FixtureTransport.writableID)
        let key = ChatCacheKey(workspace: workspace, chatID: "chat-6")
        await scope.workspaces.openWorkspace(workspace)
        let store = try #require(scope.chats.store(for: key))
        await store.open()
        await first.identitySaved()
        await scope.workspaces.savesSettled()

        await transport.set(.unreachable)
        let relaunched = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                      now: { Self.secondLaunch }, uuid: UUID.init)
        await relaunched.open()
        let saved = try #require(relaunched.scope)
        await saved.workspaces.openWorkspace(workspace)
        let chat = try #require(saved.chats.store(for: key))
        await chat.open()
        let model = SessionModel(store: chat, scope: saved)
        let reading = Task { await model.chat.follow(model) }
        defer { reading.cancel() }
        try await sessionWait { model.chat.page != nil }
        #expect(SessionAskCards.isShown(model) && model.desk.front == nil)

        await transport.set(.reachable)
        await relaunched.verified()
        #expect(model.desk.front != nil)
    }

    /// Who the account is was saved by the launch that read it; an offline launch opens Home on it.
    @Test func theAccountOpensOnWhoItWasWhileTheServerCantBeReached() async throws {
        let cache = GRDBChatCache.inMemory(), transport = SwitchTransport()
        let first = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                 now: { Self.firstLaunch }, uuid: UUID.init)
        await first.open()
        let organizations = first.organizations.map(\.id)
        try #require(!organizations.isEmpty)
        await first.identitySaved()

        await transport.set(.unreachable)
        let relaunched = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                      now: { Self.secondLaunch }, uuid: UUID.init)
        await relaunched.open()
        #expect(relaunched.organizations.map(\.id) == organizations)
        #expect(relaunched.scope?.key.organizationID == organizations.first)

        // A refusal opens nothing from the saved copy.
        await transport.set(.refusing)
        let refused = SessionStore(transport: transport, credentials: { FixtureTransport.account }, cache: cache,
                                   now: { Self.secondLaunch }, uuid: UUID.init)
        await refused.open()
        #expect(refused.identity.value == nil)
        #expect(refused.scope == nil)
    }
}

/// The fixture's answers, or none: no connection, a refusal, or a server error.
actor SwitchTransport: ShellTransport {
    enum Answer { case reachable, unreachable, refusing, failing }
    private var answer = Answer.reachable
    private let fixture = FixtureTransport()
    private(set) var detailReads = 0
    private(set) var sessionReads = 0
    private var holding = false
    private var held: CheckedContinuation<Void, Never>?

    func holdDetail() { holding = true }
    func waitForDetail() async { while held == nil { await Task.yield() } }
    func releaseDetail() { holding = false; held?.resume(); held = nil }

    private var holdingList = false
    private var heldList: CheckedContinuation<Void, Never>?
    func holdList() { holdingList = true }
    func waitForList() async { while heldList == nil { await Task.yield() } }
    func releaseList() { holdingList = false; heldList?.resume(); heldList = nil }

    /// The account has left every organization since.
    private var left = false
    /// Session lists answer this way instead, when set.
    private var sessionAnswer: Answer?

    func set(_ next: Answer) { answer = next }
    func setSessions(_ next: Answer?) { sessionAnswer = next }
    func leaveOrganizations() { left = true }

    private func check(_ answer: Answer? = nil) throws {
        switch answer ?? self.answer {
        case .reachable: return
        case .unreachable: throw URLError(.notConnectedToInternet)
        case .refusing: throw CloudRefusal(status: 404, code: "not_found")
        case .failing: throw ShellError.missingFixture
        }
    }

    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse {
        try check()
        let me = try await fixture.identity(for: account)
        guard left else { return me }
        guard var fields = try JSONSerialization.jsonObject(with: JSONEncoder().encode(me)) as? [String: Any] else {
            throw ShellError.missingFixture
        }
        fields["organizations"] = [Any]()
        fields["teams"] = [Any]()
        return try JSONDecoder().decode(CloudMeResponse.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        if holdingList { await withCheckedContinuation { heldList = $0 } }
        try check()
        return try await fixture.workspaces(owner, query: query)
    }

    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        try check()
        detailReads += 1
        if holding { await withCheckedContinuation { held = $0 } }
        return try await fixture.detail(key)
    }

    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        sessionReads += 1
        try check(sessionAnswer)
        return try await fixture.sessions(workspace)
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        try check()
        return try await fixture.range(key, request: request)
    }

    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        try check()
        return try await fixture.since(key, revision: revision)
    }

    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing {
        try check()
        return try await fixture.repositories(owner)
    }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        throw ShellError.missingFixture
    }
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome { .refused("unexpected_send") }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        throw ShellError.missingFixture
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions? { nil }
}
