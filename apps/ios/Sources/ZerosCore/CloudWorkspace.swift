import Foundation

public struct CloudWorkspaceListQuery: Codable, Sendable {
    public enum Archived: String, Codable, Sendable { case exclude, include, only }
    private enum MineFlag: String, Codable { case enabled = "1" }
    private enum CodingKeys: String, CodingKey { case organizationId, archived, limit, cursor, mine }

    /// The most workspaces the server puts on one page.
    public static let pageLimit = 200

    public let organizationId: String
    public let archived: Archived
    public let limit: Int
    public let cursor: String?
    public let mine: Bool

    public init(organizationId: String, archived: Archived = .exclude, limit: Int = 50, cursor: String? = nil, mine: Bool = false) {
        self.organizationId = organizationId
        self.archived = archived
        self.limit = min(Self.pageLimit, max(1, limit))
        self.cursor = cursor
        self.mine = mine
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(organizationId: values.decode(String.self, forKey: .organizationId),
                      archived: values.decodeIfPresent(Archived.self, forKey: .archived) ?? .exclude,
                      limit: values.decodeIfPresent(Int.self, forKey: .limit) ?? 50,
                      cursor: values.decodeIfPresent(String.self, forKey: .cursor),
                      mine: values.decodeIfPresent(MineFlag.self, forKey: .mine) != nil)
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(organizationId, forKey: .organizationId)
        try values.encode(archived, forKey: .archived)
        try values.encode(limit, forKey: .limit)
        try values.encodeIfPresent(cursor, forKey: .cursor)
        if mine { try values.encode(MineFlag.enabled, forKey: .mine) }
    }

    public var queryItems: [URLQueryItem] {
        var items = [URLQueryItem(name: "organizationId", value: organizationId),
                     URLQueryItem(name: "archived", value: archived.rawValue), URLQueryItem(name: "limit", value: String(limit))]
        if let cursor { items.append(URLQueryItem(name: "cursor", value: cursor)) }
        if mine { items.append(URLQueryItem(name: "mine", value: "1")) }
        return items
    }

    public func request(to endpoint: URL) throws -> URLRequest {
        try CloudWorkspaceAPI.get(endpoint, queryItems: queryItems)
    }

    public func workspaces(in page: CloudWorkspaceListResponse) -> [CloudWorkspaceDocument] {
        // Personal organizations fall through to an unfiltered, unpaged creator list.
        guard page.teamSharing == nil, archived != .include else { return page.workspaces }
        return page.workspaces.filter { ($0.archivedAt != nil) == (archived == .only) }
    }

    public func continuation(after page: CloudWorkspaceListResponse) -> Self? {
        page.nextCursor.map { Self(organizationId: organizationId, archived: archived, limit: limit, cursor: $0, mine: mine) }
    }
}

public struct CloudWorkspaceListResponse: Codable, Sendable {
    public let workspaces: [CloudWorkspaceDocument]
    public let retention: Bool?
    public let teamSharing: Int?
    public let nextCursor: String?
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

public enum CloudViewerRole: String, Codable, Sendable { case creator, admin, member }

public enum CloudWorkspaceAccess: Sendable, Equatable {
    case available(execute: Bool, manage: Bool)
    case unavailableInThisVersion

    public var allowsExecution: Bool {
        if case .available(let execute, _) = self { return execute }
        return false
    }

    public var allowsManagement: Bool {
        if case .available(_, let manage) = self { return manage }
        return false
    }

    public var allowsRetry: Bool { self != .unavailableInThisVersion }
}

public struct CloudWorkspaceDocument: Codable, Sendable {
    public let id: String
    public let organizationId: String
    public let creatorUserId: String?
    public let readOnly: Bool?
    public let canExecute: Bool?
    /// Active shared execution needs the acting user's identity for each turn.
    public let teamWriting: Int?
    public let canManage: Bool?
    public let viewerRole: CloudResponseValue<CloudViewerRole>?
    /// Whether you follow this workspace and whether you pinned it. Only with team sharing.
    public let following: Bool?
    public let pinned: Bool?

    public func access(for viewerID: String) -> CloudWorkspaceAccess {
        guard creatorUserId != nil else { return .unavailableInThisVersion }
        // Personal creator documents lack sharing flags; inactive team writing omits canExecute.
        let creator = creatorUserId == viewerID
        return .available(execute: readOnly != true && (canExecute ?? creator), manage: canManage ?? creator)
    }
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
    public let personStoppedAt: String?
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
    /// Only where the server runs the sleep rules. Without it a workspace wakes as before them.
    public let wakesOnUseUntil: CloudWakesOnUse?
}

/// Whether using a sleeping workspace wakes it. `never` says nothing about its state: the server also sends it while the
/// workspace runs, starts or failed.
public enum CloudWakesOnUse: Codable, Sendable, Equatable {
    case until(String)
    case never

    public init(from decoder: any Decoder) throws {
        let value = try decoder.singleValueContainer()
        self = try value.decodeNil() ? .never : .until(value.decode(String.self))
    }

    public func encode(to encoder: any Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .until(let time): try value.encode(time)
        case .never: try value.encodeNil()
        }
    }
}

extension KeyedDecodingContainer {
    /// Swift's own reads a null as no field, and here those are two answers.
    func decodeIfPresent(_ type: CloudWakesOnUse.Type, forKey key: Key) throws -> CloudWakesOnUse? {
        try contains(key) ? decode(type, forKey: key) : nil
    }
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
