import Foundation
import ZerosCore

/// The immutable destination for the waiting message IDs. The field can already hold a different draft.
nonisolated struct NewSessionProjectReceipt: Codable, Sendable {
    private(set) var intent: CloudCreateIntent
    let project: CloudProject?
    let branch: String?
    let agentName: String?
    var workspace: ChatCacheKey.Workspace?
    var sessionID: String?
    var keepingDraft: Bool?
    var starts: [NewSessionStartSelection]?
    var targets: [String: NewSessionStartTarget]?
    var replacements: [String: String]?
    var targetIssue: NewSessionStartSelection?
    var correctionWorkspaceID: String?
    private let agent: String?
    private let model: String?
    private let effort: String?
    private let speed: CloudPromptSpeed?
    private let permission: String?

    init(_ intent: CloudCreateIntent, project: CloudProject?, branch: String?, agentName: String?, choice: AgentChoice?) {
        self.intent = intent
        self.project = project
        self.branch = branch
        self.agentName = agentName
        agent = choice?.agent
        model = choice?.model
        effort = choice?.effort
        speed = choice?.speed
        permission = choice?.permissionMode
    }

    var choice: AgentChoice? {
        guard let agent, let model else { return nil }
        return AgentChoice(agent: agent, model: model, effort: effort, speed: speed, permissionMode: permission ?? "")
    }

    /// Old receipts stored the exact request and key. Their transport used sorted JSON as well.
    mutating func pinLegacyBody() {
        guard intent.body == nil, let request = intent.request, let key = intent.key else { return }
        var pinned = CloudCreateIntent()
        _ = pinned.key(for: request) { key }
        intent = pinned
    }

    func replacingAgent(with choice: AgentChoice, name: String) -> Self {
        var next = Self(intent, project: project, branch: branch, agentName: name, choice: choice)
        next.workspace = workspace
        next.sessionID = sessionID
        next.keepingDraft = keepingDraft
        next.starts = starts
        next.targets = targets
        next.replacements = replacements
        next.targetIssue = targetIssue
        next.correctionWorkspaceID = correctionWorkspaceID
        return next
    }

    /// The repositories that were picked, in the project's order.
    var picked: [(name: String, number: String?)] {
        if let project { return project.repositories.map { ($0.repository, $0.repositoryId) } }
        if let starts, !starts.isEmpty { return starts.map { ($0.scope.repository, $0.scope.repositoryID) } }
        return (intent.request.map { $0.repositories?.map(\.repository) ?? [$0.repository] } ?? []).map { ($0, nil) }
    }

    /// Whether the workspace holds exactly those. A project keeps the name a repository had when it joined, so one renamed
    /// on GitHub since has another name here. The answer to the create still has the picked name of the first; of the
    /// others only GitHub's number tells, and nil says that it isn't there yet.
    func isHeld(by row: CloudWorkspaceDocument, created: CloudWorkspaceDocument) -> Bool? {
        func same(_ one: String, _ other: String) -> Bool { one.caseInsensitiveCompare(other) == .orderedSame }
        let picked = picked
        let held = row.repositories?.map { ($0.repository, $0.github?.repositoryId) } ?? [(row.repository, row.github?.repositoryId)]
        guard !picked.isEmpty, picked.count == held.count else { return false }
        var certain = true
        for (index, (name, number)) in held.enumerated() where !same(name, picked[index].name) {
            if let number, let expected = picked[index].number {
                guard number == expected else { return false }
            } else if picked.contains(where: { same($0.name, name) }) {
                return false
            } else if index > 0 || !same(created.repository, picked[index].name) {
                guard picked[index].number != nil else { return false }
                certain = false
            }
        }
        return certain ? true : nil
    }

    func matches(_ project: CloudProject) -> Bool {
        guard let request = intent.request else { return false }
        if let id = request.projectId { return id == project.id }
        return project.repositories.count == 1 &&
            project.repositories.first?.repository.caseInsensitiveCompare(request.repository) == .orderedSame
    }
}
