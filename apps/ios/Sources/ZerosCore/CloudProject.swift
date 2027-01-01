import Foundation

public struct CloudProjectList: Codable, Sendable, Equatable {
    public let projects: [CloudProject]

    public init(projects: [CloudProject]) { self.projects = projects }

    public func valid(for owner: String) -> Bool {
        Set(projects.map(\.id)).count == projects.count && projects.allSatisfy { project in
            project.organizationId == owner && UUID(uuidString: project.id) != nil
                && ["organization", "personal"].contains(project.level) && !project.name.isEmpty
                && (1...10).contains(project.repositories.count)
                && Set(project.repositories.map(\.repositoryId)).count == project.repositories.count
                && Set(project.repositories.map { $0.repository.lowercased() }).count == project.repositories.count
                && project.repositories.allSatisfy {
                    !$0.repositoryId.isEmpty && CloudWorkspaceCreateRequest(organizationId: owner, repository: $0.repository).isValid
                }
        }
    }
}

public struct CloudProject: Codable, Identifiable, Sendable, Equatable {
    public struct Repository: Codable, Identifiable, Sendable, Equatable {
        public var id: String { repositoryId }
        public let repositoryId: String
        public let repository: String
        public let defaultBranch: String?
    }

    public let id: String
    public let organizationId: String
    public let name: String
    public let level: String
    public let readyCopy: String?
    public let repositories: [Repository]

    public func sameSources(as other: Self) -> Bool {
        id == other.id && organizationId == other.organizationId &&
            repositories.elementsEqual(other.repositories) {
                $0.repositoryId == $1.repositoryId && $0.repository == $1.repository
            }
    }

    public func request(bases: [String: String]) -> CloudWorkspaceCreateRequest {
        if repositories.count == 1, let row = repositories.first {
            return .init(organizationId: organizationId, repository: row.repository,
                         baseBranch: bases[row.repository] ?? row.defaultBranch, projectId: id)
        }
        // A named top-level repository can select just that checkout during the transition to projects.
        // Without a known base the server resolves the repository's default itself.
        let overrides = repositories.compactMap { row -> CloudWorkspaceCreateRequest.Base? in
            guard let base = bases[row.repository] ?? row.defaultBranch else { return nil }
            return .init(repository: row.repository, baseBranch: base)
        }
        return .init(organizationId: organizationId, projectId: id, repositories: overrides)
    }
}
