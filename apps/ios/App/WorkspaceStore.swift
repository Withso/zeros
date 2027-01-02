import Foundation
import Observation
import ZerosCore

nonisolated struct ListFilter: Hashable {
    var archived: CloudWorkspaceListQuery.Archived = .exclude
    var mine = false
}

/// What Home holds, as far as was read.
nonisolated enum HomeContent: Equatable { case loading, rows, empty, onlyArchived, unavailable }

/// A list as the server last gave it, every page of it.
nonisolated struct WorkspacePage: Sendable {
    let ids: [String]
    let confirmedAt: Date
}

@MainActor @Observable
final class WorkspaceStore {
    let owner: OrganizationKey
    private let transport: any ShellTransport
    private let now: () -> Date
    private let uuid: () -> UUID
    private var pages: [ListFilter: Resource<WorkspacePage>] = [:]
    private struct Record {
        let order: UInt64
        let document: CloudWorkspaceDocument
        let activity: Date
        let creation: Date
    }
    private var confirmed: [String: Record] = [:]
    private var order: UInt64 = 0
    private var emptyStarts: [ChatCacheKey.Workspace: String] = [:]
    private var sessionLists: [ChatCacheKey.Workspace: Resource<CloudChatListResult>] = [:]
    private var details: [ChatCacheKey.Workspace: Resource<WorkspaceDetail>] = [:]
    let repositories = Resource<RepositoryAvailability>()
    let starts: NewSessionStartStore
    private(set) var repositoryAuthorizationExpired = false
    let isPersonal: Bool
    private var valid = true
    private var backgroundSince: Date?
    var filter = ListFilter()
    /// live-v1 turn states of the chats that are not idle, by workspace then chat, as the account stream last knew them:
    /// while it is away an agent at work stays at work. Empty for a workspace at rest, nil for one never heard of.
    private(set) var live: [String: [String: AccountStreamLiveState]] = [:]
    /// The workspaces the account stream speaks for now, and for those it left, the read order at that time.
    private var spoken: Set<String> = []
    @ObservationIgnored private var left: [String: UInt64] = [:]
    private var agentOptions: [ChatCacheKey.Workspace: Resource<AgentOptionsRead>] = [:]
    /// Workspaces whose access ended, by lowercase id, with the read order at removal. Only a list read sent after
    /// that can name one again.
    private var revoked: [String: (order: UInt64, removal: UInt64)] = [:]
    private var removals: UInt64 = 0
    @ObservationIgnored var chatsDeleted: (ChatCacheKey.Workspace, Set<String>, CloudChatListResult) -> Void = { _, _, _ in }
    /// Saves that access to a removed workspace was confirmed again, before its row shows.
    @ObservationIgnored var accessConfirmed: @MainActor (ChatCacheKey.Workspace) async -> Void = { _ in }
    @ObservationIgnored var writingEnded: @MainActor (ChatCacheKey.Workspace) -> Void = { _ in }
    @ObservationIgnored var chatEnded: @MainActor (ChatCacheKey) -> Void = { _ in }
    private var unread = WorkspaceUnread()
    /// The read of what an earlier launch kept as unread, until it ends.
    @ObservationIgnored private var unreadRead: Task<Void, Never>?
    private var onScreen: String?
    private var chatOnScreen: String?
    /// What each workspace's session shows beside the chat.
    @ObservationIgnored private var members: [CloudMember]?
    @ObservationIgnored private var repositoryPrompts: [String: RepositoryPrompts] = [:]
    /// Changes to chats that the server hasn't answered yet.
    @ObservationIgnored private var naming: [ChatCacheKey: Task<CloudChatEditReply.Chat, Error>] = [:]
    @ObservationIgnored private var edits: [(id: UUID, chat: ChatCacheKey, edit: CloudChatEdit)] = []
    @ObservationIgnored var mayReadGit: (@MainActor (ChatCacheKey.Workspace) -> Bool)?
    @ObservationIgnored private var works: [ChatCacheKey.Workspace: WorkspaceWork] = [:]
    /// Asks the open workspace itself, over its live connection.
    @ObservationIgnored var ask: @MainActor (ChatCacheKey.Workspace, String, [String: CloudJSONValue]) async throws -> CloudJSONValue = { _, _, _ in
        throw WorkspaceRequestFailure.unavailable
    }
    /// Until the list knows about a first message, the phone owns the chat's place in the list.
    private enum Start { case empty, waiting, accepted }
    private var started: [ChatCacheKey: Start] = [:]
    var readFilter: ListFilter { readFilter(filter) }
    var page: Resource<WorkspacePage>? { pages[readFilter] }
    var documents: [CloudWorkspaceDocument] { documents(filter) }
    /// What Home reads: archived workspaces join it while the View menu shows them.
    var activeFilter: ListFilter { ListFilter(archived: view.includesArchived ? .include : .exclude, mine: filter.mine) }
    /// The list Home shows: the active workspaces it already has until the list with archived ones is in.
    var shownFilter: ListFilter {
        page(activeFilter)?.value == nil ? ListFilter(archived: .exclude, mine: filter.mine) : activeFilter
    }
    var archivedFilter: ListFilter { ListFilter(archived: .only, mine: filter.mine) }
    /// The View menu's choices. `change` saves them for the account.
    private(set) var view = WorkspaceView()
    /// The organization's list was refused as if it didn't exist, as the server answers once your access ends.
    @ObservationIgnored var accessRefused: (@MainActor () -> Void)?
    private let views: ViewPreferences?
    /// What this organization's reads last answered, kept for the next time it opens. Nil keeps nothing.
    private let savedReads: SavedCopy?
    /// The messages started here and not sent.
    private let drafts: UnsentDrafts
    @ObservationIgnored private var openings: [ChatCacheKey.Workspace: OpeningDraft] = [:]
    @ObservationIgnored private let saves = SerialSaves()
    /// Lists and workspaces showing only what an earlier launch saved: opening them reads them again.
    private var savedPages: Set<ListFilter> = []
    private var savedDetails: Set<ChatCacheKey.Workspace> = []
    private var savedSessions: Set<ChatCacheKey.Workspace> = []
    /// Changes the server spoke of that aren't read yet, and how long a burst of them gathers.
    @ObservationIgnored private var hints: [WorkspaceHint] = []
    @ObservationIgnored private var hintRead: Task<Void, Never>?
    @ObservationIgnored var abandonedStart: (String) -> Bool = { _ in false }
    @ObservationIgnored var startChanged: (String) -> Void = { _ in }
    @ObservationIgnored var gathering = Duration.seconds(1)
    /// The account's saved View menu, read before Home's first read so that read asks for what it shows.
    @ObservationIgnored private var viewRead: Task<Void, Never>?
    /// With nothing active, Home says there are no workspaces only once the archived list was read too: unknown is never
    /// shown as none.
    var home: HomeContent {
        if !homeRows(shownFilter).isEmpty { return .rows }
        for filter in view.includesArchived ? [activeFilter] : [activeFilter, archivedFilter] where page(filter)?.value == nil {
            return page(filter)?.failed == true ? .unavailable : .loading
        }
        return homeRows(archivedFilter).isEmpty ? .empty : .onlyArchived
    }

    /// The last time Home was read, an answer it needs didn't come.
    var missed: Bool { page(activeFilter)?.missed == true || home == .unavailable }

    /// A list without the teammates' workspaces you don't follow. As on the Mac these stay off Home; Search finds them.
    private func homeRows(_ filter: ListFilter) -> [CloudWorkspaceDocument] {
        documents(filter).filter { row in
            guard ownership(of: row) != nil else { return false }
            return row.state != .known(.failed) || row.creatorUserId != owner.account.accountID || !abandonedStart(row.id)
        }
    }

    /// Whose work a workspace is, as on the Mac; nil for a teammate's that you neither follow nor pinned.
    private func ownership(of row: CloudWorkspaceDocument) -> WorkspaceOwner? {
        guard let following = row.following, row.viewerRole != .known(.creator),
              row.creatorUserId != owner.account.accountID else { return .mine }
        return following || row.pinned == true ? .following : nil
    }

    /// Teammates share their workspaces here, so Home can tell yours from theirs.
    var sharesTeam: Bool { documents(shownFilter).contains { $0.following != nil } }

    /// The View menu's choices as far as they mean something in this organization.
    var homeView: WorkspaceView { sharesTeam ? view : view.withoutOwners }

    /// Personal organizations read one list of the latest 200, archived included, and filter it here.
    func readFilter(_ filter: ListFilter) -> ListFilter { isPersonal ? ListFilter() : filter }
    func page(_ filter: ListFilter) -> Resource<WorkspacePage>? { pages[readFilter(filter)] }

    func documents(_ filter: ListFilter) -> [CloudWorkspaceDocument] {
        // Rows are shared by every list's pages, so a later read of one list can archive or restore a row another
        // list's page still names: each list keeps only what it asks for.
        let rows = (pages[readFilter(filter)]?.value?.ids ?? []).filter { revoked[$0.lowercased()] == nil }.compactMap { confirmed[$0] }.filter {
            filter.archived == .include || ($0.document.archivedAt != nil) == (filter.archived == .only)
        }
        return rows.sorted { left, right in
            left.activity == right.activity ? left.document.id < right.document.id : left.activity > right.activity
        }.map(\.document)
    }

    init(owner: OrganizationKey, transport: any ShellTransport, isPersonal: Bool = false, now: @escaping () -> Date,
         uuid: @escaping () -> UUID = UUID.init, views: ViewPreferences? = nil, saved: (any SavedReadJournal)? = nil,
         drafts: UnsentDrafts? = nil) {
        self.drafts = drafts ?? UnsentDrafts()
        self.isPersonal = isPersonal
        self.owner = owner
        self.transport = transport
        starts = NewSessionStartStore(owner: owner, transport: transport)
        self.now = now
        self.uuid = uuid
        self.views = views
        savedReads = saved.map { SavedCopy(journal: $0, owner: owner) }
        if let savedReads { readUnread(savedReads) }
        if let saved = views?.current {
            apply(saved)
        } else if let views {
            readView(views)
        }
    }

    /// Reads the account's saved View menu and shows it, with the changes made meanwhile on it.
    private func readView(_ views: ViewPreferences) {
        viewRead = Task { [weak self] in
            let saved = await views.read()
            // A change made since the read ended is already in the account's copy.
            guard let self, self.valid else { return }
            self.apply(views.current ?? saved)
        }
    }

    /// Changes the View menu and saves it for the account. The account keeps the change even when the saved copy is
    /// still being read, or you switch organizations before it is.
    func change(_ edit: @escaping (inout WorkspaceView) -> Void) {
        guard valid else { return }
        var next = view
        edit(&next)
        // Until the saved copy is read the screen shows the defaults, so an edit that matches them can still change
        // the saved copy: it goes to the account either way, and the screen shows the copy with it once it's read.
        let reading = views != nil && views?.current == nil
        guard next != view || reading else { return }
        apply(next)
        views?.change(edit)
        if reading, let views { readView(views) }
    }

    private func apply(_ next: WorkspaceView) {
        view = next
        filter.archived = next.includesArchived ? .include : .exclude
    }

    /// Finishes once the account's saved View menu is applied.
    func viewRestored() async { await viewRead?.value }

    /// Home's groups under the View menu's choices.
    func groups(now: Date) -> [RowGroup<CloudWorkspaceDocument>] {
        RowGroups.sections(homeRows(shownFilter), in: homeView, organization: owner.organizationID, facts: facts, now: now)
    }

    enum HomeEntry {
        case workspace(CloudWorkspaceDocument)
        case start(WorkspaceStart)

        var id: String {
            switch self {
            case .workspace(let row): row.id
            case .start(let item): item.receipt.workspace?.workspaceID ?? item.id
            }
        }
    }

    func groups(now: Date, starts: [WorkspaceStart]) -> [RowGroup<HomeEntry>] {
        let starts = starts.filter { !$0.awaitingDecision }
        let known = Set(starts.compactMap { $0.receipt.workspace?.workspaceID })
        let rows = homeRows(shownFilter).filter { !known.contains($0.id) }
        let entries = starts.map(HomeEntry.start) + rows.map(HomeEntry.workspace)
        let groups = RowGroups.sections(entries, in: homeView, organization: owner.organizationID, facts: { entry in
            switch entry {
            case .workspace(let row): return self.facts(row)
            case .start(let item):
                return RowFacts(name: String(localized: "New workspace"), repository: item.repository,
                                status: .working, archived: false, pullRequests: [],
                                updated: item.progress.since, created: item.progress.since)
            }
        }, now: now)
        func ordered(_ group: RowGroup<HomeEntry>) -> RowGroup<HomeEntry> {
            let pending = group.rows.filter { if case .start = $0 { true } else { false } }
            let ready = group.rows.filter { if case .workspace = $0 { true } else { false } }
            return RowGroup(key: group.key, rows: pending + ready, parts: group.parts.map(ordered))
        }
        return starts.isEmpty ? groups : groups.map(ordered)
    }

    /// The groups to put in order or hide.
    func arrangement(now: Date) -> [(key: RowGroupKey, count: Int?)] {
        RowGroups.arrangement(of: homeRows(shownFilter).map(facts), in: homeView, now: now)
    }

    private func facts(_ row: CloudWorkspaceDocument) -> RowFacts {
        let record = confirmed[row.id]
        return RowFacts(name: row.title ?? row.name, repository: row.repository, status: status(of: row),
                        archived: row.archivedAt != nil, pullRequests: row.pullRequests.map(\.state),
                        updated: record?.activity, created: record?.creation,
                        owner: ownership(of: row) ?? .following, unread: unread.contains(row.id.lowercased()),
                        draft: hasDraft(row))
    }

    /// How many pages of a list are read at most, as on the Mac.
    private static let mostPages = 50

    /// Reads a list to its end. The server pages by creation, so a workspace made long ago and busy now can be on any
    /// page: the list changes once, when the last page is in.
    func load(filter requested: ListFilter? = nil) async {
        guard valid, !Task.isCancelled else { return }
        let filter = readFilter(requested ?? self.filter)
        let resource = pages[filter] ?? Resource()
        pages[filter] = resource
        await resource.load {
            // Beside the server's read, which waits for nothing.
            let showing = Task { await self.showSaved(filter, in: resource) }
            var ids: [String] = []
            do {
                var seen = Set<String>(), cursor: String?
                for _ in 0..<Self.mostPages {
                    let (rows, next) = try await self.read(filter, after: cursor)
                    ids += rows.map(\.id).filter { seen.insert($0).inserted }
                    // A page that names its own cursor again would be read over and over: it ends the list.
                    guard let next, next != cursor else { break }
                    cursor = next
                }
            } catch {
                if self.valid, Self.refusesOrganization(error) { self.accessRefused?() }
                await showing.value
                if showsSavedCopy(error) {
                    await self.showSaved(filter, in: resource, evenEmpty: true)
                } else if self.valid, self.savedPages.contains(filter), endsSavedCopy(error) {
                    // The server answered and gave no list: the copy an earlier launch saved no longer stands.
                    self.savedPages.remove(filter)
                    resource.forget()
                    if let copy = self.savedReads {
                        let at = self.now()
                        self.saves.enqueue { await copy.erase(filter, at: at) }
                    }
                }
                throw error
            }
            let page = WorkspacePage(ids: ids, confirmedAt: self.now())
            await showing.value
            self.savedPages.remove(filter)
            if let copy = self.savedReads {
                // What Home opens on the next time: the newest, each row as this launch last read it.
                let saved = ids.prefix(CloudWorkspaceListQuery.pageLimit).compactMap { self.confirmed[$0]?.document }
                self.saves.enqueue { await copy.save(saved, at: page.confirmedAt, filter: filter) }
            }
            return page
        }
    }

    /// Until the server answers, a list is what this account last saw of it on this phone. One without workspaces shows only
    /// while the server can't be reached: there may be some by now.
    private func showSaved(_ filter: ListFilter, in resource: Resource<WorkspacePage>, evenEmpty: Bool = false) async {
        guard resource.value == nil, let copy = await savedReads?.page(filter), evenEmpty || !copy.rows.isEmpty,
              valid, !Task.isCancelled, resource.value == nil else { return }
        seed(copy.rows)
        resource.retain(copy.page)
        savedPages.insert(filter)
    }

    /// The server hasn't confirmed this workspace in this launch: what the saved copy says you may do here is no answer.
    func isOnlySaved(_ key: ChatCacheKey.Workspace) -> Bool {
        confirmed[key.workspaceID]?.order == 0 && (details[key]?.value == nil || savedDetails.contains(key))
    }

    /// One page of a list, its rows confirmed, and the cursor of the next.
    private func read(_ filter: ListFilter, after cursor: String?) async throws -> (rows: [CloudWorkspaceDocument], next: String?) {
        let query = CloudWorkspaceListQuery(organizationId: owner.organizationID, archived: filter.archived,
                                            limit: CloudWorkspaceListQuery.pageLimit, cursor: cursor, mine: filter.mine)
        order += 1
        let order = order
        let reply = try await transport.workspaces(owner, query: query)
        guard valid, !Task.isCancelled else { throw CancellationError() }
        guard reply.workspaces.allSatisfy({ $0.organizationId == owner.organizationID }) else {
            throw ShellError.mismatchedOwner
        }
        let rows = isPersonal ? Array(reply.workspaces.prefix(200)) : query.workspaces(in: reply)
        for item in rows {
            let id = item.id.lowercased()
            guard let removed = revoked[id], order > removed.order else { continue }
            await accessConfirmed(owner.workspace(item.id))
            guard valid, !Task.isCancelled else { throw CancellationError() }
            // Removed again while its data reopened: the later removal stands.
            if revoked[id]?.removal == removed.removal { revoked[id] = nil }
        }
        for item in rows { confirm(item, order) }
        return (rows, isPersonal || reply.teamSharing == nil ? nil : reply.nextCursor)
    }

    /// Home and the open workspace share the newest read, even if an older request finishes last.
    @discardableResult private func confirm(_ row: CloudWorkspaceDocument, _ order: UInt64) -> CloudWorkspaceDocument {
        if let current = confirmed[row.id], current.order > order { return current.document }
        if row.archivedAt != nil || !row.access(for: owner.account.accountID).allowsExecution { writingEnded(owner.workspace(row.id)) }
        let creation = CloudWorkspaceDocument.instant(row.createdAt) ?? .distantPast
        confirmed[row.id] = Record(order: order, document: row, activity: CloudWorkspaceDocument.instant(row.activeAt) ?? creation,
                                   creation: creation)
        let key = owner.workspace(row.id)
        if case .available = details[key]?.value { details[key]?.retain(.available(row)) }
        return row
    }

    /// The server says that a workspace changed. As on the Mac, what a burst of hints names is read once: the workspace
    /// alone, or the list where more than one changed, one is gone, or its own read fails.
    func hinted(_ hint: WorkspaceHint) {
        guard valid, hint.organizationID.lowercased() == owner.organizationID.lowercased() else { return }
        hints.append(hint)
        guard hintRead == nil else { return }
        hintRead = Task { [gathering] in
            defer { hintRead = nil }
            while !hints.isEmpty {
                do { try await Task.sleep(for: gathering) } catch { return }
                let burst = hints
                hints = []
                let named = Set(burst.map { $0.workspaceID.lowercased() })
                defer { for id in named { startChanged(id) } }
                // A list on its way may have left before the change: it is waited for, then read again.
                let reading = page?.loading == true
                if !reading, named.count == 1, let only = named.first, !burst.contains(where: \.deleted), await reread(only) { continue }
                if reading { await load() }
                await openHome(refresh: true)
            }
        }
    }

    /// Finishes once every hint so far is read.
    func hintsRead() async { await hintRead?.value }

    /// Reads one workspace's document into every list that is there. False where the list has to say what became of it.
    private func reread(_ id: String) async -> Bool {
        guard valid, revoked[id] == nil else { return false }
        let key = owner.workspace(workspaceID(matching: id) ?? id)
        order += 1
        let order = order
        guard let row = try? await transport.detail(key).workspace, row.id == key.workspaceID,
              row.organizationId == owner.organizationID, valid, revoked[id] == nil else { return false }
        let newest = confirm(row, order)
        if let copy = savedReads {
            let at = now()
            saves.enqueue { await copy.save([newest], at: at) }
        }
        for (filter, list) in pages {
            // Each list shows only the archived or active ones of its ids.
            guard let page = list.value, !page.ids.contains(row.id), !filter.mine || row.creatorUserId == owner.account.accountID
            else { continue }
            list.retain(WorkspacePage(ids: page.ids + [row.id], confirmedAt: page.confirmedAt))
        }
        return true
    }

    /// Rows from the saved copy, under any row a read of this launch confirmed. A workspace whose access ended in
    /// this launch stays out.
    private func seed(_ rows: [CloudWorkspaceDocument]) {
        for row in rows where confirmed[row.id] == nil && revoked[row.id.lowercased()] == nil {
            let creation = CloudWorkspaceDocument.instant(row.createdAt) ?? .distantPast
            confirmed[row.id] = Record(order: 0, document: row, activity: CloudWorkspaceDocument.instant(row.activeAt) ?? creation,
                                       creation: creation)
        }
    }

    /// Finishes once what was read so far is saved for the next launch.
    func savesSettled() async { await saves.settled() }

    /// The server answered a workspace that showed only an earlier launch's saved copy, and gave nothing: that copy
    /// no longer stands. It leaves the screen and the saved copy, with its sessions and row where only that copy gave
    /// them. Rows and reads of this launch stay, as for any refused read.
    private func dropSaved(_ key: ChatCacheKey.Workspace) {
        savedDetails.remove(key)
        details[key]?.forget()
        let sessions = savedSessions.remove(key) != nil
        if sessions { sessionLists[key]?.forget() }
        let row = (confirmed[key.workspaceID]?.order ?? 0) == 0
        if row { confirmed[key.workspaceID] = nil }
        if let copy = savedReads {
            let at = now()
            saves.enqueue { await copy.erase(workspace: key.workspaceID, row: row, sessions: sessions, at: at) }
        }
    }

    /// The sign-in was checked after the app opened on the saved copy: what shows only that copy is read again.
    func refreshSaved() async {
        guard valid else { return }
        for filter in savedPages { await load(filter: filter) }
        // Opening a workspace reads its sessions again too.
        for key in savedDetails { await openWorkspace(key) }
        for key in savedSessions { await loadSessions(in: key) }
    }

    /// A 404 for the organization's own list: the server no longer shows it to you, or never did. Its 403s refuse
    /// one action to a member, so they don't ask.
    nonisolated static func refusesOrganization(_ error: any Error) -> Bool {
        let status = (error as? AuthHTTPError)?.status ?? (error as? CloudRefusal)?.status
        return status == 404
    }

    func backgrounded() { if backgroundSince == nil { backgroundSince = now() } }

    /// Consumes the background mark: whether the app left the foreground, and whether long enough to reread Home.
    func resumed() -> (long: Bool, any: Bool) {
        defer { backgroundSince = nil }
        guard let since = backgroundSince else { return (false, false) }
        return (now().timeIntervalSince(since) >= 60, true)
    }

    func openHome(refresh: Bool = false) async {
        await viewRestored()
        if refresh || page?.value == nil || savedPages.contains(readFilter) { await load() }
        // With nothing active, only archived workspaces may be left, which `home` has to know.
        if !isPersonal, !view.includesArchived, page?.value != nil, homeRows(activeFilter).isEmpty,
           refresh || page(archivedFilter)?.value == nil || savedPages.contains(readFilter(archivedFilter)) {
            await load(filter: archivedFilter)
        }
    }

    /// Workspaces whose changes the account stream should announce: those of the list on screen, which stays until the one
    /// Home asks for is in, plus the one open.
    func followTargets(open: ChatCacheKey.Workspace?) -> [AccountStreamTarget] {
        // Of a saved list the server may have taken some away since.
        var ids = documents(shownFilter).filter { $0.archivedAt == nil && confirmed[$0.id]?.order != 0 }.map(\.id)
        if let open, open.organizationID == owner.organizationID, !ids.contains(open.workspaceID) { ids.insert(open.workspaceID, at: 0) }
        return ids.map { AccountStreamTarget(organizationId: owner.organizationID, workspaceId: $0) }
    }

    private var covered: Set<String> = []

    func updateCoverage(_ provesLive: (String) -> Bool) {
        let current = spoken.filter(provesLive)
        if current != covered { covered = current }
    }

    func currentActivity(in workspace: ChatCacheKey.Workspace) -> [String: AccountStreamLiveState]? {
        let id = workspace.workspaceID.lowercased()
        guard owner.workspace(workspace.workspaceID) == workspace, spoken.contains(id), covered.contains(id) else { return nil }
        return live[id]
    }

    func setLive(_ snapshot: [String: [String: AccountStreamLiveState]]) {
        guard valid else { return }
        let speaksFor = Set(snapshot.keys)
        for id in spoken.subtracting(speaksFor) { left[id] = order }
        if spoken != speaksFor { spoken = speaksFor }
        let changed = snapshot.filter { live[$0.key] != $0.value }
        guard !changed.isEmpty else { return }
        live.merge(changed) { $1 }
        note { unread in
            for (id, chats) in changed { unread.observe(workspace: id, chats: chats, onScreen: onScreen == id, chat: chatOnScreen) }
        }
    }

    /// Changes what is unread and keeps it for the next launch, once what the last one kept is read.
    private func note(_ change: (inout WorkspaceUnread) -> Void) {
        var next = unread
        change(&next)
        guard next != unread else { return }
        unread = next
        guard unreadRead == nil else { return }
        saveUnread()
    }

    private func saveUnread() {
        guard let copy = savedReads else { return }
        let at = now(), kept = unread
        saves.enqueue { await copy.save(kept, at: at) }
    }

    private func readUnread(_ copy: SavedCopy) {
        unreadRead = Task { [weak self] in
            let saved: WorkspaceUnread?
            // A copy that can't be read is left as it is: this launch saves nothing over it.
            do { saved = try await copy.unread() } catch { return }
            guard let self, self.valid else { return }
            self.unreadRead = nil
            if let saved { self.unread.restore(saved, heard: self.live, onScreen: self.onScreen) }
            // Access that ended meanwhile takes the workspace out of the copy too.
            for id in self.revoked.keys { self.unread.forget(id) }
            if self.unread != saved ?? WorkspaceUnread() { self.saveUnread() }
        }
    }

    /// Finishes once what an earlier launch kept as unread is read.
    func unreadRestored() async { await unreadRead?.value }

    /// The Mac sidebar's status for a row: failures and questions, then work, then a finish nobody has seen.
    func status(of row: CloudWorkspaceDocument) -> WorkspaceAgentStatus {
        let id = row.id.lowercased(), stopped = stoppedSince(row.id)
        return .of(machineFailed: row.machineFailed, setupFailed: row.setupFailed,
                   live: (live[id] ?? [:]).values.filter { !stopped || $0 != .working }, unread: unread.contains(id))
    }

    /// Whether the machine was read as stopped after the stream last spoke for the workspace: the agent it knew at work
    /// has ended then.
    func stoppedSince(_ workspaceID: String) -> Bool {
        let id = workspaceID.lowercased()
        guard !spoken.contains(id), let record = confirmed[workspaceID], record.document.machineAtRest else { return false }
        return record.order > left[id] ?? 0
    }

    func hasDraft(_ key: ChatCacheKey) -> Bool { drafts.chatIDs(in: key.workspace.workspaceID).contains(key.chatID) }

    func hasDraft(_ row: CloudWorkspaceDocument) -> Bool { drafts.contains(row.id.lowercased()) }

    /// Opening a workspace reads its finished turns, as bringing a chat on screen does on the Mac.
    func showing(_ workspaceID: String?) {
        onScreen = workspaceID?.lowercased()
        guard let onScreen else { return }
        note { $0.read(onScreen) }
        if view.opened.first != onScreen { change { $0.open(onScreen) } }
    }

    /// The chat on screen, whose finished turns count as seen. Nil as it leaves.
    func showing(chat: ChatCacheKey?) {
        chatOnScreen = chat?.chatID
        guard let chat else { return }
        note { $0.read(chat.workspace.workspaceID.lowercased(), chat: chat.chatID) }
    }

    /// A chat leaves the screen. Another one may have taken its place already.
    func left(chat: ChatCacheKey) { if chatOnScreen == chat.chatID { chatOnScreen = nil } }

    /// How a chat of a workspace is doing: its agent's state, or a finish nobody has seen.
    func status(of chat: String, in key: ChatCacheKey.Workspace) -> WorkspaceChatStatus {
        let id = key.workspaceID.lowercased()
        switch live[id]?[chat] {
        case .waiting: return .needsYou
        case .working, .queued, .stopping: return stoppedSince(key.workspaceID) ? .idle : .working
        default: return unread.contains(id, chat: chat) ? .done : .idle
        }
    }

    var shortcutRows: [CloudWorkspaceDocument] {
        guard valid, !savedPages.contains(readFilter(shownFilter)), page(shownFilter)?.missed == false else { return [] }
        return Array(recent(in: nil, liveOnly: true).prefix(3))
    }

    var usedProjectIDs: [String] {
        confirmed.values.filter { $0.document.creatorUserId == owner.account.accountID && $0.document.archivedAt == nil }
            .sorted { $0.activity > $1.activity }.compactMap(\.document.projectId)
    }

    /// The repositories of the workspaces Search looks through, the one worked in last first.
    var usedRepositories: [String] { repositories(of: documents(shownFilter)) }

    private func repositories(of rows: [CloudWorkspaceDocument]) -> [String] {
        var seen = Set<String>()
        return rows.map(\.repository).filter { seen.insert($0.lowercased()).inserted }
    }

    /// The repositories the View menu can filter by: those of Home's workspaces, and any still chosen whose last workspace
    /// left, so it can be taken off again.
    var filterableRepositories: [String] {
        let used = repositories(of: homeRows(shownFilter)), names = Set(used.map { $0.lowercased() })
        return used + (view.repositories[owner.organizationID] ?? []).filter { !names.contains($0.lowercased()) }
    }

    /// The stream names workspaces in lowercase; reads keep the server's spelling.
    func workspaceID(matching id: String) -> String? {
        let lower = id.lowercased()
        return confirmed.keys.first { $0.lowercased() == lower } ?? details.keys.first { $0.workspaceID.lowercased() == lower }?.workspaceID
    }

    func isRevoked(_ workspaceID: String) -> Bool { revoked[workspaceID.lowercased()] != nil }

    /// Access to this workspace ended: forget everything read for it, before any later read can show it again.
    func revoke(_ workspaceID: String) {
        let id = workspaceID.lowercased()
        removals += 1
        revoked[id] = (order, removals)
        live[id] = nil
        for key in details.keys where key.workspaceID.lowercased() == id { details.removeValue(forKey: key)?.invalidate() }
        savedDetails = savedDetails.filter { $0.workspaceID.lowercased() != id }
        savedSessions = savedSessions.filter { $0.workspaceID.lowercased() != id }
        for key in sessionLists.keys where key.workspaceID.lowercased() == id { sessionLists.removeValue(forKey: key)?.invalidate() }
        for key in confirmed.keys where key.lowercased() == id { confirmed[key] = nil }
        for key in agentOptions.keys where key.workspaceID.lowercased() == id { agentOptions.removeValue(forKey: key)?.invalidate() }
        started = started.filter { $0.key.workspace.workspaceID.lowercased() != id }
        openings = openings.filter { $0.key.workspaceID.lowercased() != id }
        for (key, work) in works where key.workspaceID.lowercased() == id { work.tools.invalidate() }
        works = works.filter { $0.key.workspaceID.lowercased() != id }
        note { $0.forget(id) }
    }

    func document(_ key: ChatCacheKey.Workspace) -> CloudWorkspaceDocument? {
        guard valid, owner.workspace(key.workspaceID) == key, !isRevoked(key.workspaceID) else { return nil }
        switch details[key]?.value {
        case .available(let row):
            if savedDetails.contains(key), let current = confirmed[key.workspaceID], current.order > 0 { return current.document }
            return row
        case .unavailableInThisVersion: return nil
        case nil: return confirmed[key.workspaceID]?.document
        }
    }

    func detail(_ key: ChatCacheKey.Workspace) -> Resource<WorkspaceDetail>? { details[key] }

    func agentOptions(_ key: ChatCacheKey.Workspace) -> Resource<AgentOptionsRead>? {
        guard valid, !isRevoked(key.workspaceID) else { return nil }
        return agentOptions[key]
    }

    /// Reads what a send to this workspace may name, once per workspace; `again` reads it afresh and keeps the last
    /// answer on screen meanwhile. The server answers from its database, so this never wakes the workspace.
    func loadAgentOptions(_ key: ChatCacheKey.Workspace, again: Bool = false) async {
        guard valid, owner.workspace(key.workspaceID) == key, !isRevoked(key.workspaceID) else { return }
        let previous = agentOptions[key]
        if let previous, previous.value != nil || previous.loading, !again { return }
        let resource = Resource<AgentOptionsRead>(retaining: previous?.value)
        previous?.invalidate()
        agentOptions[key] = resource
        await resource.load { [transport] in
            guard let options = try await transport.agentOptions(key) else { return .notServed }
            return .options(options)
        }
    }

    func hasSavedSessions(in key: ChatCacheKey.Workspace) -> Bool { savedSessions.contains(key) }

    func openingDraft(_ key: ChatCacheKey.Workspace) -> OpeningDraft {
        if let draft = openings[key] { return draft }
        let draft = OpeningDraft(key, files: (savedReads?.journal as? any AttachmentJournal)?.attachments)
        openings[key] = draft
        return draft
    }

    private func restoreOpening(_ key: ChatCacheKey.Workspace, into resource: Resource<WorkspaceDetail>) async {
        guard let savedReads, resource.value == nil else { return }
        async let detail = savedReads.detail(key.workspaceID)
        async let sessions = savedReads.sessions(key.workspaceID)
        await openingDraft(key).restore()
        let (saved, list) = await (detail, sessions)
        guard let saved, valid, !Task.isCancelled, details[key] === resource, resource.value == nil else { return }
        resource.retain(saved)
        savedDetails.insert(key)
        if let list, sessionLists[key] == nil {
            sessionLists[key] = Resource(retaining: list)
            savedSessions.insert(key)
        }
    }

    func openWorkspace(_ key: ChatCacheKey.Workspace) async {
        guard valid, owner.workspace(key.workspaceID) == key, !isRevoked(key.workspaceID) else { return }
        let resource = details[key] ?? Resource()
        details[key] = resource
        if resource.value == nil || savedDetails.contains(key) {
            await resource.load { [transport] in
                await self.restoreOpening(key, into: resource)
                try Task.checkCancellation()
                let detail: WorkspaceDetail
                do {
                    self.order += 1
                    let order = self.order
                    let row = try await transport.detail(key).workspace
                    guard row.id == key.workspaceID, row.organizationId == key.organizationID else {
                        throw ShellError.mismatchedOwner
                    }
                    guard self.valid, !Task.isCancelled, self.details[key] === resource else { throw CancellationError() }
                    detail = row.access(for: key.account.accountID) == .unavailableInThisVersion
                        ? .unavailableInThisVersion : .available(self.confirm(row, order))
                } catch let refusal as CloudRefusal where refusal.status == 409 && refusal.code == "team_ownership_required" {
                    detail = .unavailableInThisVersion
                } catch {
                    if !Task.isCancelled, self.savedDetails.contains(key), endsSavedCopy(error) { self.dropSaved(key) }
                    throw error
                }
                try Task.checkCancellation()
                self.savedDetails.remove(key)
                if let copy = self.savedReads {
                    let at = self.now()
                    self.saves.enqueue { await copy.save(detail, of: key.workspaceID, at: at) }
                }
                return detail
            }
        }
        guard resource.value != nil else { return }
        if Task.isCancelled {
            // Showing the saved chat cancels its workspace route. Finish the refresh only if that workspace
            // is still visible and the chat's own read hasn't already refreshed the list.
            guard onScreen == key.workspaceID.lowercased(), savedSessions.contains(key), sessionLists[key]?.ended == 0 else { return }
            await Task { await loadSessions(in: key) }.value
        } else {
            await loadSessions(in: key)
        }
    }

    func loadRepositories(forEntry: Bool = false) async {
        guard valid else { return }
        await repositories.load { [owner, transport] in
            do {
                let listing = try await transport.repositories(owner)
                self.repositoryAuthorizationExpired = false
                return .listing(listing)
            } catch is CancellationError where forEntry {
                // A cancelled read leaves the prior list visible. It cannot settle a new link.
                throw CloudReadFailure.transient
            } catch let refusal as CloudRefusal where refusal.status == 409 {
                switch refusal.code {
                case "github_authorization_expired":
                    self.repositoryAuthorizationExpired = true
                    throw refusal
                case "cloud_computer_build_required", "cloud_computer_rebuild_required": return .rebuildRequired
                case "cloud_computer_preparing": return .preparing
                default: throw refusal
                }
            }
        }
    }

    func submit(_ intent: CloudCreateIntent, beforePost: @Sendable () throws -> Void = {}) async throws -> CloudWorkspaceCreateReply {
        guard valid, intent.request?.organizationId == owner.organizationID else { throw ShellError.mismatchedOwner }
        let reply = try await transport.createWorkspace(owner, intent: intent, beforePost: beforePost)
        guard let request = intent.request, reply.workspace.creatorUserId == owner.account.accountID else {
            throw ShellError.mismatchedOwner
        }
        try validate(reply.workspace, for: request)
        return reply
    }

    func registerCreated(_ chat: ChatCacheKey) -> Bool {
        guard canStartSession(in: chat.workspace), !isClosed(chat),
              sessions(in: chat.workspace)?.value?.chatDeletions.contains(chat.chatID) != true else { return false }
        if session(chat) == nil, started[chat] == nil { started[chat] = .empty }
        return true
    }

    /// Creates a cloud workspace and keeps its document, so it opens before Home's next read lists it.
    func create(_ request: CloudWorkspaceCreateRequest, key: String) async throws -> CloudWorkspaceDocument {
        guard valid, request.organizationId == owner.organizationID else { throw ShellError.mismatchedOwner }
        let reply = try await transport.createWorkspace(owner, request, key: key)
        guard valid else { throw CancellationError() }
        let row = reply.workspace
        try validate(row, for: request)
        order += 1
        let creation = CloudWorkspaceDocument.instant(row.createdAt) ?? now()
        confirmed[row.id] = Record(order: order, document: row,
                                   activity: CloudWorkspaceDocument.instant(row.activeAt) ?? creation, creation: creation)
        return row
    }

    private func validate(_ row: CloudWorkspaceDocument, for request: CloudWorkspaceCreateRequest) throws {
        guard valid, row.organizationId == owner.organizationID, !row.id.isEmpty else { throw ShellError.mismatchedOwner }
        if let expected = request.projectId, let actual = row.projectId, expected != actual {
            throw ShellError.mismatchedOwner
        }
        if let head = request.sourceBranch {
            guard row.repository.caseInsensitiveCompare(request.repository) == .orderedSame,
                  row.creatorUserId == owner.account.accountID, row.branch == head, row.baseBranch == request.baseBranch,
                  row.sourceExisting != false, (row.repositories?.count ?? 1) == 1 else { throw ShellError.mismatchedOwner }
        }
    }

    /// The agents a new workspace will offer, read from the most recently active workspace you created here that you can
    /// send in, listed or opened: both lists come from your own agent logins. The new workspace's own list decides once
    /// it exists.
    var agentSource: ChatCacheKey.Workspace? {
        let account = owner.account.accountID
        func yours(_ row: CloudWorkspaceDocument) -> Bool {
            row.archivedAt == nil && row.creatorUserId == account && row.access(for: account).allowsExecution
                && (row.state != .known(.failed) || !abandonedStart(row.id))
        }
        let listed = confirmed.values.filter { yours($0.document) }.max { $0.activity < $1.activity }?.document
        let opened = details.keys.sorted { $0.workspaceID < $1.workspaceID }.compactMap(document)
        return (listed ?? opened.first(where: yours)).map { owner.workspace($0.id) }
    }

    func sessions(in workspace: ChatCacheKey.Workspace) -> Resource<CloudChatListResult>? {
        sessionLists[workspace]
    }

    /// History confirmed that this chat is gone. Keep its deletion across a list read already on its way.
    func chatMissing(_ chat: ChatCacheKey) {
        guard valid, let resource = sessionLists[chat.workspace], let list = resource.value,
              list.chats.contains(where: { $0.id == chat.chatID }) else { return }
        let updated = list.deleting(chat.chatID)
        resource.retain(updated)
        keep(updated, in: chat.workspace, removed: [chat.chatID])
    }

    private func keep(_ list: CloudChatListResult, in workspace: ChatCacheKey.Workspace, removed: Set<String>) {
        if let copy = savedReads {
            let at = now()
            saves.enqueue { await copy.save(list, of: workspace.workspaceID, at: at) }
        }
        if !removed.isEmpty {
            started = started.filter { $0.key.workspace != workspace || !removed.contains($0.key.chatID) }
            chatsDeleted(workspace, removed, list)
        }
    }

    /// `fresh` waits out a read already on its way and starts another, for a change made after that one left.
    func loadSessions(in key: ChatCacheKey.Workspace, fresh: Bool = false) async {
        // Add a chat can preload this list before its workspace has ever been opened.
        await openingDraft(key).restore()
        guard details[key]?.value != nil || document(key) != nil else { return }
        let resource = sessionLists[key] ?? Resource()
        sessionLists[key] = resource
        let fetch: @MainActor () async throws -> CloudChatListResult = { [transport] in
            let reply: CloudHistoryReply<CloudChatListResult>, under = self.edits
            do {
                reply = try await transport.sessions(key)
                if let workspace = reply.workspace,
                   workspace.id != key.workspaceID || workspace.organizationId != key.organizationID {
                    throw ShellError.mismatchedOwner
                }
            } catch {
                if resource.value == nil, showsSavedCopy(error), let saved = await self.savedReads?.sessions(key.workspaceID),
                   self.valid, !Task.isCancelled, resource.value == nil, !self.isRevoked(key.workspaceID) {
                    resource.retain(saved)
                    self.savedSessions.insert(key)
                } else if self.valid, self.savedSessions.contains(key), endsSavedCopy(error) {
                    // The server answered and gave no sessions: the copy an earlier launch saved no longer stands.
                    self.savedSessions.remove(key)
                    resource.forget()
                    if let copy = self.savedReads {
                        let at = self.now()
                        self.saves.enqueue { await copy.eraseSessions(of: key.workspaceID, at: at) }
                    }
                }
                throw error
            }
            try Task.checkCancellation()
            // A workspace made without a prompt has no server chat or draft yet.
            if reply.result.chats.isEmpty, let copy = self.savedReads {
                let notice = try await copy.startNotice(key.workspaceID)
                guard self.valid, !Task.isCancelled, !self.isRevoked(key.workspaceID) else { throw CancellationError() }
                self.emptyStarts[key] = notice?.firstID == nil ? notice?.chatID : nil
            } else { self.emptyStarts[key] = nil }
            let known = self.savedSessions.remove(key) == nil ? resource.value?.chatDeletions : nil
            let result = reply.result.following(resource.value)
            self.keep(result, in: key, removed: Set(result.chatDeletions).subtracting(known ?? []))
            for chat in result.chats where chat.isClosed {
                self.chatEnded(ChatCacheKey(workspace: key, chatID: chat.id))
            }
            // A change that was on its way while this read was may not be in it, and the list here shows it already.
            let since = self.edits.filter { one in !under.contains { $0.id == one.id } }
            return (under + since).reduce(result) { list, one in
                one.chat.workspace == key ? list.applying(one.edit, to: one.chat.chatID, at: nil) : list
            }
        }
        if fresh { await resource.reload(fetch) } else { await resource.load(fetch) }
        if let list = resource.value, !started.isEmpty {
            let known = Set(list.chats.map(\.id) + list.chatDeletions)
            started = started.filter { $0.key.workspace != key || !known.contains($0.key.chatID) }
        }
    }

    /// The chats of a workspace that the server lists, the one something happened in last first.
    func chats(in key: ChatCacheKey.Workspace, closed: Bool = false) -> [WorkspaceChat] {
        sessions(in: key)?.value?.chats(closed: closed) ?? []
    }

    func isClosed(_ key: ChatCacheKey) -> Bool { session(key)?.isClosed == true }

    /// An earlier launch's saved copy can show a plan while the workspace and chat rights are still unknown.
    func hasConfirmedSession(_ key: ChatCacheKey) -> Bool {
        !savedDetails.contains(key.workspace) && !savedSessions.contains(key.workspace) &&
            (session(key) != nil || isStarted(key))
    }

    /// Renames, closes or reopens a chat. The lists show it at once, and take it back when the server refuses.
    /// `patience`: how long to ask again while the server says that the chat's agent still works.
    func edit(_ key: ChatCacheKey, _ edit: CloudChatEdit, patience: Duration = .zero, pause: Duration = .milliseconds(700),
              automatic: Bool = false) async throws {
        // If a person renames a chat while its fallback is being saved, their change must reach the server last.
        if case .rename = edit, let pending = naming[key] { _ = await pending.result }
        guard valid, !isRevoked(key.workspace.workspaceID), let list = sessionLists[key.workspace] else { throw ShellError.mismatchedOwner }
        if case .suggestTitle = edit {
            // Even when applied is false, the response carries the name that won.
            let reply = try await transport.editChat(key, edit)
            guard valid, sessionLists[key.workspace] === list, let shown = list.value,
                  let current = session(key), current.chat.title == nil,
                  let title = reply.title, !title.isEmpty else { return }
            let named = shown.applying(.rename(title), to: key.chatID, at: now())
            list.retain(named)
            keep(named, in: key.workspace, removed: [])
            return
        }
        let before = session(key), id = UUID()
        edits.append((id, key, edit))
        if let shown = list.value { list.retain(shown.applying(edit, to: key.chatID, at: nil)) }
        let clock = ContinuousClock(), end = clock.now + patience
        do {
            while true {
                do {
                    let reply: CloudChatEditReply.Chat
                    if automatic {
                        let request = Task { [transport] in try await transport.editChat(key, edit) }
                        naming[key] = request
                        defer { naming[key] = nil }
                        reply = try await request.value
                    } else {
                        reply = try await transport.editChat(key, edit)
                    }
                    if case .closed(true) = edit {
                        if let time = reply.closedAt, let shown = list.value {
                            list.retain(shown.applying(edit, to: key.chatID, at: Date(timeIntervalSince1970: Double(time) / 1000)))
                        }
                        chatEnded(key)
                    }
                    break
                } catch let refusal as CloudRefusal where refusal.code == "session_busy" && clock.now < end {
                    try await Task.sleep(for: pause)
                }
            }
        } catch {
            edits.removeAll { $0.id == id }
            // The next list may not come either, so what stood here goes back first.
            if let before, let shown = list.value { list.retain(shown.restoring(before)) }
            await loadSessions(in: key.workspace, fresh: true)
            throw error
        }
        edits.removeAll { $0.id == id }
        // The account stream says nothing of it, and a list that was on its way may not have it yet.
        await loadSessions(in: key.workspace, fresh: true)
    }

    /// A part of a chat's history, for a copy of the whole chat.
    func history(_ key: ChatCacheKey, _ request: CloudHistoryRequest) async throws -> TranscriptRange {
        guard valid, !isRevoked(key.workspace.workspaceID) else { throw ShellError.mismatchedOwner }
        let reply = try await transport.range(key, request: request)
        if let workspace = reply.workspace,
           workspace.id != key.workspace.workspaceID || workspace.organizationId != key.workspace.organizationID {
            throw ShellError.mismatchedOwner
        }
        return reply.result
    }

    /// Everything a session shows beside the chat, kept while the app runs.
    func work(_ key: ChatCacheKey.Workspace) -> WorkspaceWork {
        if let work = works[key] { return work }
        let work = WorkspaceWork(workspace: key, transport: transport, now: now, saved: savedReads, saves: saves,
                                 document: { [weak self] in self?.document(key) },
                                 mayReadGit: { [weak self] in
                                     guard let self else { return false }
                                     return mayReadGit?(key) ?? canStartSession(in: key)
                                 },
                                 ask: { [weak self] op, params in
                                     guard let self else { throw CancellationError() }
                                     return try await self.ask(key, op, params)
                                 })
        works[key] = work
        return work
    }

    /// Reads a workspace's document again, as after a change made here.
    func refresh(_ key: ChatCacheKey.Workspace) async { _ = await reread(key.workspaceID.lowercased()) }

    /// A retained row cannot authorize copying a prompt into a session after a denied read.
    func creationDetail(_ key: ChatCacheKey.Workspace) async -> CloudWorkspaceDocument? {
        guard owner.workspace(key.workspaceID) == key, await reread(key.workspaceID.lowercased()) else { return nil }
        return document(key)
    }

    /// Archives a workspace. Its row leaves the active list at once.
    func archive(_ key: ChatCacheKey.Workspace) async throws {
        order += 1
        let order = order
        let row = try await transport.archiveWorkspace(key, idempotencyKey: uuid().uuidString.lowercased())
        guard valid, !isRevoked(key.workspaceID) else { return }
        confirm(row, order)
    }

    /// Starts a workspace that sleeps or failed, and says when its computer runs. False when that took too long or failed.
    func start(_ key: ChatCacheKey.Workspace, patience: Duration = .seconds(90), pause: Duration = .seconds(1)) async throws -> Bool {
        let work = work(key)
        guard !work.starting else { return false }
        work.starting = true
        var runs = false
        defer {
            work.starting = false
            work.failedStart = runs ? nil : document(key)?.updatedAt
        }
        func note(_ row: CloudWorkspaceDocument) {
            guard valid, !isRevoked(key.workspaceID) else { return }
            order += 1
            confirm(row, order)
        }
        let clock = ContinuousClock(), end = clock.now + patience
        var asked: String?
        while clock.now < end {
            // One on its way to sleep takes no start until it sleeps.
            if asked == nil, document(key)?.state != .known(.stopping) {
                let failed = document(key)?.state == .known(.failed)
                let row = try await (failed ? transport.recoverWorkspace(key) : transport.startWorkspace(key)).workspace
                note(row)
                asked = row.updatedAt
            }
            let row = document(key)
            switch row?.state {
            case .known(.running):
                runs = true
                return true
            case .known(.failed): return false
            // It began to start and sleeps again.
            case .known(.stopped) where row?.updatedAt ?? "" > asked ?? "": return false
            default: break
            }
            try await Task.sleep(for: pause)
            if let row = try? await transport.detail(key).workspace, row.id == key.workspaceID { note(row) }
        }
        return false
    }

    /// The people of the organization, for a name in a workspace's details.
    func memberName(_ id: String, displayOnly: Bool = false) async -> String? {
        if members == nil { members = try? await transport.members(owner) }
        let member = members?.first { $0.id == id }
        return displayOnly ? member?.displayName : member?.name
    }

    func sentMessages(_ key: ChatCacheKey) async throws -> [CloudSentMessage] { try await transport.sentMessages(key) }

    /// What the repository's own settings add to the tasks its buttons give the agent. Unread, they add nothing.
    func prompts(for repository: String) async -> RepositoryPrompts {
        if let known = repositoryPrompts[repository] { return known }
        guard let read = try? await transport.repositoryPrompts(owner, repository: repository) else { return RepositoryPrompts() }
        repositoryPrompts[repository] = read
        return read
    }

    /// You can send in this workspace, so a new session can start here.
    func canStartSession(in key: ChatCacheKey.Workspace) -> Bool {
        guard let row = document(key) else { return false }
        return row.archivedAt == nil && row.access(for: key.account.accountID).allowsExecution
    }

    /// A new session in this workspace, under a new id. The server creates it with its first message, as on the Mac. One
    /// started earlier whose words were never sent opens again instead, as no list names it, but not from itself.
    /// `fresh`: never that one, because the new one takes something along.
    func startSession(in key: ChatCacheKey.Workspace, from current: String? = nil, fresh: Bool = false, reserved: UUID? = nil) -> ChatCacheKey? {
        guard canStartSession(in: key) else { return nil }
        var chat = ChatCacheKey(workspace: key, chatID: (reserved ?? uuid()).uuidString.lowercased())
        if !fresh, let list = sessions(in: key)?.value,
           let left = drafts.unlisted(in: key.workspaceID, listed: Set(list.chats.map(\.id) + [current].compactMap(\.self))) {
            let earlier = ChatCacheKey(workspace: key, chatID: left)
            // A deleted session takes no more messages: what you wrote there goes on in the new one.
            if list.chatDeletions.contains(left) { drafts.move(from: earlier, to: chat) } else { chat = earlier }
        } else if !fresh, current == nil, !hasSavedSessions(in: key),
                  let list = sessions(in: key)?.value, list.chats.isEmpty,
                  let id = emptyStarts[key], UUID(uuidString: id) != nil, !list.chatDeletions.contains(id) {
            chat = ChatCacheKey(workspace: key, chatID: id)
        }
        if started[chat] == nil { started[chat] = .empty }
        return chat
    }

    /// A continued pull keeps its own unlisted session across interrupted handoffs.
    func pullSession(in workspace: ChatCacheKey.Workspace, reserved: String?) -> ChatCacheKey? {
        guard let reserved else { return startSession(in: workspace, fresh: true) }
        guard canStartSession(in: workspace), !reserved.isEmpty,
              sessions(in: workspace)?.value?.chatDeletions.contains(reserved) != true else { return nil }
        let chat = ChatCacheKey(workspace: workspace, chatID: reserved)
        if started[chat] == nil { started[chat] = .empty }
        return chat
    }

    /// An opening draft can belong to a local chat that has never sent a message.
    func resumeOpening(_ chat: ChatCacheKey) {
        guard canStartSession(in: chat.workspace), !hasSavedSessions(in: chat.workspace),
              let list = sessions(in: chat.workspace)?.value, !list.chatDeletions.contains(chat.chatID),
              session(chat) == nil, started[chat] == nil else { return }
        started[chat] = .empty
    }

    /// Saving a restored queue also registers its chat. A receipt can arrive before the chat list catches up.
    func savedQueue(_ sender: ChatSender) {
        let chat = sender.key, queue = sender.queue
        guard session(chat) == nil, sessions(in: chat.workspace)?.value?.chatDeletions.contains(chat.chatID) != true,
              started[chat] != .accepted else { return }
        if sender.newest != nil || !queue.unsettled.isEmpty {
            started[chat] = .accepted
        } else if !queue.entries.isEmpty {
            started[chat] = .waiting
        } else if started[chat] == .waiting {
            started[chat] = .empty
        }
    }

    /// The server only lists a new chat after its first post.
    func waitingChats(in key: ChatCacheKey.Workspace) -> [String] {
        guard let list = sessions(in: key)?.value else { return [] }
        let known = Set(list.chats.map(\.id) + list.chatDeletions)
        return started.compactMap { chat, state in
            chat.workspace == key && state != .empty && !known.contains(chat.chatID) ? chat.chatID : nil
        }.sorted()
    }

    func isStarted(_ key: ChatCacheKey) -> Bool {
        document(key.workspace) != nil && started[key] != nil && sessions(in: key.workspace)?.value?.chatDeletions.contains(key.chatID) != true
    }

    func session(_ key: ChatCacheKey) -> CloudChatSummary? {
        guard !isRevoked(key.workspace.workspaceID),
              details[key.workspace]?.value != nil || document(key.workspace) != nil else { return nil }
        return sessionLists[key.workspace]?.value?.chats.first { $0.id == key.chatID }
    }

    func invalidate() {
        valid = false
        for page in pages.values { page.invalidate() }
        for list in sessionLists.values { list.invalidate() }
        repositories.invalidate()
        starts.invalidate()
        for detail in details.values { detail.invalidate() }
        details.removeAll()
        for options in agentOptions.values { options.invalidate() }
        agentOptions.removeAll()
        pages.removeAll()
        savedPages.removeAll()
        savedDetails.removeAll()
        savedSessions.removeAll()
        confirmed.removeAll()
        sessionLists.removeAll()
        started.removeAll()
        openings.removeAll()
        for work in works.values { work.tools.invalidate() }
        works.removeAll()
        edits.removeAll()
        live.removeAll()
        unread = WorkspaceUnread()
    }
}

/// A workspace's agent options, or a server that doesn't offer them yet.
nonisolated enum AgentOptionsRead: Sendable, Equatable {
    case options(CloudAgentOptions)
    case notServed
}

/// The account's View menu on this iPhone: read once from the account's store, shared by every organization's lists,
/// and saved in the order it changes.
@MainActor final class ViewPreferences {
    private let journal: any PreferenceJournal
    private let account: ChatCacheKey.Account
    private(set) var current: WorkspaceView?
    private var reading: Task<WorkspaceView?, Never>?
    private var saving: Task<Void, Never>?
    /// Changes made while the saved copy is still being read. They land on it once it's read, so the choices saved
    /// earlier stay.
    private var early: [(inout WorkspaceView) -> Void] = []

    init(journal: any PreferenceJournal, account: ChatCacheKey.Account) {
        self.journal = journal
        self.account = account
    }

    func read() async -> WorkspaceView {
        if let current { return current }
        let task = reading ?? Task { [journal, account] () -> WorkspaceView? in
            do {
                let data = try await journal.preference(WorkspaceView.preferenceName, account: account)
                return WorkspaceView.decoded(data) ?? WorkspaceView()
            } catch {
                return nil
            }
        }
        reading = task
        let saved = await task.value
        // Unreadable for now: the next store or change reads again.
        if saved == nil, reading == task { reading = nil }
        // A change saved while the copy was read wins.
        if current == nil, let saved { current = saved }
        guard let base = current else {
            // Nothing to put the changes on: they wait for a read that works, so the defaults never replace the
            // saved copy, and show on the defaults meanwhile.
            var shown = WorkspaceView()
            for edit in early { edit(&shown) }
            return shown
        }
        if !early.isEmpty {
            var next = base
            for edit in early { edit(&next) }
            early = []
            save(next)
        }
        return current ?? base
    }

    /// One View menu change, on the saved copy once it is read.
    func change(_ edit: @escaping (inout WorkspaceView) -> Void) {
        guard var next = current else {
            // The store that made it reads the copy, again if it couldn't be read before.
            early.append(edit)
            return
        }
        edit(&next)
        if next != current { save(next) }
    }

    /// Finishes once every change asked for so far is saved.
    func settled() async { await saving?.value }

    func save(_ view: WorkspaceView) {
        current = view
        let previous = saving, journal = journal, account = account
        let data = try? JSONEncoder().encode(view)
        saving = Task {
            await previous?.value
            try? await journal.save(preference: data, named: WorkspaceView.preferenceName, account: account)
        }
    }
}
