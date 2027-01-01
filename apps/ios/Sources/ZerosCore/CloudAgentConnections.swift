import Foundation

public struct CloudAgentConnections: Decodable, Sendable {
    public struct Connection: Decodable, Sendable {
        public struct Health: Decodable, Sendable { let status: String }
        let provider: String
        let models: [String]
        let connected: Bool
        let health: Health
    }
    public let connections: [Connection]

    public var options: CloudAgentOptions { options(using: nil) }

    public func connected(_ provider: String) -> Bool {
        connections.contains { $0.provider == provider && $0.connected && $0.health.status == "ready" }
    }

    public var hasAgent: Bool {
        connections.contains { CloudAgentID(rawValue: $0.provider) != nil && connected($0.provider) && !$0.models.isEmpty }
    }

    /// Connections describe logins. Only workspace options describe the selectable models and their capabilities.
    public func options(using workspace: CloudAgentOptions?) -> CloudAgentOptions {
        if let workspace {
            let agents = workspace.agents.map { agent in
                guard !connected(agent.id) else { return agent }
                return CloudAgentOptions.Agent(id: agent.id, name: agent.name, available: false, defaultModel: nil,
                                               models: [], usage: nil)
            }
            return .init(workspaceId: workspace.workspaceId, agents: agents, permissionModes: workspace.permissionModes,
                         defaultPermissionMode: workspace.defaultPermissionMode)
        }
        let agents = connections.map { connection -> CloudAgentOptions.Agent in
            let id = connection.provider
            let models = connection.models.filter { Self.selectableWithoutWorkspace($0, provider: id) }.map {
                CloudAgentOptions.Model(id: $0, label: AgentNames.model(id: $0), effortLevels: [], defaultEffort: nil, supportsFast: nil)
            }
            let available = connected(id) && !models.isEmpty
            return .init(id: id, name: AgentNames.product(agentID: id, name: id), available: available,
                         defaultModel: nil, models: available ? models : [], usage: nil)
        }
        return .init(workspaceId: "", agents: agents, permissionModes: [], defaultPermissionMode: "")
    }

    /// The connection response omits the liveRequired and newRuntime flags. Before a first workspace,
    /// exclude runtime-dependent families. Never add models or capabilities absent from the response.
    private static func selectableWithoutWorkspace(_ model: String, provider: String) -> Bool {
        switch provider {
        case "codex": return model.hasPrefix("gpt-") && model.dropFirst(4).first?.isNumber == true
        case "claude":
            let slug = model.prefix { $0 != "[" }
            return model.hasPrefix("claude-") && slug != "claude-opus-5-6" && slug != "claude-sonnet-5-6"
        case "cursor":
            return model == "default" || model.hasPrefix("composer-") || (model.hasPrefix("grok-") && model != "grok-4.5")
        default: return false
        }
    }
}
