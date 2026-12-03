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
    private var confirmed: [String: (order: UInt64, document: CloudWorkspaceDocument)] = [:]
    private var order: UInt64 = 0
    private var sessionLists: [ChatCacheKey.Workspace: Resource<CloudChatListResult>] = [:]
    private var valid = true
    var filter = ListFilter()
    var page: Resource<WorkspacePage>? { pages[filter] }
    var documents: [CloudWorkspaceDocument] { page?.value?.ids.compactMap { confirmed[$0]?.document } ?? [] }

    init(owner: OrganizationKey, transport: any ShellTransport, now: @escaping () -> Date) {
        self.owner = owner
        self.transport = transport
        self.now = now
    }

    func load(next: Bool = false) async {
        guard valid else { return }
        let filter = filter
        let resource = pages[filter] ?? Resource()
        pages[filter] = resource
        let prior = next ? resource.value : nil
        if next && prior?.nextCursor == nil { return }
        let query = CloudWorkspaceListQuery(organizationId: owner.organizationID, archived: filter.archived,
                                            cursor: prior?.nextCursor, mine: filter.mine)
        await resource.load {
            self.order += 1
            let order = self.order
            let reply = try await self.transport.workspaces(self.owner, query: query)
            guard self.valid, !Task.isCancelled else { throw CancellationError() }
            guard reply.workspaces.allSatisfy({ $0.organizationId == self.owner.organizationID }) else {
                throw ShellError.mismatchedOwner
            }
            var ids = prior?.ids ?? []
            var seen = Set(ids)
            for item in query.workspaces(in: reply) {
                if seen.insert(item.id).inserted { ids.append(item.id) }
                if self.confirmed[item.id].map({ $0.order <= order }) ?? true {
                    self.confirmed[item.id] = (order, item)
                }
            }
            return WorkspacePage(ids: ids, nextCursor: reply.teamSharing == nil ? nil : reply.nextCursor,
                                 confirmedAt: self.now())
        }
    }

    func document(_ key: ChatCacheKey.Workspace) -> CloudWorkspaceDocument? {
        guard valid, owner.workspace(key.workspaceID) == key else { return nil }
        return confirmed[key.workspaceID]?.document
    }

    func sessions(in workspace: ChatCacheKey.Workspace) -> Resource<CloudChatListResult>? {
        sessionLists[workspace]
    }

    func loadSessions(in key: ChatCacheKey.Workspace) async {
        guard document(key) != nil else { return }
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
        guard document(key.workspace) != nil else { return nil }
        return sessionLists[key.workspace]?.value?.chats.first { $0.id == key.chatID }
    }

    func invalidate() {
        valid = false
        for page in pages.values { page.invalidate() }
        for list in sessionLists.values { list.invalidate() }
        pages.removeAll()
        confirmed.removeAll()
        sessionLists.removeAll()
    }
}
