import Foundation
import ZerosCore

/// The immutable destination for the waiting message IDs. The field can already hold a different draft.
nonisolated struct NewSessionProjectReceipt: Codable, Sendable {
    let intent: CloudCreateIntent
    let project: CloudProject?
    let branch: String?
    let agentName: String?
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

    func replacingAgent(with choice: AgentChoice, name: String) -> Self {
        var next = Self(intent, project: project, branch: branch, agentName: name, choice: choice)
        next.correctionWorkspaceID = correctionWorkspaceID
        return next
    }

    func matches(_ project: CloudProject) -> Bool {
        guard let request = intent.request else { return false }
        if let id = request.projectId { return id == project.id }
        return project.repositories.count == 1 &&
            project.repositories.first?.repository.caseInsensitiveCompare(request.repository) == .orderedSame
    }
}
