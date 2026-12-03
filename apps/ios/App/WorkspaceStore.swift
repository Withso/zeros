import Foundation
import Observation
import ZerosCore

nonisolated struct ListFilter: Hashable {
    var archived: CloudWorkspaceListQuery.Archived = .exclude
    var mine = false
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
    private var appending: Set<ListFilter> = []
    let isPersonal: Bool
    var sort = WorkspaceSort.activity
    private var valid = true
    private var backgroundSince: Date?
    var filter = ListFilter()
    var readFilter: ListFilter { isPersonal ? ListFilter() : filter }
    var page: Resource<WorkspacePage>? { pages[readFilter] }
    var documents: [CloudWorkspaceDocument] {
        let rows = (page?.value?.ids ?? []).compactMap { confirmed[$0] }.filter {
            !isPersonal || filter.archived == .include || ($0.document.archivedAt != nil) == (filter.archived == .only)
        }
        let time: KeyPath<Record, Date> = sort == .activity ? \.activity : \.creation
        return rows.sorted { left, right in
            let a = left[keyPath: time], b = right[keyPath: time]
            return a == b ? left.document.id < right.document.id : a > b
        }.map(\.document)
    }

    init(owner: OrganizationKey, transport: any ShellTransport, isPersonal: Bool = false, now: @escaping () -> Date) {
        self.isPersonal = isPersonal
        self.owner = owner
        self.transport = transport
        self.now = now
    }

    func load(next: Bool = false) async {
        guard valid, !Task.isCancelled else { return }
        let filter = readFilter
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
            let reply = try await self.transport.workspaces(self.owner, query: query)
            guard self.valid, !Task.isCancelled else { throw CancellationError() }
            guard reply.workspaces.allSatisfy({ $0.organizationId == self.owner.organizationID }) else {
                throw ShellError.mismatchedOwner
            }
            var ids = prior?.ids ?? []
            var seen = Set(ids)
            let rows = self.isPersonal ? Array(reply.workspaces.prefix(200)) : query.workspaces(in: reply)
            for item in rows {
                if seen.insert(item.id).inserted { ids.append(item.id) }
                if self.confirmed[item.id].map({ $0.order <= order }) ?? true {
                    let creation = CloudWorkspaceDocument.instant(item.createdAt) ?? .distantPast
                    self.confirmed[item.id] = Record(order: order, document: item,
                                                     activity: CloudWorkspaceDocument.instant(item.activeAt) ?? creation,
                                                     creation: creation)
                }
            }
            return WorkspacePage(ids: ids, nextCursor: self.isPersonal || reply.teamSharing == nil ? nil : reply.nextCursor,
                                 confirmedAt: self.now())
        }
    }

    func backgrounded() { if backgroundSince == nil { backgroundSince = now() } }

    func resumedAfterLongBackground() -> Bool {
        defer { backgroundSince = nil }
        return backgroundSince.map { now().timeIntervalSince($0) >= 60 } ?? false
    }

    func openHome(refresh: Bool = false) async {
        if refresh || page?.value == nil { await load() }
    }

    func document(_ key: ChatCacheKey.Workspace) -> CloudWorkspaceDocument? {
        guard valid, owner.workspace(key.workspaceID) == key else { return nil }
        switch details[key]?.value {
        case .available(let row): return row
        case .unavailableInThisVersion: return nil
        case nil: return confirmed[key.workspaceID]?.document
        }
    }

    func detail(_ key: ChatCacheKey.Workspace) -> Resource<WorkspaceDetail>? { details[key] }

    func openWorkspace(_ key: ChatCacheKey.Workspace) async {
        guard valid, owner.workspace(key.workspaceID) == key else { return }
        let resource = details[key] ?? Resource()
        details[key] = resource
        if resource.value == nil {
            await resource.load { [transport] in
                do {
                    let row = try await transport.detail(key).workspace
                    guard row.id == key.workspaceID, row.organizationId == key.organizationID else {
                        throw ShellError.mismatchedOwner
                    }
                    return row.access(for: key.account.accountID) == .unavailableInThisVersion
                        ? .unavailableInThisVersion : .available(row)
                } catch let refusal as CloudRefusal where refusal.status == 409 && refusal.code == "team_ownership_required" {
                    return .unavailableInThisVersion
                }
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

    func sessions(in workspace: ChatCacheKey.Workspace) -> Resource<CloudChatListResult>? {
        sessionLists[workspace]
    }

    func loadSessions(in key: ChatCacheKey.Workspace) async {
        guard details[key]?.value != nil || document(key) != nil else { return }
        let resource = sessionLists[key] ?? Resource()
        sessionLists[key] = resource
        await resource.load { [transport] in
            let reply = try await transport.sessions(key)
            if let workspace = reply.workspace,
               workspace.id != key.workspaceID || workspace.organizationId != key.organizationID {
                throw ShellError.mismatchedOwner
            }
            return reply.result
        }
    }

    func session(_ key: ChatCacheKey) -> CloudChatSummary? {
        guard details[key.workspace]?.value != nil || document(key.workspace) != nil else { return nil }
        return sessionLists[key.workspace]?.value?.chats.first { $0.id == key.chatID }
    }

    func invalidate() {
        valid = false
        for page in pages.values { page.invalidate() }
        for list in sessionLists.values { list.invalidate() }
        repositories.invalidate()
        for detail in details.values { detail.invalidate() }
        details.removeAll()
        pages.removeAll()
        confirmed.removeAll()
        sessionLists.removeAll()
    }
}
