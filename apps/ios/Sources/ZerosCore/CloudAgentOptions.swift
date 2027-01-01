import Foundation

/// GET /v1/cloud-v2/workspaces/{id}/agent-options: what a send to this workspace may name in agentId, model, effort and
/// permissionMode. The server reads it from its database, so it never wakes the workspace. Ids stay strings so a newer
/// server's agent or mode decodes; offer an agent only when `available`.
public struct CloudAgentOptions: Codable, Sendable, Equatable {
    /// Supplied only to the person whose plan pays for this provider.
    public struct Usage: Codable, Sendable, Equatable {
        public struct Window: Codable, Sendable, Equatable {
            public let id: String
            public let usedPercent: Double?
            public let resetsAt: Int?
            public let observedAt: Int
            public let cycleId: String?
        }
        public let provider: String
        public let windows: [Window]?
    }

    public struct Model: Codable, Sendable, Equatable {
        public let id: String
        public let label: String
        /// Ordered low to high; empty when the model takes no effort.
        public let effortLevels: [String]
        public let defaultEffort: String?
        public let supportsFast: Bool?
    }

    public struct Agent: Codable, Sendable, Equatable {
        public let id: String
        public let name: String
        /// The workspace can run this agent and at least one model is selectable.
        public let available: Bool
        public let defaultModel: String?
        public let models: [Model]
        public let usage: Usage?
    }

    public struct PermissionMode: Codable, Sendable, Equatable {
        public let id: String
        public let label: String
    }

    public let workspaceId: String
    public let agents: [Agent]
    public let permissionModes: [PermissionMode]
    public let defaultPermissionMode: String

    public var availableAgents: [Agent] { agents.filter { $0.available && !$0.models.isEmpty } }
}

/// What a send runs with, picked from a workspace's agent options. Ids are the server's.
public struct AgentChoice: Sendable, Equatable, Codable {
    public var agent: String
    public var model: String
    public var effort: String?
    public var speed: CloudPromptSpeed?
    public var permissionMode: String

    public init(agent: String, model: String, effort: String? = nil, speed: CloudPromptSpeed? = nil, permissionMode: String) {
        self.agent = agent
        self.model = model
        self.effort = effort
        self.speed = speed
        self.permissionMode = permissionMode
    }
}

extension CloudAgentOptions {
    /// Agents this app can send with: available, with a model, and an id this version knows.
    public var offeredAgents: [Agent] { availableAgents.filter { CloudAgentID(rawValue: $0.id) != nil } }

    /// Agents the organization has but can't use from here, shown as not set up.
    public var unofferedAgents: [Agent] { agents.filter { agent in !offeredAgents.contains { $0.id == agent.id } } }

    /// A missing explicit choice must reach the queue unchanged so it can ask before posting.
    public func requested(_ preferred: AgentChoice?, keeping saved: String?) -> AgentChoice? {
        if let preferred, saved == nil || saved == preferred.agent,
           missing(agent: preferred.agent, model: preferred.model) != nil { return preferred }
        return choice(preferring: preferred, keepingAgent: saved)
    }

    public func missing(agent: String, model: String?) -> String? {
        guard let offered = offeredAgents.first(where: { $0.id == agent }) else { return ChatSendQueue.missingAgent }
        if let model, !model.isEmpty, !offered.models.contains(where: { $0.id == model }) { return ChatSendQueue.missingModel }
        return nil
    }

    /// The nearest valid choice to `preferred`: each part is kept while the options still allow it, else falls back to
    /// the agent's or model's default. Nil when no agent can be offered.
    public func choice(preferring preferred: AgentChoice?) -> AgentChoice? {
        let offered = offeredAgents
        guard let agent = offered.first(where: { $0.id == preferred?.agent }) ?? offered.first else { return nil }
        let keepsAgent = agent.id == preferred?.agent
        guard let model = agent.models.first(where: { keepsAgent && $0.id == preferred?.model })
            ?? agent.models.first(where: { $0.id == agent.defaultModel }) ?? agent.models.first else { return nil }
        let keepsModel = keepsAgent && model.id == preferred?.model
        let effort = model.effortLevels.first { keepsModel && $0 == preferred?.effort }
            ?? model.defaultEffort.flatMap { model.effortLevels.contains($0) ? $0 : nil }
        let mode = permissionModes.first { $0.id == preferred?.permissionMode }?.id ?? defaultPermissionMode
        // An earlier queued message can turn Fast on. Only older servers omit supportsFast.
        let speed: CloudPromptSpeed? = switch model.supportsFast {
        case true?: keepsModel ? preferred?.speed ?? .off : .off
        case false?: .off
        case nil: nil
        }
        return AgentChoice(agent: agent.id, model: model.id, effort: effort, speed: speed, permissionMode: mode)
    }

    /// A chat keeps the agent it started with: the server refuses another one (chat_agent_mismatch). With a saved
    /// agent, only that agent's models, efforts and modes are chosen; nil when the workspace no longer offers it.
    public func choice(preferring preferred: AgentChoice?, keepingAgent saved: String?) -> AgentChoice? {
        guard let saved else { return choice(preferring: preferred) }
        guard offeredAgents.contains(where: { $0.id == saved }) else { return nil }
        guard let preferred, preferred.agent == saved else {
            return choice(preferring: AgentChoice(agent: saved, model: "", permissionMode: preferred?.permissionMode ?? ""))
        }
        return choice(preferring: preferred)
    }

    public func agent(_ id: String) -> Agent? { agents.first { $0.id == id } }
    public func model(_ choice: AgentChoice) -> Model? { agent(choice.agent)?.models.first { $0.id == choice.model } }
}
