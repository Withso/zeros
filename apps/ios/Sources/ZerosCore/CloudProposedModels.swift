import Foundation

public struct CloudModelIdentifier: Codable, Sendable, Equatable {
    public let agentId: String
    public let model: String

    public init(agentId: String, model: String) {
        self.agentId = agentId
        self.model = model
    }
}

// Proposed document types only; no v1 route currently serves them.
public struct ProposedWorkspaceModelCatalog: Codable, Sendable {
    public let revision: Int
    public let models: [CloudModelIdentifier]
}

public struct ProposedPersonModelFavorites: Codable, Sendable {
    public let revision: Int
    public let models: [CloudModelIdentifier]
}

public struct ProposedCloudModelDocuments: Codable, Sendable {
    public let catalog: ProposedWorkspaceModelCatalog?
    public let favorites: ProposedPersonModelFavorites?
}
