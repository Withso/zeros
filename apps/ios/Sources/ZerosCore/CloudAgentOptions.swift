import Foundation

/// GET /v1/cloud-v2/workspaces/{id}/agent-options: what a send to this workspace may name in agentId, model, effort and
/// permissionMode. The server reads it from its database, so it never wakes the workspace. Ids stay strings so a newer
/// server's agent or mode decodes; offer an agent only when `available`.
public struct CloudAgentOptions: Codable, Sendable, Equatable {
    public struct Model: Codable, Sendable, Equatable {
        public let id: String
        public let label: String
        /// Ordered low to high; empty when the model takes no effort.
        public let effortLevels: [String]
        public let defaultEffort: String?
    }

    public struct Agent: Codable, Sendable, Equatable {
        public let id: String
        public let name: String
        /// The workspace can run this agent and at least one model is selectable.
        public let available: Bool
        public let defaultModel: String?
        public let models: [Model]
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
