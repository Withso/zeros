import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A row of the "#" list.
public struct RepositoryPullRequest: Sendable, Equatable, Identifiable {
    public enum State: Sendable {
        case open, draft, merged, closed

        /// The word at the right side of the row.
        public var word: String {
            switch self {
            case .open: "Open"
            case .draft: "Draft"
            case .merged: "Merged"
            case .closed: "Closed"
            }
        }
    }

    public let number: Int
    public let title: String
    public let state: State
    public let headBranch: String?

    public init(number: Int, title: String, state: State, headBranch: String? = nil) {
        self.number = number
        self.title = title
        self.state = state
        self.headBranch = headBranch
    }

    public var id: Int { number }
    public var pill: ComposerPill { ComposerPill(kind: .pullRequest, value: String(number)) }
}

/// The "#" list: the repository's 50 newest open pull requests, and those of the workspace's own branch in every state,
/// so that the one just merged is there too. Neither request wakes the workspace. The server can't search, and has no
/// list of the repository's merged and closed ones.
public enum RepositoryPullRequests {
    /// GET …/organizations/{org}/github/repositories/{owner}/{name}/pulls, read as the organization's cloud GitHub
    /// connection.
    public static func openRequest(api: URL, organizationID: String, repository: String) throws -> URLRequest {
        let parts = repository.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard CloudWorkspaceCreateRequest(organizationId: organizationID, repository: repository).isValid,
              !parts.contains("."), !parts.contains("..") else { throw URLError(.badURL) }
        let url = api.appending(path: "v1/cloud-v2/organizations").appending(component: organizationID)
            .appending(path: "github/repositories").appending(component: parts[0]).appending(component: parts[1])
            .appending(component: "pulls")
        return try CloudWorkspaceAPI.get(url, queryItems: [URLQueryItem(name: "state", value: "open")])
    }

    /// POST …/workspaces/{id}/github. `repository` names one after the first of a workspace of several; without it the
    /// server reads the first.
    public static func branchRequest(api: URL, workspaceID: String, repository: String? = nil) throws -> URLRequest {
        guard UUID(uuidString: workspaceID) != nil else { throw URLError(.badURL) }
        var request = CloudWorkspaceAPI.request(to: api.appending(path: "v1/cloud-v2/workspaces")
            .appending(component: workspaceID).appending(component: "github"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(BranchBody(repository: repository))
        return request
    }

    private struct BranchBody: Encodable {
        let op = "gh.prList"
        let params = ["state": "all"]
        let repository: String?
    }

    /// The answer to `openRequest`.
    static func open(_ data: Data) throws -> [RepositoryPullRequest] {
        try read(data, "pullRequests") { $0["isDraft"]?.bool == true ? .draft : .open }
    }

    /// The answer to `branchRequest`.
    static func branch(_ data: Data) throws -> [RepositoryPullRequest] {
        try read(data, "result") { fields in
            switch fields["state"]?.string {
            case "ready": .open
            case "draft": .draft
            case "merged": .merged
            case "closed": .closed
            default: nil
            }
        }
    }

    /// A row without a number or a state is left out; an answer without the list is a failure.
    private static func read(_ data: Data, _ list: String, state: (CloudJSONValue) -> RepositoryPullRequest.State?)
        throws -> [RepositoryPullRequest] {
        guard let rows = try JSONDecoder().decode(CloudJSONValue.self, from: data)[list]?.array
        else { throw UnreadableList() }
        return rows.compactMap { row in
            guard let number = row["number"]?.count, number > 0, let state = state(row) else { return nil }
            return RepositoryPullRequest(number: number, title: row["title"]?.string ?? "", state: state,
                                         headBranch: row["headBranch"]?.string)
        }
    }

    /// One list without doubles, the newest at the end: the list stands above the keyboard, so its last row is the one
    /// next to your thumb. The branch's own answer knows more states and wins.
    public static func merged(open: [RepositoryPullRequest], branch: [RepositoryPullRequest])
        -> [RepositoryPullRequest] {
        Dictionary((open + branch).map { ($0.number, $0) }, uniquingKeysWith: { $1 }).values
            .sorted { $0.number < $1.number }
    }

    /// Those whose number starts with the words typed, or whose title holds them; the newest ten, as the Mac shows.
    public static func search(_ pullRequests: [RepositoryPullRequest], _ query: String, limit: Int = 10)
        -> [RepositoryPullRequest] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty else { return pullRequests.suffix(limit) }
        return pullRequests.filter { pullRequest in
            String(pullRequest.number).hasPrefix(query)
                || PathRanking.index(of: query, in: pullRequest.title.lowercased()) != nil
        }.suffix(limit)
    }
}
