import Foundation

/// The selected head and an optional explicit destination. A title or URL is never part of a saved choice.
public struct NewSessionStart: Codable, Equatable, Sendable {
    public struct Scope: Codable, Hashable, Sendable {
        public let organizationID: String
        public let projectID: String?
        public let repositoryID: String?
        public let repository: String

        public init(organizationID: String, projectID: String?, repository: String, repositoryID: String? = nil) {
            self.organizationID = organizationID
            self.projectID = projectID
            self.repository = repository
            self.repositoryID = repositoryID
        }

        public func accepts(_ name: String?) -> Bool {
            !repository.split(separator: "/").contains(where: { $0 == "." || $0 == ".." })
                && CloudWorkspaceCreateRequest(organizationId: organizationID, repository: repository, baseBranch: name).isValid
        }
    }

    public let scope: Scope
    public private(set) var branch: String?
    public private(set) var pullNumber: Int?
    private var pullBase: String?
    public private(set) var destination: String?
    public private(set) var missingBranch: String?

    public init(scope: Scope, selected: String?) {
        self.scope = scope
        branch = selected
    }

    /// The legacy directory can become a single unambiguous project. A migrated pull
    /// still needs a fresh open-list match under the new repository identity.
    public func migrated(to key: Scope) -> Self? {
        guard key.organizationID == scope.organizationID, key.projectID != nil,
              scope.projectID == nil || scope.projectID == key.projectID,
              scope.repositoryID == nil || scope.repositoryID == key.repositoryID,
              scope.repository.lowercased() == key.repository.lowercased() else { return nil }
        var next = Self(scope: key, selected: branch)
        next.destination = destination
        next.pullNumber = pullNumber
        next.pullBase = pullBase
        next.missingBranch = missingBranch
        return next
    }

    public func target(defaultBranch: String?) -> String? {
        destination ?? pullBase ?? branch ?? defaultBranch
    }

    public func suffix(defaultBranch: String?) -> String? {
        if let pullNumber { return "#\(pullNumber)" }
        return branch == defaultBranch ? nil : branch
    }

    public func choosing(_ name: String) -> Self {
        var next = Self(scope: scope, selected: name)
        next.destination = destination
        return next
    }

    public func inheriting(_ defaultBranch: String?) -> Self {
        guard pullNumber == nil, branch == defaultBranch else { return self }
        var next = self
        next.branch = nil
        return next
    }

    public func selects(_ pull: Pull) -> Bool {
        scope == pull.scope && pullNumber == pull.number && branch == pull.head && pullBase == pull.base
    }

    public func choosing(_ pull: Pull) -> Self {
        guard scope == pull.scope else { return self }
        var next = choosing(pull.head)
        next.pullNumber = pull.number
        next.pullBase = pull.base
        return next
    }

    public func merging(into name: String) -> Self {
        var next = self
        next.destination = name
        return next
    }

    public struct Plan: Equatable, Sendable {
        public let baseBranch: String?
        public let sourceBranch: String?
        public let pendingTarget: String?
    }

    public func plan(in owner: Scope, allowPullRequests: Bool, pulls: Pulls?, defaultBranch: String? = nil) -> Plan? {
        guard owner == scope, missingBranch == nil, scope.accepts(branch), scope.accepts(destination) else { return nil }
        if pullNumber != nil {
            guard allowPullRequests, let pull = pulls?.rows.first(where: selects) else { return nil }
            let target = destination ?? pull.base
            // Equal source and base would create a fresh branch instead of continuing the pull.
            guard target != pull.head else { return nil }
            return Plan(baseBranch: target, sourceBranch: pull.head, pendingTarget: nil)
        }
        guard pullBase == nil else { return nil }
        let base = branch ?? defaultBranch
        guard scope.accepts(base), base != nil || destination == nil else { return nil }
        return Plan(baseBranch: base, sourceBranch: nil, pendingTarget: destination == base ? nil : destination)
    }

    public func missing(status: Int, code: String, repository: String? = nil, branch name: String? = nil,
                        singleRepository: Bool = true) -> String? {
        guard status == 404, code == "repository_branch_not_found" else { return nil }
        if let repository {
            guard repository.lowercased() == scope.repository.lowercased() else { return nil }
        } else if !singleRepository { return nil }
        guard let value = name ?? branch, scope.accepts(value) else { return nil }
        return value
    }

    public func rejected(_ name: String) -> Self {
        var next = self
        next.missingBranch = name
        return next
    }

    public struct Branches: Sendable {
        public let reportedDefault: String?
        private let names: [String]
        private let full: Bool

        public init(_ rows: [CloudSourceBranches.Branch]) throws {
            reportedDefault = rows.first(where: \.isDefault)?.name
            names = rows.map(\.name)
            guard names.count <= 100, Set(names).count == names.count,
                  names.allSatisfy({ !$0.isEmpty && $0.count <= 255 }) else { throw UnreadableList() }
            full = rows.count == 100
        }

        public func permits(_ name: String) -> Bool { full || names.contains(name) }
        public func contains(_ name: String) -> Bool { names.contains(name) }

        public func matches(_ search: String, defaultBranch: String?, allowTyped: Bool = true) -> [String] {
            var ordered = names
            if let first = defaultBranch ?? reportedDefault, !first.isEmpty, full || names.contains(first) {
                ordered.removeAll { $0 == first }
                ordered.insert(first, at: 0)
            }
            guard !search.isEmpty else { return ordered }
            let found = ordered.filter { $0.localizedStandardContains(search) }
            if found.isEmpty, full, allowTyped, !search.contains(where: \.isWhitespace) { return [search] }
            return found
        }
    }

    public struct Pull: Identifiable, Sendable {
        fileprivate let scope: Scope
        public let number: Int
        public let title: String
        public let draft: Bool
        public let head: String
        public let base: String
        public var id: Int { number }
    }

    public struct Pulls: Sendable {
        fileprivate let rows: [Pull]
        public let hasForks: Bool
        fileprivate let completeNumbers: Set<Int>?

        public func confirmsAbsence(of number: Int) -> Bool {
            completeNumbers?.contains(number) == false
        }

        public func matches(_ search: String) -> [Pull] {
            let text = search.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { return rows }
            let number = text.hasPrefix("#") ? String(text.dropFirst()) : text
            return rows.filter {
                $0.title.localizedStandardContains(text) || $0.head.localizedStandardContains(text)
                    || String($0.number).hasPrefix(number)
            }
        }
    }
}

extension RepositoryPullRequests {
    /// A mention can omit its head. Continuing work requires positive evidence of the head repository and both refs.
    public static func starts(_ data: Data, in scope: NewSessionStart.Scope) throws -> NewSessionStart.Pulls {
        guard let items = try JSONDecoder().decode(CloudJSONValue.self, from: data)["pullRequests"]?.array,
              items.count <= 50 else { throw UnreadableList() }
        var forks = false, incomplete = false
        var seen = Set<Int>()
        var rows: [NewSessionStart.Pull] = []
        for item in items {
            if let state = item["state"], state != .string("open") { incomplete = true; continue }
            guard case .integer(let id) = item["number"], let number = Int(exactly: id), number > 0,
                  seen.insert(number).inserted,
                  let draft = item["isDraft"]?.bool, let title = item["title"]?.string, !title.isEmpty,
                  let head = item["headBranch"]?.string, let base = item["baseBranch"]?.string,
                  let repo = item["headRepository"]?.string, !repo.isEmpty else { incomplete = true; continue }
            guard repo.lowercased() == scope.repository.lowercased() else {
                forks = true
                continue
            }
            guard head != base, scope.accepts(head), scope.accepts(base) else { incomplete = true; continue }
            rows.append(.init(scope: scope, number: number, title: title, draft: draft, head: head, base: base))
        }
        guard !rows.isEmpty || forks || !incomplete else { throw UnreadableList() }
        return .init(rows: rows.sorted { $0.number > $1.number }, hasForks: forks,
                     completeNumbers: !incomplete && items.count < 50 ? seen : nil)
    }
}
