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
    var needsChoice: Bool?
    var linkedSource: NewSessionStart.Scope?
    var linkedName: String?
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
    @ObservationIgnored private weak var scope: OrganizationStores?
    @ObservationIgnored private var checks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var revisions: [String: UUID] = [:]

    enum EntryNotice: Equatable {
        case kept, review, missing(String)

        var line: String {
            switch self {
            case .kept: String(localized: "Your words are kept.")
            case .review: String(localized: "From a link. Read it before you send.")
            case .missing(let name): String(localized: "You don’t have the project \(name).")
            }
        }
    }

    private struct PendingEntry {
        let id = UUID()
        let target: SessionEntry
        enum Lookup { case waiting, started, answered }
        var lookup = Lookup.waiting
        var edited = false
    }
    private var entry: PendingEntry?
    private var message: EntryNotice?
    var entryNotice: EntryNotice? {
        if entry == nil, preferences.needsChoice == true, let name = preferences.linkedName { return .missing(name) }
        return message
    }
    var entryID: UUID? { entry?.id }
    var awaitingChoice: Bool { entry != nil || preferences.needsChoice == true || sourceChanged }

    // Never let a newly published directory briefly expose a different repository under the old id.
    private var sourceChanged: Bool {
        guard let source = preferences.linkedSource, let owner, let snapshot = directory.value else { return false }
        switch snapshot {
        case .projects(let rows):
            guard let project = rows.first(where: { $0.id == source.projectID }),
                  project.repositories.count == 1, let row = project.repositories.first else { return true }
            return project.startScope(row) != source
        case .legacy(.listing(let list)):
            return list.repositories?.contains { $0.startScope(owner) == source } != true
        case .legacy:
            return source.repositoryID != nil
        }
    }

    func openEntry(_ target: SessionEntry) {
        message = nil
        entry = PendingEntry(target: target)
    }

    func editedWords() {
        if entry != nil { entry?.edited = true }
        message = nil
    }

    func leaveEntry() {
        entry = nil
        message = nil
    }

    func explicitChoice() {
        leaveEntry()
        if preferences.needsChoice == true || preferences.linkedSource != nil {
            preferences.needsChoice = nil
            preferences.linkedSource = nil
            preferences.linkedName = nil
            save()
        }
    }

    private func resolveEntry(in scope: OrganizationStores) {
        let draft = scope.newWorkspace
        guard let entry, draft.loadedDraft else { return }
        guard scope.canEditWorkspaceDraft else { return }
        guard draft.pending == nil, draft.interrupted == nil else { leaveEntry(); return }
        // A cached directory may predate a move or removal. Only a completed lookup can select a source.
        guard entry.lookup == .answered, !directory.loading, !directory.missed else { return }
        let target = entry.target
        let project = rows.flatMap { target.project(in: $0) }
        var repository: RepositoryChoice?
        if let legacy {
            guard case .listing(let listing) = legacy, let choices = listing.repositories else { return }
            repository = choices.first { $0.repository.lowercased() == target.lookupName }
        }
        self.entry = nil
        chosen = nil
        preferences.needsChoice = nil
        preferences.linkedSource = nil
        preferences.linkedName = nil
        if let project {
            if case .link(let link) = target, let row = project.repositories.first {
                preferences.starts?.removeAll { $0.scope.projectID == project.id }
                preferences.bases[project.id] = link.branch.map { [row.repository: $0] }
            }
            select(project)
        }
        message = draft.applyEntry(target, repository: repository, edited: entry.edited)
        if project == nil && repository == nil {
            preferences.needsChoice = true
            preferences.linkedName = target.repository.repositoryName
            message = nil
        } else if case .link = target {
            preferences.linkedName = target.repository.repositoryName
            if let project, let row = project.repositories.first {
                preferences.linkedSource = project.startScope(row)
            } else {
                preferences.linkedSource = repository?.startScope(scope.key)
            }
        }
        save()
    }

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
                    if let rows, !awaitingChoice {
                        chosen = preferences.linkedSource?.projectID ?? preferences.recent.first { id in
                            self.preferences.access[id] == nil && rows.contains { $0.id == id }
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

    var shareDirectoryRead: Bool { directory.ended > 0 }
    var confirmedForShare: Bool { shareDirectoryRead && !directory.missed }
    var failed: Bool {
        if entry?.lookup == .started && !directory.loading { return true }
        return directory.failed && (entry != nil || directory.value == nil)
    }
    var cold: Bool { directory.value == nil && !failed }
    var selected: CloudProject? { awaitingChoice ? nil : rows?.first { $0.id == chosen } }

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

    /// The order of the list with all projects: those of the organization, then those only you have, each by name.
    var listed: [CloudProject] {
        let named = (rows ?? []).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        return named.filter { $0.level == "organization" } + named.filter { $0.level == "personal" }
    }

    /// What the menu offers: the projects used last. Before the first one it would only lead to the list, so it has the
    /// list's first ones. Home's workspaces say which were used on another device, so they have to be known for that.
    func offered(in store: WorkspaceStore) -> [CloudProject] {
        let used = recent(in: store)
        return used.isEmpty && store.page?.value != nil ? Array(listed.prefix(8)) : used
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
        guard valid, scope.canEditWorkspaceDraft || entry != nil else { return }
        await refresh(in: scope, reconnected: true)
    }

    func refresh(in scope: OrganizationStores, reconnected: Bool = false) async {
        guard valid, scope.key == owner else { return }
        let store = scope.workspaces
        starts = store.starts
        let reader = scope.recovery as? any ProjectReads
        self.scope = scope
        if !scope.canStartWorkspace {
            for id in Array(checks.keys) { cancel(id) }
        }
        let key = scope.key
        if scope.canEditWorkspaceDraft, let reader {
            if reconnected && agents.loading {
                Task { await agents.reload { try await reader.connections(key) } }
            } else {
                _ = agents.start { try await reader.connections(key) }
            }
        }
        if reconnected, let selected { cancel(selected.id) }
        reconcile(in: scope)
        if let selected { warm(selected) }
        if directory.loading {
            await directory.waitForLoad()
            // Only a delivery that arrived after the previous read started needs another read.
            guard valid, !directory.loading, entry?.lookup == .waiting else { return }
        }
        guard !Task.isCancelled else { return }
        let lookup = entryID
        entry?.lookup = .started
        await directory.load { [saves] in
            if let lookup {
                let confirmed = await scope.confirmEntryMembership()
                guard self.valid, self.entryID == lookup else { throw CancellationError() }
                guard confirmed else { throw CloudReadFailure.transient }
                guard scope.canEditWorkspaceDraft else {
                    self.leaveEntry()
                    throw CancellationError()
                }
            }
            let result: ProjectDirectory
            if let list = try await reader?.projects(key) {
                guard list.valid(for: key.organizationID) else { throw ShellError.mismatchedOwner }
                result = .projects(list.projects)
            } else {
                if lookup != nil { await store.repositories.waitForLoad() }
                await store.loadRepositories(forEntry: lookup != nil)
                guard let legacy = store.repositories.value, !store.repositories.missed else { throw CloudReadFailure.transient }
                result = .legacy(legacy)
            }
            await saves.settled()
            if let lookup, self.entryID == lookup {
                if !scope.canEditWorkspaceDraft { self.leaveEntry() }
                else { self.entry?.lookup = .answered }
            }
            return result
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
            next.needsChoice = preferences.needsChoice
            next.linkedSource = preferences.linkedSource
            next.linkedName = preferences.linkedName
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
        guard valid, scope.key == owner, scope.newWorkspace.projects === self else { return }
        if entry != nil {
            resolveEntry(in: scope)
            if entry != nil { return }
        }
        if sourceChanged, preferences.needsChoice != true {
            chosen = nil
            message = nil
            preferences.needsChoice = true
            save()
        }
        guard !awaitingChoice else { return }
        if let legacy {
            if case .listing(let listing) = legacy {
                scope.workspaces.repositories.retain(legacy)
                let choices = listing.repositories ?? []
                if let linked = preferences.linkedSource {
                    scope.newWorkspace.reconcile(choices.filter { $0.startScope(scope.key) == linked })
                } else {
                    scope.newWorkspace.reconcile(choices)
                }
            }
            chosen = nil
            return
        }
        let draft = scope.newWorkspace
        guard let rows, draft.loadedDraft else { return }
        if let source = preferences.linkedSource {
            chosen = source.projectID
            return
        }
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
        explicitChoice()
        select(project)
        save()
    }

    private func select(_ project: CloudProject) {
        if chosen != project.id { cancel(project.id) }
        chosen = project.id
        preferences.recent.removeAll { $0 == project.id }
        preferences.recent.insert(project.id, at: 0)
        preferences.recent = Array(preferences.recent.prefix(8))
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
        // Warming is a POST. Recheck the current seat even for a restored or manually selected project.
        guard valid, let owner, scope?.canStartWorkspace == true,
              let transport = scope?.recovery as? any ProjectReads, checks[project.id] == nil else { return }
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
                guard scope?.canStartWorkspace == true, !Task.isCancelled else { return }
                try await transport.warm(owner, projectID: project.id)
                guard valid, scope?.canStartWorkspace == true, revisions[project.id] == revision else { return }
                preferences.connected = true
                preferences.access[project.id] = nil
                save()
            } catch let refusal as CloudRefusal {
                guard scope?.canStartWorkspace == true, revisions[project.id] == revision else { return }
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
        leaveEntry()
        agents.invalidate()
        directory.invalidate()
        for id in Array(checks.keys) { cancel(id) }
        preferences = ProjectPreferences()
    }
}
