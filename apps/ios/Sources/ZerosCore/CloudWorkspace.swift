import Foundation

public struct CloudWorkspaceListQuery: Codable, Sendable {
    public let organizationId: String

    public init(organizationId: String) {
        self.organizationId = organizationId
    }

    public var queryItems: [URLQueryItem] {
        [URLQueryItem(name: "organizationId", value: organizationId)]
    }
}

public struct CloudWorkspaceListResponse: Codable, Sendable {
    public let workspaces: [CloudWorkspaceDocument]
    public let retention: Bool?
}

public struct CloudWorkspaceResponse: Codable, Sendable {
    public let workspace: CloudWorkspaceDocument
    public let teamSharing: Int?
    public let teamOwnership: Int?
}

public enum CloudWorkspaceState: String, Codable, Sendable {
    case creating
    case running
    case stopping
    case stopped
    case starting
    case deleting
    case deleted
    case failed
}

public enum CloudAgentID: String, Codable, Sendable {
    case codex
    case claude
    case cursor
}

public struct CloudWorkspaceDocument: Codable, Sendable {
    public let id: String
    public let organizationId: String
    public let creatorUserId: String?
    public let createdBySessionId: String?
    public let name: String
    public let number: Int?
    public let title: String?
    public let repository: String
    public let branch: String
    public let baseBranch: String
    public let state: CloudResponseValue<CloudWorkspaceState>
    public let boatSandboxId: String?
    public let computerBuildId: String?
    public let errorCode: String?
    public let activeAt: String?
    public let archivedAt: String?
    public let createdAt: String
    public let updatedAt: String
    public let setup: CloudSetupStatus?
    public let agentCost: CloudWorkspaceAgentCost?
    public let sourcePending: Bool?
    public let sourceExisting: Bool?
    public let recoverable: Bool?
    public let privateOwnerUserId: String?
    public let projectId: String?
    public let checkoutFolder: String?
    public let folder: String?
    public let lostWork: CloudWorkspaceLostWork?
    public let unrestoredSubmodules: [CloudWorkspaceUnrestoredSubmodule]?
    public let preparing: String?
    public let keep: Bool?
    public let archiveReason: String?
    public let machineExpectedGoneAt: CloudWorkspaceMachineExpectedGoneAt?
    public let backupRemovalAt: String?
    public let restores: String?
    public let checkoutPath: String?
    public let githubUnavailableReason: String?
    public let github: CloudGithubRepositoryState?
    public let root: String?
    public let repositories: [CloudWorkspaceRepository]?
    public let project: CloudWorkspaceProject?
    public let placement: String
    public let version: Int
    public let chatEdits: Int?
    public let capabilities: CloudWorkspaceCapabilities
}

public struct CloudSetupStatus: Codable, Sendable {
    public let state: String
    public let startedAt: Int
    public let finishedAt: Int?
    public let exitCode: Int?
    public let reason: String?
}

public struct CloudWorkspaceAgentCost: Codable, Sendable {
    public let totalUsd: Double
    public let estimated: Bool
}

public struct CloudWorkspaceLostWork: Codable, Sendable {
    public let restored: String
    public let stoppedAt: String
}

public struct CloudWorkspaceUnrestoredSubmodule: Codable, Sendable {
    public let path: String
    public let reason: String
    public let since: String
}

public struct CloudWorkspaceMachineExpectedGoneAt: Codable, Sendable {
    public let at: String
    public let estimate: Bool
}

public struct CloudGithubRepositoryState: Codable, Sendable {
    public let repositoryId: String
    public let branch: String?
    public let baseBranch: String
    public let headSha: String?
    public let prNumber: Int?
    public let prState: String?
    public let prUrl: String?
}

public struct CloudWorkspaceRepository: Codable, Sendable {
    public let repository: String
    public let checkoutPath: String
    public let branch: String
    public let baseBranch: String
    public let github: CloudGithubRepositoryState?
    public let setup: CloudSetupStatus?
    public let environment: CloudWorkspaceEnvironment?
}

public struct CloudWorkspaceEnvironment: Codable, Sendable {
    public let state: String
    public let errorCode: String?
}

public struct CloudWorkspaceProject: Codable, Sendable {
    public let id: String
    public let name: String
}

public struct CloudWorkspaceCapabilities: Codable, Sendable {
    public let design: Bool
    public let browser: Bool
    public let simulators: Bool
    public let terminal: Bool
    public let files: Bool
    public let git: Bool
    public let agents: [CloudResponseValue<CloudAgentID>]
    public let promptOutbox: Int?
    public let githubPullRequests: Int?
    public let mcp: Int?
}
