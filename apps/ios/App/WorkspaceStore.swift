import Foundation
import Observation
import ZerosCore

nonisolated struct ListFilter: Hashable {
    var archived: CloudWorkspaceListQuery.Archived = .exclude
    var mine = false
}

struct RepositoryGroup {
    let repository: String
    let rows: [CloudWorkspaceDocument]
}

nonisolated struct WorkspacePage: Sendable {
    let ids: [String]
    let nextCursor: String?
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
    private var sessionLists: [ChatCacheKey.Workspace: Resource<CloudChatListResult>] = [:]
    private var details: [ChatCacheKey.Workspace: Resource<WorkspaceDetail>] = [:]
    let repositories = Resource<RepositoryAvailability>()
    private var branchLists: [String: Resource<[CloudSourceBranches.Branch]>] = [:]
    private var appending: Set<ListFilter> = []
    let isPersonal: Bool
    var sort = WorkspaceSort.activity
    private var valid = true
    private var backgroundSince: Date?
    var filter = ListFilter()
    /// live-v1 turn states of followed workspaces' chats that are not idle, by workspace then chat.
    private(set) var live: [String: [String: AccountStreamLiveState]] = [:]
    private var agentOptions: [ChatCacheKey.Workspace: Resource<AgentOptionsRead>] = [:]
    /// Workspaces whose access ended, by lowercase id, with the read order at removal. Only a list read sent after
    /// that can name one again.
    private var revoked: [String: (order: UInt64, removal: UInt64)] = [:]
    private var removals: UInt64 = 0
    /// Saves that access to a removed workspace was confirmed again, before its row shows.
    @ObservationIgnored var accessConfirmed: @MainActor (ChatCacheKey.Workspace) async -> Void = { _ in }
    private var unread = WorkspaceUnread()
    private var onScreen: String?
    /// Sessions started on this phone: their first message creates them. Kept after the server lists them, until the
    /// workspace is revoked or the account's stores are reset.
    private var started: Set<ChatCacheKey> = []
    var readFilter: ListFilter { readFilter(filter) }
    var page: Resource<WorkspacePage>? { pages[readFilter] }
    var documents: [CloudWorkspaceDocument] { documents(filter) }
    /// What Home and its lists read: archived workspaces join them while the View menu shows them.
    var activeFilter: ListFilter { ListFilter(archived: view.showArchived ? .include : .exclude, mine: filter.mine) }
    var archivedFilter: ListFilter { ListFilter(archived: .only, mine: filter.mine) }
    /// The View menu's choices. `change` saves them for the account.
    private(set) var view = WorkspaceView()
    /// The organization's list was refused as if it didn't exist, as the server answers once your access ends.
    @ObservationIgnored var accessRefused: (@MainActor () -> Void)?
    private let views: ViewPreferences?
    /// What this organization's reads last answered, kept for the next launch. Nil keeps nothing.
    private let savedReads: SavedCopy?
    @ObservationIgnored private let saves = SerialSaves()
    /// Lists and workspaces showing only what an earlier launch saved: opening them reads them again.
    private var savedPages: Set<ListFilter> = []
    private var savedDetails: Set<ChatCacheKey.Workspace> = []
    private var savedSessions: Set<ChatCacheKey.Workspace> = []
    /// The account's saved View menu, read before Home's first read so that read asks for what it shows.
    @ObservationIgnored private var viewRead: Task<Void, Never>?
    /// Known once the archived list (or a personal organization's single list) has loaded.
    var archivedCount: Int? { page(archivedFilter)?.value == nil ? nil : documents(archivedFilter).count }
    /// The archived list has more pages than were read, so its count is only where it starts.
    var archivedCountIsPartial: Bool { page(archivedFilter)?.value?.nextCursor != nil }
    /// The archived list's read failed with nothing read before it: whether any are archived is unknown, so Home with
    /// nothing active can't say there are none.
    var archivedUnreadable: Bool { archivedCount == nil && page(archivedFilter)?.failed == true }

    /// Personal organizations read one list of the latest 200, archived included, and filter it here.
    func readFilter(_ filter: ListFilter) -> ListFilter { isPersonal ? ListFilter() : filter }
    func page(_ filter: ListFilter) -> Resource<WorkspacePage>? { pages[readFilter(filter)] }

    func documents(_ filter: ListFilter) -> [CloudWorkspaceDocument] {
        // Rows are shared by every list's pages, so a later read of one list can archive or restore a row another
        // list's page still names: each list keeps only what it asks for.
        let rows = (pages[readFilter(filter)]?.value?.ids ?? []).filter { revoked[$0.lowercased()] == nil }.compactMap { confirmed[$0] }.filter {
            filter.archived == .include || ($0.document.archivedAt != nil) == (filter.archived == .only)
        }
        let time: KeyPath<Record, Date> = sort == .activity ? \.activity : \.creation
        return rows.sorted { left, right in
            let a = left[keyPath: time], b = right[keyPath: time]
            return a == b ? left.document.id < right.document.id : a > b
        }.map(\.document)
    }

    init(owner: OrganizationKey, transport: any ShellTransport, isPersonal: Bool = false, now: @escaping () -> Date,
         uuid: @escaping () -> UUID = UUID.init, views: ViewPreferences? = nil, saved: (any SavedReadJournal)? = nil) {
        self.isPersonal = isPersonal
        self.owner = owner
        self.transport = transport
        self.now = now
        self.uuid = uuid
        self.views = views
        savedReads = saved.map { SavedCopy(journal: $0, owner: owner) }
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
        filter.archived = next.showArchived ? .include : .exclude
    }

    /// Finishes once the account's saved View menu is applied.
    func viewRestored() async { await viewRead?.value }

    /// A smart list's rows on Home: archived workspaces join All agents while they're shown, never a status.
    func rows(in list: WorkspaceSmartList) -> [CloudWorkspaceDocument] {
        documents(activeFilter).filter { row in
            list == .all || (row.archivedAt == nil && list.includes(status(of: row)))
        }
    }

    func load(next: Bool = false, filter requested: ListFilter? = nil) async {
        guard valid, !Task.isCancelled else { return }
        let filter = readFilter(requested ?? self.filter)
        var current = pages[filter] ?? Resource()
        if !next && appending.contains(filter) {
            let previous = current
            current = Resource(retaining: previous.value)
            previous.invalidate()
            appending.remove(filter)
        }
        let resource = current
        pages[filter] = resource
        let prior = next ? resource.value : nil
        if next && prior?.nextCursor == nil { return }
        let query = CloudWorkspaceListQuery(organizationId: owner.organizationID, archived: filter.archived,
                                            cursor: prior?.nextCursor, mine: filter.mine)
        if next && !resource.loading { appending.insert(filter) }
        await resource.load {
            defer { if self.pages[filter] === resource { self.appending.remove(filter) } }
            self.order += 1
            let order = self.order
            let reply: CloudWorkspaceListResponse
            do { reply = try await self.transport.workspaces(self.owner, query: query) }
            catch {
                if self.valid, Self.refusesOrganization(error) { self.accessRefused?() }
                // Nothing to show and no server: the list opens on what an earlier launch saved, and says how old.
                if prior == nil, resource.value == nil, showsSavedCopy(error), let copy = await self.savedReads?.page(filter),
                   self.valid, !Task.isCancelled, resource.value == nil {
                    self.seed(copy.rows)
                    resource.retain(copy.page)
                    self.savedPages.insert(filter)
                } else if prior == nil, self.valid, self.savedPages.contains(filter), endsSavedCopy(error) {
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
            guard self.valid, !Task.isCancelled else { throw CancellationError() }
            guard reply.workspaces.allSatisfy({ $0.organizationId == self.owner.organizationID }) else {
                throw ShellError.mismatchedOwner
            }
            var ids = prior?.ids ?? []
            var seen = Set(ids)
            let rows = self.isPersonal ? Array(reply.workspaces.prefix(200)) : query.workspaces(in: reply)
            for item in rows {
                let id = item.id.lowercased()
                guard let removed = self.revoked[id], order > removed.order else { continue }
                await self.accessConfirmed(self.owner.workspace(item.id))
                guard self.valid, !Task.isCancelled else { throw CancellationError() }
                // Removed again while its data reopened: the later removal stands.
                if self.revoked[id]?.removal == removed.removal { self.revoked[id] = nil }
            }
            for item in rows {
                if seen.insert(item.id).inserted { ids.append(item.id) }
                if self.confirmed[item.id].map({ $0.order <= order }) ?? true {
                    let creation = CloudWorkspaceDocument.instant(item.createdAt) ?? .distantPast
                    self.confirmed[item.id] = Record(order: order, document: item,
                                                     activity: CloudWorkspaceDocument.instant(item.activeAt) ?? creation,
                                                     creation: creation)
                }
            }
            // A next page that names its own cursor again ends the list: the list's end asks for the next page each
            // time a read lands, and would read that page over and over.
            let repeated = prior != nil && reply.nextCursor == query.cursor
            let page = WorkspacePage(ids: ids,
                                     nextCursor: self.isPersonal || reply.teamSharing == nil || repeated ? nil : reply.nextCursor,
                                     confirmedAt: self.now())
            self.savedPages.remove(filter)
            // Only a first page is kept: it is what the list opens on, each row as this launch last read it.
            if prior == nil, let copy = self.savedReads {
                let saved = rows.compactMap { self.confirmed[$0.id]?.document }
                self.saves.enqueue { await copy.save(page, rows: saved, filter: filter) }
            }
            return page
        }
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
        // Home's Archived row says how many there are; a personal organization's one list already holds them.
        if !isPersonal, refresh || page(archivedFilter)?.value == nil || savedPages.contains(readFilter(archivedFilter)) {
            await load(filter: archivedFilter)
        }
    }

    /// Workspaces whose changes the account stream should announce: what Home shows, plus the one open.
    func followTargets(open: ChatCacheKey.Workspace?) -> [AccountStreamTarget] {
        var ids = documents.filter { $0.archivedAt == nil }.map(\.id)
        if let open, open.organizationID == owner.organizationID, !ids.contains(open.workspaceID) { ids.insert(open.workspaceID, at: 0) }
        return ids.map { AccountStreamTarget(organizationId: owner.organizationID, workspaceId: $0) }
    }

    func setLive(_ snapshot: [String: [String: AccountStreamLiveState]]) {
        guard valid, live != snapshot else { return }
        let ids = Set(live.keys).union(snapshot.keys)
        live = snapshot
        for id in ids {
            unread.observe(workspace: id, working: snapshot[id]?.values.contains(.working) == true, onScreen: onScreen == id)
        }
    }

    /// The Mac sidebar's status for a row: failures and questions, then work, then a finish nobody has seen.
    func status(of row: CloudWorkspaceDocument) -> WorkspaceAgentStatus {
        let id = row.id.lowercased()
        return .of(machineFailed: row.machineFailed, setupFailed: row.setupFailed,
                   live: live[id].map { Array($0.values) } ?? [], unread: unread.contains(id))
    }

    /// Opening a workspace reads its finished turns, as bringing a chat on screen does on the Mac.
    func showing(_ workspaceID: String?) {
        onScreen = workspaceID?.lowercased()
        if let onScreen { unread.read(onScreen) }
    }

    /// Home's rows by repository, in the order their newest row appears.
    func repositoryGroups() -> [RepositoryGroup] {
        var order: [String] = [], groups: [String: [CloudWorkspaceDocument]] = [:]
        for row in documents(activeFilter) {
            if groups[row.repository] == nil { order.append(row.repository) }
            groups[row.repository, default: []].append(row)
        }
        return order.map { RepositoryGroup(repository: $0, rows: groups[$0] ?? []) }
    }

    func openList(_ list: HomeList) async {
        if case .archived = list, page(archivedFilter)?.value == nil { await load(filter: archivedFilter) }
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
        started = started.filter { $0.workspace.workspaceID.lowercased() != id }
        unread.forget(id)
    }

    func document(_ key: ChatCacheKey.Workspace) -> CloudWorkspaceDocument? {
        guard valid, owner.workspace(key.workspaceID) == key, !isRevoked(key.workspaceID) else { return nil }
        switch details[key]?.value {
        case .available(let row): return row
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

    func openWorkspace(_ key: ChatCacheKey.Workspace) async {
        guard valid, owner.workspace(key.workspaceID) == key, !isRevoked(key.workspaceID) else { return }
        let resource = details[key] ?? Resource()
        details[key] = resource
        if resource.value == nil || savedDetails.contains(key) {
            await resource.load { [transport] in
                let detail: WorkspaceDetail
                do {
                    let row = try await transport.detail(key).workspace
                    guard row.id == key.workspaceID, row.organizationId == key.organizationID else {
                        throw ShellError.mismatchedOwner
                    }
                    detail = row.access(for: key.account.accountID) == .unavailableInThisVersion
                        ? .unavailableInThisVersion : .available(row)
                } catch let refusal as CloudRefusal where refusal.status == 409 && refusal.code == "team_ownership_required" {
                    detail = .unavailableInThisVersion
                } catch {
                    // Opened before, in an earlier launch: the workspace opens on what that read answered.
                    if resource.value == nil, showsSavedCopy(error), let saved = await self.savedReads?.detail(key.workspaceID),
                       self.valid, !Task.isCancelled, resource.value == nil, !self.isRevoked(key.workspaceID) {
                        resource.retain(saved)
                        self.savedDetails.insert(key)
                    } else if self.valid, self.savedDetails.contains(key), endsSavedCopy(error) {
                        self.dropSaved(key)
                    }
                    throw error
                }
                self.savedDetails.remove(key)
                if let copy = self.savedReads {
                    let at = self.now()
                    self.saves.enqueue { await copy.save(detail, of: key.workspaceID, at: at) }
                }
                return detail
            }
        }
        if resource.value != nil { await loadSessions(in: key) }
    }

    func loadRepositories() async {
        guard valid else { return }
        await repositories.load { [owner, transport] in
            do { return .listing(try await transport.repositories(owner)) }
            catch let refusal as CloudRefusal where refusal.status == 409 {
                switch refusal.code {
                case "cloud_computer_rebuild_required": return .rebuildRequired
                case "cloud_computer_preparing": return .preparing
                default: throw refusal
                }
            }
        }
    }

    /// A repository's branches for a new workspace's base, by repository name.
    func branches(_ repository: String) -> Resource<[CloudSourceBranches.Branch]>? { branchLists[repository.lowercased()] }

    func loadBranches(_ repository: String, again: Bool = false) async {
        guard valid else { return }
        let resource = branchLists[repository.lowercased()] ?? Resource()
        branchLists[repository.lowercased()] = resource
        guard again || resource.value == nil else { return }
        await resource.load { [owner, transport] in try await transport.branches(owner, repository: repository) }
    }

    /// Creates a cloud workspace and keeps its document, so it opens before Home's next read lists it.
    func create(_ request: CloudWorkspaceCreateRequest, key: String) async throws -> ChatCacheKey.Workspace {
        guard valid, request.organizationId == owner.organizationID else { throw ShellError.mismatchedOwner }
        let reply = try await transport.createWorkspace(owner, request, key: key)
        guard valid else { throw CancellationError() }
        let row = reply.workspace
        guard row.organizationId == owner.organizationID else { throw ShellError.mismatchedOwner }
        order += 1
        let creation = CloudWorkspaceDocument.instant(row.createdAt) ?? now()
        confirmed[row.id] = Record(order: order, document: row,
                                   activity: CloudWorkspaceDocument.instant(row.activeAt) ?? creation, creation: creation)
        return owner.workspace(row.id)
    }

    /// The agents a new workspace will offer, read from the most recently active workspace you created here that you can
    /// send in, listed or opened: both lists come from your own agent logins. The new workspace's own list decides once
    /// it exists.
    var agentSource: ChatCacheKey.Workspace? {
        let account = owner.account.accountID
        func yours(_ row: CloudWorkspaceDocument) -> Bool {
            row.archivedAt == nil && row.creatorUserId == account && row.access(for: account).allowsExecution
        }
        // Every list read so far counts, not only the page Home shows now: a refresh keeps only the first page.
        let listed = confirmed.values.filter { yours($0.document) }.max { $0.activity < $1.activity }?.document
        let opened = details.keys.sorted { $0.workspaceID < $1.workspaceID }.compactMap(document)
        return (listed ?? opened.first(where: yours)).map { owner.workspace($0.id) }
    }

    func sessions(in workspace: ChatCacheKey.Workspace) -> Resource<CloudChatListResult>? {
        sessionLists[workspace]
    }

    /// `fresh` waits out a read already on its way and starts another, for a change made after that one left.
    func loadSessions(in key: ChatCacheKey.Workspace, fresh: Bool = false) async {
        guard details[key]?.value != nil || document(key) != nil else { return }
        let resource = sessionLists[key] ?? Resource()
        sessionLists[key] = resource
        let fetch: @MainActor () async throws -> CloudChatListResult = { [transport] in
            let reply: CloudHistoryReply<CloudChatListResult>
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
            self.savedSessions.remove(key)
            if let copy = self.savedReads {
                let at = self.now(), result = reply.result
                self.saves.enqueue { await copy.save(result, of: key.workspaceID, at: at) }
            }
            return reply.result
        }
        if fresh { await resource.reload(fetch) } else { await resource.load(fetch) }
    }

    /// You can send in this workspace, so a new session can start here.
    func canStartSession(in key: ChatCacheKey.Workspace) -> Bool {
        guard let row = document(key) else { return false }
        return row.archivedAt == nil && row.access(for: key.account.accountID).allowsExecution
    }

    /// A new session in this workspace, under a new id. The server creates it with its first message, as on the Mac.
    func startSession(in key: ChatCacheKey.Workspace) -> ChatCacheKey? {
        guard canStartSession(in: key) else { return nil }
        let chat = ChatCacheKey(workspace: key, chatID: uuid().uuidString.lowercased())
        started.insert(chat)
        return chat
    }

    /// A session started on this phone, before or after the server lists it.
    func isStarted(_ key: ChatCacheKey) -> Bool {
        started.contains(key) && document(key.workspace) != nil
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
        for list in branchLists.values { list.invalidate() }
        branchLists.removeAll()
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
