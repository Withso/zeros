import Foundation
import Observation
import ZerosCore

nonisolated struct ProjectWarmReply: Decodable, Sendable {
    let ok: Bool
}

protocol ProjectReads: Sendable {
    func projects(_ owner: OrganizationKey) async throws -> CloudProjectList?
    func warm(_ owner: OrganizationKey, projectID: String) async throws
    func connections(_ owner: OrganizationKey) async throws -> CloudAgentConnections
}

nonisolated enum ProjectDirectory: Codable, Sendable {
    case projects([CloudProject])
    case legacy(RepositoryAvailability)
}

nonisolated struct ProjectPreferences: Codable, Sendable {
    var directory: ProjectDirectory?
    var recent: [String] = []
    var starts: [NewSessionStart]?
    var bases: [String: [String: String]] = [:]
    var access: [String: ProjectAccess] = [:]
    var connected = false
    var legacyExpired: Bool?
    var migrated: Bool?
}

@MainActor @Observable
final class NewSessionProjects {
    private let owner: OrganizationKey?
    private let journal: (any SavedReadJournal)?
    private let saves: SerialSaves
    private let name = "newSession.projects.v1"
    private let directory = Resource<ProjectDirectory>()
    let agents = Resource<CloudAgentConnections>()
    private var preferences = ProjectPreferences()
    private var valid = true
    private var reconnecting = false
    private var chosen: String?
    private weak var starts: NewSessionStartStore?
    private var transport: (any ProjectReads)?
    @ObservationIgnored private var checks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var revisions: [String: UUID] = [:]

    init(owner: OrganizationKey?, journal: (any SavedReadJournal)?, saves: SerialSaves) {
        self.owner = owner
        self.journal = journal
        self.saves = saves
        if let owner, let journal {
            saves.enqueue { @MainActor [weak self, name] in
                guard let read = try? await journal.savedRead(name, in: .organization(owner.organizationID), of: owner.account),
                      let saved = try? JSONDecoder().decode(ProjectPreferences.self, from: read.value),
                      let self, valid, directory.value == nil else { return }
                if case .projects(let rows) = saved.directory {
                    guard CloudProjectList(projects: rows).valid(for: owner.organizationID) else { return }
                }
                preferences = saved
                if let snapshot = saved.directory {
                    directory.retain(snapshot)
                    if let rows {
                        chosen = preferences.recent.first { id in
                            preferences.access[id] == nil && rows.contains { $0.id == id }
                        } ?? (rows.count == 1 ? rows.first?.id : nil)
                        if let selected { warm(selected) }
                    }
                }
            }
        }
    }

    private func save() {
        guard valid, let owner, let journal else { return }
        saves.enqueue { [preferences, name] in
            guard let data = try? JSONEncoder().encode(preferences) else { return }
            let change = SavedReadChange(name, in: .organization(owner.organizationID), value: data)
            try? await journal.save([change], of: owner.account, at: Date())
        }
    }

    var legacy: RepositoryAvailability? {
        if case .legacy(let value) = directory.value { return value }
        return nil
    }

    var rows: [CloudProject]? {
        if case .projects(let rows) = directory.value { return rows }
        return nil
    }

    var failed: Bool { directory.failed && directory.value == nil }
    var cold: Bool { directory.value == nil && !failed }
    var selected: CloudProject? { rows?.first { $0.id == chosen } }

    func recent(in store: WorkspaceStore) -> [CloudProject] {
        guard let rows else { return [] }
        let indexed = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        var seen = Set<String>()
        var result: [CloudProject] = []
        for id in preferences.recent + store.usedProjectIDs {
            guard seen.insert(id).inserted, let row = indexed[id] else { continue }
            result.append(row)
            if result.count == 8 { break }
        }
        return result
    }

    func settled() async { await saves.settled() }

    func waitForAccess() async { for task in Array(checks.values) { await task.value } }

    var legacyExpired: Bool { preferences.legacyExpired == true }

    /// An older read may still be on its way when the network returns.
    func reconnect(in scope: OrganizationStores) async {
        guard valid, scope.key == owner, !reconnecting else { return }
        reconnecting = true
        defer { reconnecting = false }
        await directory.waitForLoad()
        guard valid, scope.canStartWorkspace else { return }
        await refresh(in: scope, reconnected: true)
    }

    func refresh(in scope: OrganizationStores, reconnected: Bool = false) async {
        guard valid, scope.key == owner else { return }
        let store = scope.workspaces
        starts = store.starts
        let reader = scope.recovery as? any ProjectReads
        transport = reader
        let key = scope.key
        if let reader {
            if reconnected && agents.loading {
                Task { await agents.reload { try await reader.connections(key) } }
            } else {
                _ = agents.start { try await reader.connections(key) }
            }
        }
        if reconnected, let selected { cancel(selected.id) }
        reconcile(in: scope)
        if let selected { warm(selected) }
        guard !directory.loading else { await directory.waitForLoad(); return }
        await directory.load { [saves] in
            if let list = try await reader?.projects(key) {
                guard list.valid(for: key.organizationID) else { throw ShellError.mismatchedOwner }
                await saves.settled()
                return .projects(list.projects)
            }
            await store.loadRepositories()
            guard let legacy = store.repositories.value, !store.repositories.failed else { throw CloudReadFailure.transient }
            await saves.settled()
            return .legacy(legacy)
        }
        guard valid else { return }
        if directory.failed {
            await saves.settled()
            if store.repositoryAuthorizationExpired {
                preferences.legacyExpired = true
                save()
            }
            reconcile(in: scope)
            return
        }
        let changed = selected.map { next in
            if case .projects(let old) = preferences.directory { return !old.contains { $0.sameSources(as: next) } }
            return true
        } ?? false
        if case .projects(let current) = directory.value {
            preferences.legacyExpired = nil
            let old: [CloudProject]
            if case .projects(let prior) = preferences.directory { old = prior } else { old = [] }
            for project in old where !current.contains(where: { $0.sameSources(as: project) }) {
                cancel(project.id)
                preferences.access[project.id] = nil
                preferences.bases[project.id] = nil
                preferences.starts?.removeAll { $0.scope.projectID == project.id }
            }
            preferences.recent.removeAll { id in !current.contains { $0.id == id } }
        } else if case .legacy(let result) = directory.value {
            for id in Array(checks.keys) { cancel(id) }
            var next = ProjectPreferences()
            next.legacyExpired = preferences.legacyExpired
            if case .listing = result { next.legacyExpired = nil }
            preferences = next
        }
        preferences.directory = directory.value
        save()
        reconcile(in: scope)
        if changed, let selected { warm(selected) }
    }

    func legacyUpdated(in scope: OrganizationStores) {
        guard valid, scope.key == owner, legacy != nil else { return }
        let store = scope.workspaces
        if store.repositoryAuthorizationExpired {
            preferences.legacyExpired = true
            save()
            return
        }
        guard !directory.loading, !store.repositories.loading, !store.repositories.missed,
              store.repositories.ended > 0, let listing = store.repositories.value else { return }
        if case .listing = listing { preferences.legacyExpired = nil }
        directory.retain(.legacy(listing))
        preferences.directory = directory.value
        save()
        reconcile(in: scope)
    }

    func reconcile(in scope: OrganizationStores) {
        guard valid, scope.key == owner else { return }
        if let legacy {
            if case .listing(let listing) = legacy {
                scope.workspaces.repositories.retain(legacy)
                scope.newWorkspace.reconcile(listing.repositories ?? [])
            }
            chosen = nil
            return
        }
        let draft = scope.newWorkspace
        guard let rows, draft.loadedDraft else { return }
        if preferences.migrated != true, let name = draft.legacyName {
            let matches = rows.filter { row in
                if let id = draft.legacyProjectID {
                    guard id == row.id else { return false }
                } else if row.repositories.count != 1 { return false }
                return row.repositories.contains { $0.repository.caseInsensitiveCompare(name) == .orderedSame }
            }
            if matches.count == 1, let match = matches.first,
               let source = match.repositories.first(where: { $0.repository.caseInsensitiveCompare(name) == .orderedSame }) {
                preferences.migrated = true
                if let base = draft.branch { preferences.bases[match.id, default: [:]][source.repository] = base }
                choose(match)
                if let start = draft.start?.migrated(to: match.startScope(source)) {
                    pickStart(start, in: match)
                }
                return
            }
        }
        guard selected == nil else { return }
        let last = recent(in: scope.workspaces).first { access($0) == nil }
        guard let next = last ?? (rows.count == 1 ? rows.first : nil) else { chosen = nil; return }
        choose(next)
    }

    func choose(_ project: CloudProject) {
        guard valid, rows?.contains(where: { $0.sameSources(as: project) }) == true else { return }
        if chosen != project.id { cancel(project.id) }
        chosen = project.id
        preferences.recent.removeAll { $0 == project.id }
        preferences.recent.insert(project.id, at: 0)
        preferences.recent = Array(preferences.recent.prefix(8))
        save()
        warm(project)
    }

    func branch(for repository: String) -> String? {
        guard let selected else { return nil }
        return preferences.bases[selected.id]?[repository]
    }

    func start(for row: CloudProject.Repository, in project: CloudProject) -> NewSessionStart {
        let key = project.startScope(row)
        return preferences.starts?.first { $0.scope == key }
            ?? .init(scope: key, selected: preferences.bases[project.id]?[row.repository])
    }

    func pickStart(_ start: NewSessionStart, in project: CloudProject) {
        guard valid, selected?.sameSources(as: project) == true,
              let row = project.repositories.first(where: { project.startScope($0) == start.scope }),
              start.pullNumber == nil || project.repositories.count == 1 else { return }
        let start = start.inheriting(row.defaultBranch ?? starts?[start.scope]?.branches.value?.reportedDefault)
        var picks = preferences.starts ?? []
        picks.removeAll { $0.scope == start.scope }
        picks.append(start)
        preferences.starts = picks
        preferences.bases[project.id, default: [:]][start.scope.repository] = start.pullNumber == nil ? start.branch : nil
        save()
    }

    func pick(_ base: String?, in project: CloudProject, repository: String) {
        guard valid, selected?.sameSources(as: project) == true,
              project.repositories.contains(where: { $0.repository == repository }) else { return }
        preferences.starts?.removeAll { $0.scope.projectID == project.id && $0.scope.repository == repository }
        preferences.bases[project.id, default: [:]][repository] = base
        save()
    }

    var request: CloudWorkspaceCreateRequest? {
        guard let selected else { return nil }
        return selected.request(bases: preferences.bases[selected.id] ?? [:])
    }

    func permits(_ request: CloudWorkspaceCreateRequest, source: CloudProject?) -> Bool {
        if let source, selected?.sameSources(as: source) != true { return false }
        return canStart(request, from: source)
    }

    // A second draft may already have selected another project.
    func canStart(_ request: CloudWorkspaceCreateRequest, from source: CloudProject?) -> Bool {
        if let source {
            guard rows?.contains(where: { $0.sameSources(as: source) }) == true, access(source) == nil else { return false }
            if let id = request.projectId { return id == source.id }
            // A saved, pre-project create must be replayed without adding a project id.
            return source.repositories.count == 1 && source.repositories.first?.repository == request.repository
        }
        guard request.projectId == nil, rows == nil, !blocked else { return false }
        if case .listing(let list) = legacy { return list.repositories?.contains { $0.repository == request.repository } == true }
        return legacy == nil
    }

    func permits(_ choice: AgentChoice?) -> Bool {
        guard let connections = agents.value else { return true }
        guard let choice else { return connections.hasAgent }
        return connections.connected(choice.agent)
    }

    func access(_ project: CloudProject) -> ProjectAccess? { preferences.access[project.id] }

    private func cancel(_ id: String) {
        revisions[id] = nil
        checks.removeValue(forKey: id)?.cancel()
    }

    func warm(_ project: CloudProject) {
        guard valid, let owner, let transport, checks[project.id] == nil else { return }
        let revision = UUID()
        revisions[project.id] = revision
        checks[project.id] = Task {
            defer {
                if revisions[project.id] == revision {
                    checks[project.id] = nil
                    revisions[project.id] = nil
                }
            }
            do {
                try await transport.warm(owner, projectID: project.id)
                guard valid, revisions[project.id] == revision else { return }
                preferences.connected = true
                preferences.access[project.id] = nil
                save()
            } catch let refusal as CloudRefusal {
                guard revisions[project.id] == revision else { return }
                refused(refusal, for: project)
            } catch {}
        }
    }

    func refused(_ refusal: CloudRefusal, for project: CloudProject) {
        guard valid, rows?.contains(where: { $0.sameSources(as: project) }) == true,
              let issue = ProjectAccess(refusal, project: project, connected: preferences.connected) else { return }
        cancel(project.id)
        if case .denied(let name) = issue { starts?.deny(name) } else { starts?.deny(nil) }
        preferences.access[project.id] = issue
        save()
    }

    func invalidate() {
        valid = false
        agents.invalidate()
        directory.invalidate()
        for id in Array(checks.keys) { cancel(id) }
        preferences = ProjectPreferences()
    }
}
