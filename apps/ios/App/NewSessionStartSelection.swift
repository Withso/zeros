import Foundation
import ZerosCore

extension CloudProject {
    func startScope(_ row: Repository) -> NewSessionStart.Scope {
        .init(organizationID: organizationId, projectID: id, repository: row.repository, repositoryID: row.repositoryId)
    }
}

extension RepositoryChoice {
    func startScope(_ owner: OrganizationKey) -> NewSessionStart.Scope {
        .init(organizationID: owner.organizationID, projectID: projectId, repository: repository)
    }
}

/// A selection is frozen with its create. In particular a later project default cannot change its target.
nonisolated struct NewSessionStartSelection: Codable, Equatable, Sendable {
    let start: NewSessionStart
    let defaultBranch: String?

    var scope: NewSessionStart.Scope { start.scope }
    var needsBranches: Bool {
        if let target = start.destination, target != defaultBranch { return true }
        return start.pullNumber == nil && start.branch != nil && start.branch != defaultBranch
    }

    @MainActor func effectiveDefault(in store: NewSessionStartStore) -> String? {
        defaultBranch ?? store[scope]?.branches.value?.reportedDefault
    }

    @MainActor func plan(_ store: NewSessionStartStore, single: Bool, verify: Bool) -> NewSessionStart.Plan? {
        let lists = store[scope]
        guard lists?.denied != true else { return nil }
        if start.pullNumber != nil && (lists?.pulls.missed != false || lists?.pulls.loading != false) { return nil }
        if needsBranches && (verify || (lists?.branches.ended ?? 0) > 0) {
            guard let read = lists?.branches, !read.missed, let page = read.value else { return nil }
            // Only create verifies a saved source. The list can go stale or omit a live ref.
            if let name = start.destination, name != defaultBranch, !page.permits(name) { return nil }
        }
        return start.plan(in: scope, allowPullRequests: single, pulls: lists?.pulls.value, defaultBranch: effectiveDefault(in: store))
    }
}

extension WorkspaceDraft {
    var selections: [NewSessionStartSelection] {
        if let project = projects.selected {
            return project.repositories.map { row in
                .init(start: projects.start(for: row, in: project), defaultBranch: row.defaultBranch)
            }
        }
        guard projects.rows == nil, let repository, let owner = draftOwner else { return [] }
        let key = repository.startScope(owner)
        guard start == nil || start?.scope == key else { return [] }
        return [.init(start: start ?? .init(scope: key, selected: branch), defaultBranch: repository.defaultBranch)]
    }

    func startRequest(in store: WorkspaceStore, verify: Bool) -> CloudWorkspaceCreateRequest? {
        let choices = selections
        guard store.owner == draftOwner, !choices.isEmpty else { return nil }
        var bases: [String: String] = [:]
        for item in choices {
            guard let plan = item.plan(store.starts, single: choices.count == 1, verify: verify) else { return nil }
            if choices.count == 1 {
                // A legacy create with no explicit selection still uses the installed branch.
                let installed = item.defaultBranch != nil || item.effectiveDefault(in: store.starts) == nil
                let implicit = installed && projects.selected == nil && item.start.branch == nil && item.start.destination == nil
                return .init(organizationId: store.owner.organizationID, repository: item.scope.repository,
                             baseBranch: implicit ? nil : plan.baseBranch, projectId: projects.selected?.id,
                             sourceBranch: plan.sourceBranch)
            }
            bases[item.scope.repository] = plan.baseBranch
        }
        return projects.selected?.request(bases: bases)
    }

    func recheckStarts(in store: WorkspaceStore) async {
        for item in selections where item.start.missingBranch == nil {
            guard !Task.isCancelled, store.owner == draftOwner else { return }
            if item.start.pullNumber != nil { await store.starts.load(item.scope, pulls: true) }
            if item.needsBranches || (item.defaultBranch == nil && item.start.branch == nil) {
                await store.starts.load(item.scope, pulls: false)
            }
        }
    }
}
