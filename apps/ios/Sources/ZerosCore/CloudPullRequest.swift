import Foundation

/// One request about a workspace's pull request. The server asks GitHub with the workspace's connection, so it works while
/// the workspace sleeps and never wakes it.
public struct CloudGithubCall: Encodable, Equatable, Sendable {
    public enum Op: String, Encodable, Sendable {
        case sync = "gh.prSync", get = "gh.prGet", checks = "gh.prChecks", merge = "gh.prMerge"
        case commits = "gh.prCommits", log = "gh.prCheckLog", annotations = "gh.prCheckAnnotations", markReady = "gh.prMarkReady"
        case inlineReview = "gh.prInlineReview", reviews = "gh.prReviews"
    }

    public enum MergeMethod: String, Codable, Sendable { case squash, rebase, merge }

    struct Params: Encodable, Equatable, Sendable {
        var prNumber: Int?
        var headSha: String?
        var baseSha: String?
        var checkRunId: Int?
        var method: MergeMethod?
    }

    public let op: Op
    let params: Params
    /// What the last read said about the pull request. The server refuses the change when it no longer holds.
    public let expected: CloudGithubAuthority?
    /// Which repository, in a workspace with several.
    public let repository: String?

    public static func sync(repository: String? = nil) -> Self { Self(op: .sync, params: Params(), expected: nil, repository: repository) }

    public static func get(_ number: Int, repository: String? = nil) -> Self {
        Self(op: .get, params: Params(prNumber: number), expected: nil, repository: repository)
    }

    public static func checks(_ number: Int, repository: String? = nil) -> Self {
        Self(op: .checks, params: Params(prNumber: number), expected: nil, repository: repository)
    }

    public static func inlineReview(_ number: Int, repository: String? = nil) -> Self {
        Self(op: .inlineReview, params: Params(prNumber: number), expected: nil, repository: repository)
    }

    public static func reviews(_ number: Int, repository: String? = nil) -> Self {
        Self(op: .reviews, params: Params(prNumber: number), expected: nil, repository: repository)
    }

    public static func commits(_ number: Int, repository: String? = nil) -> Self {
        Self(op: .commits, params: Params(prNumber: number), expected: nil, repository: repository)
    }

    public static func log(_ number: Int, job: Int, repository: String? = nil) -> Self {
        Self(op: .log, params: Params(prNumber: number, checkRunId: job), expected: nil, repository: repository)
    }

    public static func annotations(_ number: Int, job: Int, repository: String? = nil) -> Self {
        Self(op: .annotations, params: Params(prNumber: number, checkRunId: job), expected: nil, repository: repository)
    }

    public static func markReady(_ pull: CloudPullRequest, expected: CloudGithubAuthority, repository: String? = nil) -> Self? {
        guard let head = pull.headSha, !head.isEmpty, let base = pull.baseSha, !base.isEmpty, pull.state == .known(.draft),
              PullRequestStage.of(pull, checks: nil) == .draft, pull.canMerge == true, expected.complete else { return nil }
        if let repository, expected.fields["repository"] != .string(repository) { return nil }
        return Self(op: .markReady, params: Params(prNumber: pull.number, headSha: head, baseSha: base),
                    expected: expected, repository: repository)
    }

    public static func merge(_ pull: CloudPullRequest, method: MergeMethod, expected: CloudGithubAuthority, repository: String? = nil) -> Self? {
        guard let head = pull.headSha, !head.isEmpty, let base = pull.baseSha, !base.isEmpty, expected.complete else { return nil }
        if let repository, expected.fields["repository"] != .string(repository) { return nil }
        return Self(op: .merge, params: Params(prNumber: pull.number, headSha: head, baseSha: base, method: method),
                    expected: expected, repository: repository)
    }
}

/// Which connection, branch and commit an answer was read with. A merge sends it back as it came.
public struct CloudGithubAuthority: Codable, Equatable, Sendable {
    public let fields: [String: CloudJSONValue]

    var complete: Bool {
        ["connectionGeneration", "repositoryId", "repository", "branch", "baseBranch", "contextRevision"].allSatisfy {
            guard case .string(let value) = fields[$0] else { return false }
            return !value.isEmpty
        }
    }

    public init(from decoder: Decoder) throws { fields = try decoder.singleValueContainer().decode([String: CloudJSONValue].self) }
    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        try value.encode(fields)
    }
}

public struct CloudGithubReply<Answer: Decodable & Sendable>: Decodable, Sendable {
    public let authority: CloudGithubAuthority
    public let result: Answer

    public let authorityCurrent: Bool

    private enum Keys: CodingKey { case authority, authorityCurrent, result }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: Keys.self)
        authority = try values.decode(CloudGithubAuthority.self, forKey: .authority)
        authorityCurrent = try values.decodeIfPresent(Bool.self, forKey: .authorityCurrent) ?? true
        if Answer.self == CloudReviewThreads.self || Answer.self == [CloudReviewEvent].self {
            guard case .string = authority.fields["repository"] else {
                throw DecodingError.dataCorruptedError(forKey: .authority, in: values, debugDescription: "Missing review repository")
            }
        }
        result = try values.decode(Answer.self, forKey: .result)
    }

    public init(authority: CloudGithubAuthority, result: Answer) {
        self.authority = authority
        authorityCurrent = true
        self.result = result
    }
}

/// A pull request as GitHub last described it. Fields only a full read gives are nil from `gh.prSync`.
public struct CloudPullRequest: Codable, Equatable, Sendable {
    public enum State: String, Codable, Sendable { case draft, ready, merged, closed }

    public struct Queue: Codable, Equatable, Sendable { public let position: Int? }
    public struct AutoMerge: Codable, Equatable, Sendable {}

    public let number: Int
    public let url: String?
    public let title: String?
    public let authorLogin: String?
    public let authorAvatarUrl: String?
    public let body: String?
    public let state: CloudResponseValue<State>
    public let baseBranch: String?
    public let headSha: String?
    public let baseSha: String?
    public let mergeableState: String?
    public let isMergeable: Bool?
    public let mergedAt: Double?
    public let additions: Int?
    public let deletions: Int?
    public let changedFiles: Int?
    public let canMerge: Bool?
    public let allowedMergeMethods: [CloudResponseValue<CloudGithubCall.MergeMethod>]?
    public let reviewDecision: String?
    public let mergeQueue: Queue?
    public let autoMerge: AutoMerge?

    public var isMerged: Bool { state == .known(.merged) || mergedAt != nil }
    public var isClosed: Bool { state == .known(.closed) && !isMerged }

    /// The way to merge that the repository allows, in the Mac's order. Nil where it allows none.
    public var mergeMethod: CloudGithubCall.MergeMethod? {
        guard let allowed = allowedMergeMethods else { return .squash }
        return [.squash, .rebase, .merge].first { allowed.contains(.known($0)) }
    }
}

public struct CloudPullRequestChecks: Codable, Equatable, Sendable {
    public struct Check: Codable, Equatable, Sendable {
        public let name: String
        public let rerunnable: Bool?
        public let reason: String?
        public let checkRunId: Int?
        public let status: String?
        public let conclusion: String?
        public let detailsUrl: String?
        public let startedAt: Double?
        public let completedAt: Double?
        public let required: Bool?

        public enum Outcome: Sendable, Equatable { case passed, failed, running, queued, waiting, skipped }

        /// What a check came to. One that waits for somebody's approval on GitHub neither runs nor failed.
        public var outcome: Outcome {
            switch conclusion?.lowercased() {
            case "success", "neutral": return .passed
            case "skipped": return .skipped
            case "action_required": return .waiting
            case "failure", "cancelled", "timed_out", "startup_failure", "stale", "error": return .failed
            default: break
            }
            switch status?.lowercased() {
            case "failure": return .failed
            case "waiting" where conclusion == nil: return .waiting
            case "in_progress": return .running
            default: return startedAt == nil || status == "queued" ? .queued : .running
            }
        }

        /// How long it ran, or has been running.
        public func duration(now: Date) -> TimeInterval? {
            guard let startedAt, outcome != .queued, outcome != .waiting else { return nil }
            let end = completedAt ?? (outcome == .running ? now.timeIntervalSince1970 * 1000 : startedAt)
            return end > startedAt ? (end - startedAt) / 1000 : nil
        }
    }

    public struct Expected: Codable, Equatable, Sendable { public let name: String }

    public let checks: [Check]
    public let total: Int?
    public let failed: Int?
    public let pending: Int?
    /// Checks GitHub requires that haven't reported yet.
    public let expected: [Expected]?
    /// A partial list cannot say whether an unseen required check has started.
    public struct Partial: Codable, Equatable, Sendable { public let unseen: [String] }
    public let partial: Partial?

    /// The checks in GitHub's order, with what somebody has to look at in front: failed, then waiting for approval.
    public var ordered: [Check] {
        func place(_ check: Check) -> Int { check.outcome == .failed ? 0 : check.outcome == .waiting ? 1 : 2 }
        return checks.enumerated().sorted { (place($0.element), $0.offset) < (place($1.element), $1.offset) }.map(\.element)
    }

    func count(_ outcomes: Set<Check.Outcome>) -> Int { checks.count { outcomes.contains($0.outcome) } }
}

/// Where a pull request stands, in one word at a time, in the Mac's order (`derivePrIslandState`). What only the open
/// checkout knows, such as commits that aren't pushed, is left out: the phone doesn't push.
public enum PullRequestStage: Equatable, Sendable {
    case merged, closed, draft
    /// Known to be open, and nothing more yet.
    case open
    case queued(position: Int?)
    case autoMerge
    case ready(allowed: Bool)
    case failed(Int)
    /// GitHub says that a check failed, without a check that did.
    case notMergeable
    case waitingForApproval(Int)
    case pending(Int)
    case conflicts
    case behind
    case waitingForReview
    case blocked
    /// GitHub still works out whether it can be merged.
    case checking

    public static func of(_ pull: CloudPullRequest, checks: CloudPullRequestChecks?) -> Self {
        if pull.isMerged { return .merged }
        if pull.isClosed { return .closed }
        guard let merge = pull.mergeableState?.lowercased() else { return pull.state == .known(.draft) ? .draft : .open }
        // GitHub reports conflicts independently of draft status, auto-merge and checks.
        if merge == "dirty" { return .conflicts }
        if pull.state == .known(.draft) || merge == "draft" { return .draft }
        if let queue = pull.mergeQueue { return .queued(position: queue.position) }

        let rows = checks?.checks ?? []
        let complete = checks.map { $0.total == nil || $0.total == $0.checks.count } ?? false
        func required(_ outcomes: Set<CloudPullRequestChecks.Check.Outcome>) -> Int {
            rows.count { $0.required == true && outcomes.contains($0.outcome) }
        }
        let requiredPending = required([.running, .queued]) + (checks?.expected?.count ?? 0)
        let requiredWaiting = required([.waiting])
        let failures = rows.filter { $0.outcome == .failed }
        let failed = max(complete ? 0 : checks?.failed ?? 0, failures.count)
        let pending = max(complete ? checks?.count([.running, .queued]) ?? 0 : checks?.pending ?? 0, requiredPending)
        let waiting = complete ? checks?.count([.waiting]) ?? 0 : 0
        let clean = merge == "clean" || merge == "has_hooks"

        if pull.autoMerge != nil { return failed > 0 ? .failed(failed) : .autoMerge }
        let requiredFailure = failures.contains { $0.required == true }
        let optional = failures.count { $0.required == false }
        let passing = clean && pull.isMergeable != false && failed == 0 && pending == 0 && waiting == 0
        let mergeable = pull.isMergeable == true && (merge == "unstable" || clean && optional > 0 && optional == failed)
        if !requiredFailure, requiredPending == 0, requiredWaiting == 0, passing || mergeable {
            return .ready(allowed: pull.canMerge != false && pull.mergeMethod != nil)
        }
        if failed > 0 { return .failed(failed) }
        if merge == "unstable", requiredPending == 0, requiredWaiting == 0 { return .notMergeable }
        if waiting > 0 { return .waitingForApproval(waiting) }
        if pending > 0 { return .pending(pending) }
        switch merge {
        case "behind": return .behind
        case "blocked": return pull.reviewDecision?.lowercased() == "review_required" ? .waitingForReview : .blocked
        default: return .checking
        }
    }

    /// From what a workspace's own document says, before GitHub was asked.
    public static func of(state: String?) -> Self? {
        switch state?.lowercased() {
        case nil: nil
        case "merged": .merged
        case "closed": .closed
        case "draft": .draft
        default: .open
        }
    }

    /// Nothing about it changes any more.
    public var isFinal: Bool { self == .merged || self == .closed }
}

public struct CloudPullCommit: Decodable, Sendable {
    public let sha: String
    public let message: String
    public let date: Double
}

public struct CloudCheckLog: Decodable, Sendable {
    public let log: String?
    public let truncated: Bool
}

public struct CloudCheckAnnotations: Decodable, Sendable {
    public let reason: String?
}
