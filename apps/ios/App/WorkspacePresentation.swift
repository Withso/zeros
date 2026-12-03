import Foundation
import ZerosCore

enum WorkspaceSort: Hashable { case activity, creation }

extension CloudWorkspaceDocument {
    var activityDate: Date? { Self.instant(activeAt) ?? Self.instant(createdAt) }

    static func instant(_ string: String?) -> Date? {
        guard let string else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(string))
            ?? (try? Date.ISO8601FormatStyle().parse(string))
    }
}

nonisolated enum WorkspaceDetail: Sendable {
    case available(CloudWorkspaceDocument)
    case unavailableInThisVersion
}

nonisolated struct CloudRefusal: Error {
    let status: Int
    let body: CloudErrorResponse
}

nonisolated enum RepositoryAvailability: Sendable {
    case listing(RepositoryListing), rebuildRequired, preparing
}

nonisolated struct RepositoryListing: Decodable, Sendable {
    let repositories: [RepositoryChoice]?
}

nonisolated struct RepositoryChoice: Decodable, Identifiable, Sendable {
    var id: String { repository }
    let repository: String
    let defaultBranch: String?
    let level: String?
    let projectId: String?
    let readyCopy: String?
}
