import Foundation

/// Saved with the create receipt until the handoff has recorded completion.
public struct NewSessionStartTarget: Codable, Equatable, Sendable {
    public struct Key: Codable, Equatable, Sendable {
        public let workspace: ChatCacheKey.Workspace
        public let scope: NewSessionStart.Scope
        public let receipt: String
        public let branch: String

        public init(workspace: ChatCacheKey.Workspace, scope: NewSessionStart.Scope, receipt: String, branch: String) {
            self.workspace = workspace
            self.scope = scope
            self.receipt = receipt
            self.branch = branch
        }
    }

    public enum Action: Equatable, Sendable {
        case read(WorkspaceCall), write(WorkspaceCall), complete, superseded, blocked
    }

    public let key: Key
    private let base: String
    public let target: String
    private enum State: Codable, Sendable { case pending, submitted, complete, superseded }
    private var state = State.pending

    public init?(key: Key, start: NewSessionStart, defaultBranch: String?, verifyingBase: Bool = false) {
        guard key.scope.organizationID == key.workspace.organizationID, !key.receipt.isEmpty,
              !key.branch.isEmpty, !key.workspace.workspaceID.isEmpty,
              let plan = start.plan(in: key.scope, allowPullRequests: false, pulls: nil, defaultBranch: defaultBranch),
              let base = plan.baseBranch, let target = plan.pendingTarget ?? (verifyingBase ? start.destination : nil) else { return nil }
        self.key = key
        self.base = base
        self.target = target
    }

    public private(set) var observed: String?

    /// Only a new, explicit confirmation can authorize a write against a superseding target.
    public func corrected(to name: String) -> Self? {
        guard state != .complete, let current = state == .pending ? base : observed else { return nil }
        let pick = NewSessionStart(scope: key.scope, selected: current).merging(into: name)
        return Self(key: key, start: pick, defaultBranch: nil, verifyingBase: true)
    }

    public var pending: Bool { state == .pending }
    public var submitted: Bool { state == .submitted }

    /// Persist the write boundary before giving the bridge a mutation it cannot safely retry.
    public mutating func willSubmit(for current: Key) -> Bool {
        guard current == key, state == .pending else { return false }
        state = .submitted
        return true
    }

    public func catalog(for current: Key) -> WorkspaceCall? {
        guard current == key else { return nil }
        return .operation("git.repoBranchCatalog", ["workspaceId": .string(key.workspace.workspaceID),
                                                    "repository": .string(key.scope.repository), "fetch": false])
    }

    public func verified(_ catalog: CloudJSONValue, for current: Key) -> Bool {
        current == key && catalog["effectiveBase"]?.string == base && catalog["listedRemote"] == "origin"
            && catalog["branchSource"] == "remote" && catalog["remoteExists"] == true
            && catalog["branches"]?.array?.contains { $0["name"]?.string == target } == true
    }

    /// Consult the running checkout after an interrupted write. A create replay only knows the original base.
    public mutating func next(for current: Key, ready: Bool, checkout: CloudJSONValue? = nil) -> Action {
        guard current == key else { return .blocked }
        guard ready else { return .blocked }
        var params: [String: CloudJSONValue] = ["workspaceId": .string(key.workspace.workspaceID),
                                                "repository": .string(key.scope.repository)]
        guard let checkout else { return .read(.operation("workspace.get", params)) }
        observed = nil
        guard checkout["id"]?.string == key.workspace.workspaceID,
              checkout["repoSlug"]?.string?.lowercased() == key.scope.repository.lowercased(),
              checkout["branch"]?.string == key.branch,
              let actual = checkout["baseBranch"]?.string, !actual.isEmpty else { return .blocked }
        observed = actual
        if actual == target {
            state = .complete
            return .complete
        }
        guard state != .complete, state != .superseded, actual == base else {
            state = .superseded
            return .superseded
        }
        guard state == .pending else { return .blocked }
        params["newTarget"] = .string(target)
        params["rebase"] = false
        return .write(.operation("git.changeTarget", params))
    }

    public mutating func confirm(_ answer: CloudJSONValue, for current: Key) -> Bool {
        guard current == key, state == .pending || state == .submitted, answer["baseBranch"]?.string == target,
              answer["conflicts"] == .array([]) else { return false }
        state = .complete
        return true
    }
}
