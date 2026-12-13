import Foundation

/// POST /v1/cloud-v2/workspaces for one repository, as the Mac's cloud create sends it. Without a base branch the
/// server starts from the branch its Cloud Computer installed; the new branch is named by the server.
public struct CloudWorkspaceCreateRequest: Codable, Sendable, Equatable {
    public let organizationId: String
    public let repository: String
    public let baseBranch: String?

    public init(organizationId: String, repository: String, baseBranch: String? = nil) {
        self.organizationId = organizationId
        self.repository = repository
        self.baseBranch = baseBranch
    }

    /// What the server accepts: an "owner/name" repository and a plain branch name, never a full ref.
    public var isValid: Bool {
        let parts = repository.split(separator: "/", omittingEmptySubsequences: false)
        guard UUID(uuidString: organizationId) != nil, repository.count <= 200, parts.count == 2,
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

    private enum CodingKeys: String, CodingKey { case organizationId, repository, baseBranch }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(organizationId, forKey: .organizationId)
        try container.encode(repository, forKey: .repository)
        try container.encodeIfPresent(baseBranch, forKey: .baseBranch)
    }
}

public struct CloudWorkspaceCreateReply: Codable, Sendable {
    public let workspace: CloudWorkspaceDocument
    /// The one sentence naming submodules the create skipped; absent when none.
    public let submoduleNotice: String?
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

    public init() {}

    public mutating func key(for request: CloudWorkspaceCreateRequest, fresh: () -> String) -> String {
        if let key, self.request == request { return key }
        let next = fresh()
        self.request = request
        key = next
        return next
    }

    /// The server made the workspace: the next try is a new create.
    public mutating func finish() {
        request = nil
        key = nil
    }
}

/// Where the organization's unfinished create is kept, with the account's other saved data: sign-out and leaving the
/// organization erase it.
public protocol CreateJournal: Sendable {
    func createIntent(_ account: ChatCacheKey.Account, organizationID: String) async throws -> CloudCreateIntent
    /// An intent with no key erases the saved one.
    func save(_ intent: CloudCreateIntent, account: ChatCacheKey.Account, organizationID: String) async throws
}
