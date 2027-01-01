import Foundation

public struct CloudWorkspaceCreateRequest: Codable, Sendable, Equatable {
    public struct Base: Codable, Sendable, Equatable {
        public let repository: String
        public let baseBranch: String
    }

    public let organizationId: String
    private let single: String?
    public let baseBranch: String?
    public let sourceBranch: String?
    public let projectId: String?
    public let repositories: [Base]?

    /// For the pending session's label only. A project with several checkouts has no single repository on the wire.
    public var repository: String { single ?? repositories?.first?.repository ?? "" }

    public init(organizationId: String, repository: String, baseBranch: String? = nil, projectId: String? = nil,
                sourceBranch: String? = nil) {
        self.organizationId = organizationId
        self.single = repository
        self.sourceBranch = sourceBranch
        self.baseBranch = baseBranch
        self.projectId = projectId
        self.repositories = nil
    }

    init(organizationId: String, projectId: String, repositories: [Base]) {
        self.organizationId = organizationId
        self.projectId = projectId
        self.repositories = repositories
        self.baseBranch = nil
        self.single = nil
        self.sourceBranch = nil
    }

    public var isValid: Bool {
        guard UUID(uuidString: organizationId) != nil else { return false }
        if let projectId, UUID(uuidString: projectId) == nil { return false }
        if let sourceBranch {
            guard let single, let baseBranch, sourceBranch != baseBranch,
                  Self.valid(single, baseBranch: sourceBranch) else { return false }
        }
        if let single { return repositories == nil && Self.valid(single, baseBranch: baseBranch) }
        guard let repositories, projectId != nil, baseBranch == nil, repositories.count <= 10,
              Set(repositories.map { $0.repository.lowercased() }).count == repositories.count else { return false }
        return repositories.allSatisfy { Self.valid($0.repository, baseBranch: $0.baseBranch) }
    }

    private static func valid(_ repository: String, baseBranch: String?) -> Bool {
        let parts = repository.split(separator: "/", omittingEmptySubsequences: false)
        guard repository.count <= 200, parts.count == 2,
              parts.allSatisfy({ !$0.isEmpty && Self.only($0, extra: "_.-") }) else { return false }
        guard let baseBranch else { return true }
        return !baseBranch.isEmpty && baseBranch.count <= 255 && !baseBranch.hasPrefix("refs/") && !baseBranch.hasPrefix("-")
            && !baseBranch.contains("..") && !baseBranch.contains("//") && !baseBranch.hasSuffix(".lock")
            && Self.only(baseBranch, extra: "._/-")
    }

    /// ASCII letters and digits, plus the given punctuation.
    private static func only(_ text: some StringProtocol, extra: String) -> Bool {
        text.unicodeScalars.allSatisfy { scalar in
            scalar.isASCII && (CharacterSet.alphanumerics.contains(scalar) || extra.unicodeScalars.contains(scalar))
        }
    }

    private enum CodingKeys: String, CodingKey {
        case organizationId, single = "repository", baseBranch, sourceBranch, projectId, repositories
    }
}

public struct CloudWorkspaceCreateReply: Codable, Sendable {
    public let workspace: CloudWorkspaceDocument
    /// The one sentence naming submodules the create skipped; absent when none.
    public let submoduleNotice: String?
    public let unreadableSubmoduleCount: Int?
}

/// GET /v1/cloud-v2/organizations/{org}/github/repositories/{owner}/{name}/branches, read as the organization's cloud
/// GitHub connection: at most 100 branches.
public struct CloudSourceBranches: Codable, Sendable {
    public struct Branch: Codable, Sendable, Hashable {
        public let name: String
        public let isDefault: Bool

        public init(name: String, isDefault: Bool) {
            self.name = name
            self.isDefault = isDefault
        }
    }

    public let branches: [Branch]
}

/// One create the person asked for. A retry of the same request reuses its key, so the server answers with the
/// workspace it already made instead of making a second; a changed request gets a new key. It is saved before the
/// request leaves, so a retry after the app was closed mid-create reuses the key too.
public struct CloudCreateIntent: Codable, Sendable, Equatable {
    public private(set) var request: CloudWorkspaceCreateRequest?
    public private(set) var key: String?
    public private(set) var body: Data?

    public init() {}

    public mutating func key(for request: CloudWorkspaceCreateRequest, fresh: () -> String) -> String {
        if let key, self.request == request { return key }
        let next = fresh()
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        body = try? encoder.encode(request)
        self.request = request
        key = next
        return next
    }

    /// The server made the workspace: the next try is a new create.
    public mutating func finish() {
        request = nil
        key = nil
        body = nil
    }
}

/// Where the organization's unfinished create is kept, with the account's other saved data: sign-out and leaving the
/// organization erase it.
public protocol CreateJournal: Sendable {
    func createIntent(_ account: ChatCacheKey.Account, organizationID: String) async throws -> CloudCreateIntent
    /// An intent with no key erases the saved one.
    func save(_ intent: CloudCreateIntent, account: ChatCacheKey.Account, organizationID: String) async throws
}
