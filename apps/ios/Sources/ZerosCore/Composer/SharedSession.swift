import Foundation

/// Only choices for the active organization. No usage, permission modes or workspace documents.
public struct SharedSessionOptions: Codable, Equatable, Sendable {
    public struct Source: Codable, Equatable, Sendable, Identifiable {
        public var id: NewSessionStart.Scope { start.scope }
        public let start: NewSessionStart
        public let defaultBranch: String?
        public let branches: [String]

        public init(start: NewSessionStart, defaultBranch: String?, branches: [String]) {
            let names = [start.branch, start.destination, start.missingBranch, defaultBranch].compactMap { $0 } + branches
            // Run the provider patterns once for the usual clean page of branch names.
            let page = names.joined(separator: "\n;\n")
            let clean = ProviderText.withoutSecrets(page) == page
            func allowed(_ name: String?) -> Bool {
                guard let name else { return true }
                return start.scope.accepts(name) && (clean || SharedInbox.safeWords(name))
            }
            self.start = allowed(start.branch) && allowed(start.destination) && allowed(start.missingBranch)
                ? start : .init(scope: start.scope, selected: nil)
            self.defaultBranch = allowed(defaultBranch) ? defaultBranch : nil
            self.branches = branches.filter { allowed($0) }
        }
    }

    public struct Project: Codable, Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let sources: [Source]
        public let legacy: Bool

        public init(id: String, name: String, sources: [Source], legacy: Bool = false) {
            self.id = id
            self.name = name
            self.sources = sources
            self.legacy = legacy
        }
    }

    public let account: ChatCacheKey.Account
    public let organizationID: String
    public let projects: [Project]
    public let selected: String?
    public let models: CloudAgentOptions
    public let preferred: AgentChoice?

    public init(account: ChatCacheKey.Account, organizationID: String, projects: [Project], selected: String?,
                options: CloudAgentOptions, preferred: AgentChoice?) {
        self.account = account
        self.organizationID = organizationID
        self.projects = projects
        self.selected = selected
        let offered = CloudAgentOptions(workspaceId: "", agents: options.offeredAgents.map {
            .init(id: $0.id, name: $0.name, available: true, defaultModel: $0.defaultModel, models: $0.models, usage: nil)
        }, permissionModes: [], defaultPermissionMode: "")
        models = offered
        let wanted = preferred.flatMap { $0.model.isEmpty ? nil : $0 } ?? offered.requested(preferred, keeping: nil)
        self.preferred = wanted.map {
            AgentChoice(agent: $0.agent, model: $0.model, effort: $0.effort, speed: $0.speed, permissionMode: "")
        }
    }

    public func accepts(_ session: SharedSession) -> Bool {
        guard account == session.account, organizationID == session.organizationID,
              let project = projects.first(where: { $0.id == session.projectID }),
              project.legacy == session.legacy, session.valid else { return false }
        return permits(project, starts: session.starts, choice: session.choice)
    }

    public func permits(_ project: Project, starts: [NewSessionStart], choice: AgentChoice) -> Bool {
        guard !starts.isEmpty, project.sources.map(\.id) == starts.map(\.scope),
              models.sharedChoice(choice) != nil, choice.permissionMode.isEmpty else { return false }
        for (source, start) in zip(project.sources, starts) {
            guard start.scope.organizationID == organizationID, start.pullNumber == nil,
                  start.missingBranch == nil, let branch = start.branch, start.scope.accepts(branch),
                  branch == source.defaultBranch || source.branches.contains(branch),
                  start.destination.map({ $0 == source.defaultBranch || source.branches.contains($0) }) ?? true
            else { return false }
        }
        return true
    }
}

public struct SharedSession: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let chatID: String
    public let promptID: String
    public let account: ChatCacheKey.Account
    public let organizationID: String
    public let projectID: String
    public let legacy: Bool
    public let starts: [NewSessionStart]
    public let choice: AgentChoice
    public let intent: CloudCreateIntent
    public let text: String
    public let items: [ComposerItem]
    public let sharedAt: Date

    public init?(id: String, chatID: String, promptID: String, options: SharedSessionOptions,
                 project: SharedSessionOptions.Project, starts: [NewSessionStart], choice: AgentChoice,
                 text: String, items: [ComposerItem], sharedAt: Date) {
        self.id = id
        self.chatID = chatID
        self.promptID = promptID
        account = options.account
        organizationID = options.organizationID
        projectID = project.id
        legacy = project.legacy
        self.starts = starts
        self.choice = choice
        self.text = text
        self.items = items
        self.sharedAt = sharedAt
        var pinned = CloudCreateIntent()
        guard let request = Self.request(organizationID, projectID, legacy, starts) else { return nil }
        _ = pinned.key(for: request) { id }
        intent = pinned
        guard options.accepts(self) else { return nil }
    }

    public static func request(_ org: String, _ project: String, _ legacy: Bool,
                                _ starts: [NewSessionStart]) -> CloudWorkspaceCreateRequest? {
        guard let first = starts.first, starts.allSatisfy({
            $0.scope.organizationID == org && (legacy || $0.scope.projectID == project) && $0.branch != nil &&
                $0.plan(in: $0.scope, allowPullRequests: false, pulls: nil) != nil
        }) else { return nil }
        if starts.count == 1 {
            return .init(organizationId: org, repository: first.scope.repository, baseBranch: first.branch,
                         projectId: legacy ? first.scope.projectID : project)
        }
        guard !legacy else { return nil }
        return .init(organizationId: org, projectId: project, repositories: starts.compactMap { start in
            start.branch.map { .init(repository: start.scope.repository, baseBranch: $0) }
        })
    }

    var valid: Bool {
        guard [id, chatID, promptID].allSatisfy({ UUID(uuidString: $0) != nil }),
              let request = Self.request(organizationID, projectID, legacy, starts), request.isValid,
              intent.key == id, let saved = intent.request, let body = intent.body,
              (try? JSONDecoder().decode(CloudWorkspaceCreateRequest.self, from: body)) == saved,
              !ComposerText(text).isBlank || !items.isEmpty else { return false }
        // Older queued legacy posts omitted the project. Keep their bytes and verify
        // the independent project identity in the frozen selection at delivery.
        let old = legacy && saved.projectId == nil && saved == CloudWorkspaceCreateRequest(
            organizationId: organizationID, repository: request.repository, baseBranch: request.baseBranch)
        return (saved == request || old) && SharedInbox.accepts(text, items: items)
    }
}

extension CloudAgentOptions {
    /// Only unspecified settings may inherit a new workspace default.
    public func sharedChoice(_ wanted: AgentChoice?) -> AgentChoice? {
        guard let wanted, let resolved = choice(preferring: wanted),
              resolved.agent == wanted.agent, resolved.model == wanted.model,
              wanted.effort == nil || resolved.effort == wanted.effort,
              wanted.speed == nil || resolved.speed == wanted.speed else { return nil }
        return resolved
    }
}
