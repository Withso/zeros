import Foundation
import ZerosCore

/// One complete comparison per workspace. Keep the totals, never the paths or the contents.
nonisolated struct SavedChangeCounts: Codable, Sendable {
    struct Comparison: Codable, Equatable, Sendable {
        struct Checkout: Codable, Equatable, Sendable {
            let repository: String
            let id: String?
            let branch: String?
            let baseBranch: String

            init(_ repository: String, _ branch: String, _ base: String, _ github: CloudGithubRepositoryState?) {
                self.repository = repository
                id = github?.repositoryId
                // Only an absent report falls back to the provisioned branch. A reported nil means detached HEAD.
                self.branch = if let github { github.branch } else { branch }
                baseBranch = github?.baseBranch ?? base
            }
        }

        let build: String?
        let primary: Checkout
        let repositories: [String: Checkout]

        init(_ row: CloudWorkspaceDocument) {
            build = row.computerBuildId
            let all = row.repositories ?? []
            let first = all.first { $0.repository == row.repository }
            primary = Checkout(row.repository, row.branch, row.baseBranch, row.github ?? first?.github)
            var others: [String: Checkout] = [:]
            for repo in all where repo.repository != row.repository {
                others[repo.repository] = Checkout(repo.repository, repo.branch, repo.baseBranch, repo.github)
            }
            repositories = others
        }

        var attached: Bool { primary.branch != nil && repositories.values.allSatisfy { $0.branch != nil } }

        func checkout(of repository: String?) -> Checkout? {
            guard let repository, repository != primary.repository else { return primary }
            return repositories[repository]
        }

        func base(of repository: String?) -> String? { checkout(of: repository)?.baseBranch }
    }

    let comparison: Comparison
    let files: [String: Int]
    var total: Int { files.values.reduce(0, +) }

    /// Deduplicate, group and sort once, away from the screen. Count those same files without another flat list.
    @concurrent static func count(_ files: [ChangedFile], for comparison: Comparison) async -> (WorkspaceChanges, Self, SessionPillLines) {
        let list = WorkspaceChanges(files)
        var totals: [String: Int] = [:]
        for folder in list.folders {
            for file in folder.files { totals[file.repository ?? comparison.primary.repository, default: 0] += 1 }
        }
        return (list, Self(comparison: comparison, files: totals), SessionPillLines(list))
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
        #if DEBUG
        if FixtureTransport.changeCount { for await _ in FixtureTransport.allowCountSave.stream {} }
        #endif
        do { try await journal.save([SavedReadChange("changeCounts", in: scope, value: value)], of: owner.account, at: date) }
        catch { return }
        #if DEBUG
        if FixtureTransport.changeCount { FixtureTransport.countSaved.continuation.finish() }
        #endif
    }
}
