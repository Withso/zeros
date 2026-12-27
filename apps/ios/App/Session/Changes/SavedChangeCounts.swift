import Foundation
import ZerosCore

/// One complete comparison per workspace. Keep the totals, never the paths or the contents.
nonisolated struct SavedChangeCounts: Codable, Sendable {
    struct Comparison: Codable, Equatable, Sendable {
        struct Checkout: Codable, Equatable, Sendable {
            let repository: String
            let id: String?
            let branch: String
            let base: String
            let currentBranch: String
            let currentBase: String

            init(_ repository: String, _ branch: String, _ base: String, _ github: CloudGithubRepositoryState?) {
                self.repository = repository
                id = github?.repositoryId
                self.branch = branch
                self.base = base
                currentBranch = github?.branch ?? branch
                currentBase = github?.baseBranch ?? base
            }
        }

        let build: String?
        let primary: Checkout
        let repositories: [Checkout]

        init(_ row: CloudWorkspaceDocument) {
            build = row.computerBuildId
            primary = Checkout(row.repository, row.branch, row.baseBranch, row.github)
            repositories = (row.repositories ?? []).map { Checkout($0.repository, $0.branch, $0.baseBranch, $0.github) }
                .sorted { $0.repository < $1.repository }
        }
    }

    let comparison: Comparison
    let files: [String: Int]
    var total: Int { files.values.reduce(0, +) }

    init(_ changes: WorkspaceChanges, for comparison: Comparison) {
        self.comparison = comparison
        files = Dictionary(grouping: changes.files) { $0.repository ?? comparison.primary.repository }.mapValues(\.count)
    }
}

extension SavedCopy {
    @concurrent func changeCounts(_ id: String) async -> SavedChangeCounts? {
        let scope = SavedReadScope.workspace(organizationID: owner.organizationID, workspaceID: id)
        guard let read = try? await journal.savedRead("changeCounts", in: scope, of: owner.account) else { return nil }
        return try? JSONDecoder().decode(SavedChangeCounts.self, from: read.value)
    }

    @concurrent func save(_ counts: SavedChangeCounts, of id: String, at date: Date) async {
        let scope = SavedReadScope.workspace(organizationID: owner.organizationID, workspaceID: id)
        guard let value = try? JSONEncoder().encode(counts) else { return }
        try? await journal.save([SavedReadChange("changeCounts", in: scope, value: value)], of: owner.account, at: date)
    }
}
