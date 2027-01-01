import Foundation
import ZerosCore

extension OrganizationStores {
    var canReceiveShares: Bool {
        authorizes(.createWorkspace(key)) && canStartWorkspace && shareIdentityConfirmed()
    }

    var shareModels: CloudAgentOptions? {
        let draft = newWorkspace, projects = draft.projects
        guard shared != nil, canReceiveShares, draft.loadedDraft, projects.confirmedForShare,
              !projects.legacyExpired, !projects.agents.missed, let agents = projects.agents.value else { return nil }
        var options = agents.options
        if let source = workspaces.agentSource, let read = workspaces.agentOptions(source) {
            guard !read.missed else { return nil }
            if case .options(let current) = read.value {
                guard current.workspaceId == source.workspaceID else { return nil }
                options = agents.options(using: current)
            }
        }
        return options
    }

    var shareOptions: SharedSessionOptions? {
        guard let options = shareModels, !options.offeredAgents.isEmpty else { return nil }
        let draft = newWorkspace, projects = draft.projects
        func source(_ pick: NewSessionStart, _ installed: String?) -> SharedSessionOptions.Source? {
            let lists = workspaces.starts[pick.scope]
            guard lists?.denied != true else { return nil }
            let page = lists?.branches.missed == false ? lists?.branches.value : nil
            let base = (pick.scope.accepts(installed) ? installed : nil) ?? page?.reportedDefault
            let names = page?.matches("", defaultBranch: base) ?? []
            let value = SharedSessionOptions.Source(start: pick, defaultBranch: base, branches: names)
            return value.defaultBranch != nil || !value.branches.isEmpty ? value : nil
        }

        let choices: [SharedSessionOptions.Project]
        let selected: String?
        if let rows = projects.rows {
            choices = rows.compactMap { project in
                guard projects.access(project) == nil, SharedInbox.safeWords(project.name) else { return nil }
                let sources = project.repositories.compactMap {
                    source(projects.start(for: $0, in: project), $0.defaultBranch)
                }
                guard sources.count == project.repositories.count else { return nil }
                return .init(id: project.id, name: project.name, sources: sources)
            }
            selected = projects.selected?.id
        } else if case .listing(let listing) = projects.legacy {
            choices = (listing.repositories ?? []).compactMap { row in
                let scope = row.startScope(key)
                let start = draft.selections.first { $0.scope == scope }?.start ?? .init(scope: scope, selected: nil)
                guard let item = source(start, row.defaultBranch) else { return nil }
                return .init(id: row.id, name: row.repository.repositoryName, sources: [item], legacy: true)
            }
            selected = draft.repository?.id
        } else { return nil }
        guard !choices.isEmpty else { return nil }
        return SharedSessionOptions(account: key.account, organizationID: key.organizationID, projects: choices,
                                    selected: selected, options: options, preferred: draft.picked)
    }

    func publishShareOptions() async {
        guard let inbox = cache.shared, authorizes(.createWorkspace(key)), !Task.isCancelled else { return }
        if let shareOptions {
            try? await inbox.publish(shareOptions)
        } else {
            // Before the first read, only a matching, still writable snapshot can survive.
            if canStartWorkspace, !newWorkspace.projects.shareDirectoryRead,
               let previous = await inbox.options(), previous.account == key.account,
               previous.organizationID == key.organizationID { return }
            try? await inbox.withdraw(key.account)
        }
    }

    private var sharingActive: Bool {
        startsActive && canReceiveShares && newWorkspace.loadedDraft && chats.online && !Task.isCancelled
    }

    // Check identity before asking for branches. A cold process has no branch pages yet.
    func ownsSharedSources(_ starts: [NewSessionStart], legacy: Bool) -> Bool {
        let projects = newWorkspace.projects
        guard canReceiveShares, projects.confirmedForShare, !projects.legacyExpired,
              let first = starts.first else { return false }
        if legacy {
            guard starts.count == 1, case .listing(let listing) = projects.legacy else { return false }
            return listing.repositories?.contains { $0.startScope(key) == first.scope } == true
        }
        guard let project = projects.rows?.first(where: { $0.id == first.scope.projectID }),
              projects.access(project) == nil else { return false }
        return project.repositories.map { project.startScope($0) } == starts.map(\.scope)
    }

    func refreshSharing(for picks: [NewSessionStart]) async {
        guard sharingActive, let inbox = cache.shared else { return }
        let previous = await inbox.options()
        if workspaces.agentSource == nil { await workspaces.load() }
        guard sharingActive else { return }
        let projects = newWorkspace.projects
        await projects.refresh(in: self)
        await projects.agents.waitForLoad()
        await projects.waitForAccess()
        guard sharingActive, projects.confirmedForShare else { return }
        if let source = workspaces.agentSource {
            if workspaces.agentOptions(source)?.loading != true {
                await workspaces.loadAgentOptions(source, again: true)
            }
            await workspaces.agentOptions(source)?.waitForLoad()
        }
        var cached = Set<NewSessionStart.Scope>()
        if previous?.account == key.account, previous?.organizationID == key.organizationID {
            for project in previous?.projects ?? [] {
                for source in project.sources where !source.branches.isEmpty { cached.insert(source.id) }
            }
        }
        var sources: [(NewSessionStart.Scope, String?)] = []
        for project in projects.rows ?? [] where projects.access(project) == nil {
            sources += project.repositories.map { (project.startScope($0), $0.defaultBranch) }
        }
        if case .listing(let listing) = projects.legacy {
            sources = (listing.repositories ?? []).map { ($0.startScope(key), $0.defaultBranch) }
        }
        for (scope, base) in sources {
            guard sharingActive else { return }
            let needed = picks.contains { $0.scope == scope && ($0.branch != base || $0.destination != nil) }
            if needed || (workspaces.starts[scope] == nil && cached.contains(scope)) {
                await workspaces.starts.load(scope, pulls: false)
            }
        }
    }

    func receiveSharedStarts(refresh: Bool = false) async {
        guard sharingActive, let inbox = cache.shared,
              let waiting = try? await inbox.pending(key.account, organizationID: key.organizationID) else { return }
        let home = newWorkspace
        let fresh = waiting.filter { !home.sharedReceipts.contains($0.id) }
        let saved = home.starts.filter { $0.progress.shared == true && !$0.progress.submitted }
        // A crash after the private save leaves two copies of the same request.
        // Load their branch pages together before any restored start checks its choices.
        let restoring = saved.contains { start in waiting.contains { $0.id == start.id } }
        if refresh || restoring || !fresh.isEmpty || !home.projects.confirmedForShare {
            let prior = saved.flatMap { $0.receipt.starts?.map(\.start) ?? [] }
            await refreshSharing(for: fresh.flatMap(\.starts) + prior)
            guard sharingActive else { return }
            await publishShareOptions()
        }
        var blocked = false
        for session in waiting {
            guard sharingActive else { return }
            if !home.sharedReceipts.contains(session.id) {
                let project = home.projects.rows?.first { $0.id == session.projectID }
                guard home.receive(session, project: project, in: self) != nil else { blocked = true; continue }
            }
            await home.settled()
            guard sharingActive, !home.storageProblem else { return }
            try? await inbox.remove(session)
            home.starts.first { $0.id == session.id }?.check(in: self, automatic: true)
        }
        home.shareNeedsCheck = blocked
    }

    func watchSharedStarts() async {
        guard let inbox = cache.shared else { return }
        let arrivals = await inbox.arrivals()
        await receiveSharedStarts(refresh: true)
        // Verification can finish after the first Home pass.
        for item in newWorkspace.starts where item.progress.shared == true {
            item.check(in: self, automatic: true)
        }
        for await _ in arrivals { await receiveSharedStarts() }
    }
}
