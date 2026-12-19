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

nonisolated enum WorkspaceDetail: Sendable, Codable {
    case available(CloudWorkspaceDocument)
    case unavailableInThisVersion
}

nonisolated struct CloudRefusal: Error {
    let status: Int
    let code: String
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

/// What a list shows beside its rows, as on the board: repository chips to narrow it, and, under Working, the
/// workspaces that finished lately.
nonisolated enum ListExtras {
    /// How far back "Recently finished" reaches, and how many rows it keeps.
    static let recentWindow: TimeInterval = 24 * 60 * 60
    static let recentLimit = 5

    /// Each repository once, in the order its first row shows. None when there is only one: a chip would change nothing.
    static func repositories(_ repositories: [String]) -> [String] {
        var seen = Set<String>()
        let order = repositories.filter { seen.insert($0).inserted }
        return order.count > 1 ? order : []
    }

    /// Rows that are no longer working and were last active within a day, newest first, at most five.
    static func recentlyFinished<Row>(_ rows: [Row], working: (Row) -> Bool, activity: (Row) -> Date?, now: Date) -> [Row] {
        let since = now.addingTimeInterval(-recentWindow)
        let recent = rows.compactMap { row -> (Row, Date)? in
            guard !working(row), let date = activity(row), date >= since, date <= now.addingTimeInterval(60) else { return nil }
            return (row, date)
        }
        return recent.sorted { $0.1 > $1.1 }.prefix(recentLimit).map(\.0)
    }
}
