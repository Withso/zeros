import Foundation
import ZerosCore

/// How Home's lists group their rows: the Mac View menu's Group by.
nonisolated enum WorkspaceGrouping: String, Codable, CaseIterable, Sendable {
    case repository, status, pullRequest, lastUpdated, placement
}

/// The Mac's View menu as the phone keeps it: how lists group, what rows show, and whether archived workspaces join
/// them. Kept on this iPhone for the account, so the choice outlives a relaunch and leaves at sign-out.
nonisolated struct WorkspaceView: Codable, Equatable, Sendable {
    var grouping = WorkspaceGrouping.repository
    var showPullRequests = true
    var showLastUpdated = true
    var showArchived = false
    var compact = false

    static let preferenceName = "workspace-view"

    init() {}

    /// A copy saved by another version keeps what it can read; anything else stays at its default.
    init(from decoder: any Decoder) throws {
        let saved = try decoder.container(keyedBy: CodingKeys.self)
        func read<Value: Decodable>(_ key: CodingKeys, _ fallback: Value) -> Value {
            ((try? saved.decodeIfPresent(Value.self, forKey: key)) ?? nil) ?? fallback
        }
        grouping = read(.grouping, WorkspaceGrouping.repository)
        showPullRequests = read(.showPullRequests, true)
        showLastUpdated = read(.showLastUpdated, true)
        showArchived = read(.showArchived, false)
        compact = read(.compact, false)
    }

    static func decoded(_ data: Data?) -> Self? {
        data.flatMap { try? JSONDecoder().decode(Self.self, from: $0) }
    }
}

/// A workspace's pull request as its row shows it, in the Mac sidebar's order.
nonisolated enum PullRequestState: String, CaseIterable, Sendable {
    case open, draft, merged, closed

    init?(_ github: CloudGithubRepositoryState?) {
        guard let github, github.prNumber != nil else { return nil }
        switch github.prState {
        case "draft": self = .draft
        case "merged": self = .merged
        case "closed": self = .closed
        // As on the Mac: a numbered pull request in any other state, "ready" and none included, is open.
        default: self = .open
        }
    }
}

extension CloudWorkspaceDocument {
    /// The pull request a row speaks for, as the Mac reads it: the workspace's repositories when it lists any, else
    /// its own, and across several the first in the Mac's order.
    nonisolated var pullRequest: PullRequestState? {
        let sources = repositories.flatMap { $0.isEmpty ? nil : $0.map(\.github) } ?? [github]
        let states = sources.compactMap(PullRequestState.init)
        return PullRequestState.allCases.first(where: states.contains)
    }

    /// The machine is asleep: it wakes when a session opens, and reading never wakes it.
    nonisolated var asleep: Bool { state == .known(.stopped) }
}

/// The Mac sidebar's Last updated groups, by calendar day on this iPhone.
nonisolated enum RecencyGroup: Int, CaseIterable, Sendable {
    case today, yesterday, week, month, older

    static func of(_ date: Date?, now: Date, calendar: Calendar = .current) -> Self {
        guard let date else { return .older }
        let start = calendar.startOfDay(for: now)
        func back(_ days: Int) -> Date { calendar.date(byAdding: .day, value: -days, to: start) ?? start }
        if date >= back(0) { return .today }
        if date >= back(1) { return .yesterday }
        if date >= back(6) { return .week }
        if date >= back(29) { return .month }
        return .older
    }
}

/// One section of a list under the chosen grouping.
nonisolated enum RowGroupKey: Hashable, Sendable {
    /// Grouped by repository: the chips above the list narrow by repository, so the rows stay in one section.
    case all
    case status(WorkspaceAgentStatus)
    case archived
    case pullRequest(PullRequestState?)
    case recency(RecencyGroup)
    case cloud

    var title: String? {
        switch self {
        case .all: nil
        case .status(.needsYou): String(localized: "Needs you")
        case .status(.working): String(localized: "Working")
        case .status(.idle): String(localized: "Idle")
        case .archived: String(localized: "Archived")
        case .pullRequest(.open): String(localized: "Open")
        case .pullRequest(.draft): String(localized: "Draft")
        case .pullRequest(.merged): String(localized: "Merged")
        case .pullRequest(.closed): String(localized: "Closed")
        case .pullRequest(nil): String(localized: "No pull request")
        case .recency(.today): String(localized: "Today")
        case .recency(.yesterday): String(localized: "Yesterday")
        case .recency(.week): String(localized: "This week")
        case .recency(.month): String(localized: "This month")
        case .recency(.older): String(localized: "Older")
        // Every workspace the phone shows runs in the cloud; Mac workspaces stay on the Mac.
        case .cloud: String(localized: "Cloud")
        }
    }
}

/// What a grouping needs to know about a row.
nonisolated struct RowFacts: Sendable {
    var status: WorkspaceAgentStatus
    var archived: Bool
    var pullRequest: PullRequestState?
    var updated: Date?
}

nonisolated struct RowGroup<Row> {
    let key: RowGroupKey
    let rows: [Row]
}

nonisolated enum RowGroups {
    /// A list's rows in the Mac sidebar's groups and order, rows keeping their order inside each; empty groups are
    /// left out. Status puts archived rows last, in their own group, as the Mac does.
    static func sections<Row>(_ rows: [Row], by grouping: WorkspaceGrouping, facts: (Row) -> RowFacts, now: Date,
                              calendar: Calendar = .current) -> [RowGroup<Row>] {
        let keyed = rows.map { row -> (RowGroupKey, Row) in
            let fact = facts(row)
            switch grouping {
            case .repository: return (.all, row)
            case .status: return (fact.archived ? .archived : .status(fact.status), row)
            case .pullRequest: return (.pullRequest(fact.pullRequest), row)
            case .lastUpdated: return (.recency(RecencyGroup.of(fact.updated, now: now, calendar: calendar)), row)
            case .placement: return (.cloud, row)
            }
        }
        let order: [RowGroupKey]
        switch grouping {
        case .repository: order = [.all]
        case .status: order = WorkspaceAgentStatus.allCases.map(RowGroupKey.status) + [.archived]
        case .pullRequest: order = PullRequestState.allCases.map(RowGroupKey.pullRequest) + [.pullRequest(nil)]
        case .lastUpdated: order = RecencyGroup.allCases.map(RowGroupKey.recency)
        case .placement: order = [.cloud]
        }
        return order.compactMap { key in
            let matching = keyed.filter { $0.0 == key }.map(\.1)
            return matching.isEmpty ? nil : RowGroup(key: key, rows: matching)
        }
    }
}

/// What a row says on its second line, in the order the Mac sidebar weighs a workspace's states.
nonisolated enum RowState: Equatable, Sendable {
    case failed, setupFailed, needsYou, working, finished, pullRequest(PullRequestState), archived, asleep, idle

    /// `pullRequest` is nil when rows don't show pull requests; `archived` is false in the Archived list, where every
    /// row is.
    static func of(machineFailed: Bool, setupFailed: Bool, waiting: Bool, status: WorkspaceAgentStatus,
                   pullRequest: PullRequestState?, archived: Bool, asleep: Bool) -> Self {
        // As on the Mac, archive is its own flag: a stopped or failed workspace with it shows as archived, whether its
        // machine or its setup failed.
        if archived && (machineFailed || setupFailed || asleep) { return .archived }
        if machineFailed { return .failed }
        if setupFailed { return .setupFailed }
        if waiting { return .needsYou }
        switch status {
        case .working: return .working
        case .needsYou: return .finished
        case .idle: break
        }
        if archived { return .archived }
        if let pullRequest { return .pullRequest(pullRequest) }
        return asleep ? .asleep : .idle
    }
}
