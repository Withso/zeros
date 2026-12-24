import Foundation
import ZerosCore

extension String {
    /// "owner/name" shows as "name", like the Mac sidebar's repository groups.
    nonisolated var repositoryName: String { split(separator: "/").last.map(String.init) ?? self }
}

/// How Home groups its rows: the Mac View menu's Group by.
nonisolated enum WorkspaceGrouping: String, Codable, CaseIterable, Sendable {
    case repository, status, pullRequest, lastUpdated
}

/// The Mac's View menu as the phone keeps it: how Home groups, what rows show, whether archived workspaces join them,
/// and the groups folded away; and, for Search, the workspaces opened last. Kept on this iPhone for the account, so the choice outlives a relaunch and leaves at
/// sign-out.
nonisolated struct WorkspaceView: Codable, Equatable, Sendable {
    var grouping = WorkspaceGrouping.repository
    var showPullRequests = true
    var showArchived = false
    var compact = false
    /// Folded groups by `RowGroupKey.id`, the latest last.
    private(set) var folded: [String] = []
    /// The workspaces opened last, by their lowercase id, the latest first.
    private(set) var opened: [String] = []

    static let preferenceName = "workspace-view"
    /// How many folded groups are remembered, as on the Mac: groups that are gone leave no other trace.
    static let mostFolded = 256
    /// How many opened workspaces are remembered: enough for Search to show some of each repository.
    static let mostOpened = 50

    init() {}

    /// A copy saved by another version keeps what it can read; anything else stays at its default.
    init(from decoder: any Decoder) throws {
        let saved = try decoder.container(keyedBy: CodingKeys.self)
        func read<Value: Decodable>(_ key: CodingKeys, _ fallback: Value) -> Value {
            ((try? saved.decodeIfPresent(Value.self, forKey: key)) ?? nil) ?? fallback
        }
        grouping = read(.grouping, WorkspaceGrouping.repository)
        showPullRequests = read(.showPullRequests, true)
        showArchived = read(.showArchived, false)
        compact = read(.compact, false)
        folded = read(.folded, [])
        opened = read(.opened, [])
    }

    static func decoded(_ data: Data?) -> Self? {
        data.flatMap { try? JSONDecoder().decode(Self.self, from: $0) }
    }

    func folds(_ group: RowGroupKey) -> Bool { folded.contains(group.id) }

    /// Set, never flipped: the change can be made again on the saved copy, which may hold the group the other way.
    mutating func fold(_ group: RowGroupKey, _ folds: Bool) {
        folded.removeAll { $0 == group.id }
        if folds { folded = Array((folded + [group.id]).suffix(Self.mostFolded)) }
    }

    mutating func open(_ workspaceID: String) {
        opened = Array(([workspaceID] + opened.filter { $0 != workspaceID }).prefix(Self.mostOpened))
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

/// The pull requests of one state in a row, as one mark with their count.
nonisolated struct PullRequestMark: Hashable, Sendable {
    let state: PullRequestState
    let count: Int
}

extension CloudWorkspaceDocument {
    /// The workspace's pull requests, one mark for each state in the Mac's order: those of its repositories when it
    /// lists any, else its own.
    nonisolated var pullRequests: [PullRequestMark] {
        let sources = repositories.flatMap { $0.isEmpty ? nil : $0.map(\.github) } ?? [github]
        let states = sources.compactMap(PullRequestState.init)
        return PullRequestState.allCases.compactMap { state in
            let count = states.count { $0 == state }
            return count == 0 ? nil : PullRequestMark(state: state, count: count)
        }
    }

    /// The pull request a workspace is grouped by: across several, the first in the Mac's order.
    nonisolated var pullRequest: PullRequestState? { pullRequests.first?.state }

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

/// One group of Home under the chosen grouping.
nonisolated enum RowGroupKey: Hashable, Sendable {
    case repository(String)
    case status(WorkspaceAgentStatus)
    case pullRequest(PullRequestState?)
    case recency(RecencyGroup)
    case archived

    var repository: String? {
        if case .repository(let name) = self { name } else { nil }
    }

    /// What a folded group is remembered by.
    var id: String {
        switch self {
        case .repository(let name): "repository:" + name.lowercased()
        case .status(let status): "status:" + status.rawValue
        case .pullRequest(let state): "pull-request:" + (state?.rawValue ?? "none")
        case .recency(let group): "last-updated:\(group)"
        case .archived: "archived"
        }
    }

    var title: String {
        switch self {
        case .repository(let name): name.repositoryName
        case .status(.needsYou): String(localized: "Needs you")
        case .status(.working): String(localized: "Working")
        case .status(.idle): String(localized: "Idle")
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
        case .archived: String(localized: "Archived")
        }
    }
}

/// What grouping and sorting need to know about a row.
nonisolated struct RowFacts: Sendable {
    var repository: String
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
    /// The rows, latest first, in the Mac sidebar's groups; repositories stand in the order of their latest row. Rows
    /// that need you come first in each group and the others keep their order. Archived rows are always a group of their own, the last; empty groups are left out.
    static func sections<Row>(_ rows: [Row], by grouping: WorkspaceGrouping, facts: (Row) -> RowFacts, now: Date,
                              calendar: Calendar = .current) -> [RowGroup<Row>] {
        var groups: [RowGroupKey: (needsYou: [Row], others: [Row])] = [:]
        var repositories: [RowGroupKey] = []
        // One read can spell a repository's owner differently from another: the first spelling names the group.
        var spelled: [String: String] = [:]
        for row in rows {
            let fact = facts(row)
            let key: RowGroupKey = if fact.archived { .archived } else {
                switch grouping {
                case .repository: .repository(spelled[fact.repository.lowercased(), default: fact.repository])
                case .status: .status(fact.status)
                case .pullRequest: .pullRequest(fact.pullRequest)
                case .lastUpdated: .recency(RecencyGroup.of(fact.updated, now: now, calendar: calendar))
                }
            }
            if case .repository(let name) = key, groups[key] == nil {
                repositories.append(key)
                spelled[name.lowercased()] = name
            }
            if !fact.archived, fact.status == .needsYou { groups[key, default: ([], [])].needsYou.append(row) }
            else { groups[key, default: ([], [])].others.append(row) }
        }
        let order: [RowGroupKey] = switch grouping {
        case .repository: repositories
        case .status: WorkspaceAgentStatus.allCases.map(RowGroupKey.status)
        case .pullRequest: PullRequestState.allCases.map(RowGroupKey.pullRequest) + [.pullRequest(nil)]
        case .lastUpdated: RecencyGroup.allCases.map(RowGroupKey.recency)
        }
        return (order + [.archived]).compactMap { key in
            groups[key].map { RowGroup(key: key, rows: $0.needsYou + $0.others) }
        }
    }
}

/// What a row reports, in the order the Mac sidebar weighs a workspace's states. Idle and archived rows have nothing to
/// report and say when they were last active.
nonisolated enum RowState: Equatable, Sendable {
    case failed, setupFailed, needsYou, working, finished, asleep, idle, archived

    static func of(machineFailed: Bool, setupFailed: Bool, waiting: Bool, status: WorkspaceAgentStatus,
                   archived: Bool, asleep: Bool) -> Self {
        // As on the Mac, archive is its own flag: whatever its machine or its setup says, the workspace is put away.
        if archived { return .archived }
        if machineFailed { return .failed }
        if setupFailed { return .setupFailed }
        if waiting { return .needsYou }
        switch status {
        case .working: return .working
        case .needsYou: return .finished
        case .idle: return asleep ? .asleep : .idle
        }
    }

    /// The row's word, as on the Mac; nil says when it was last active instead.
    var word: String? {
        switch self {
        case .failed: String(localized: "Cloud error")
        case .setupFailed: String(localized: "Setup failed")
        case .needsYou: String(localized: "Needs input")
        case .working: String(localized: "Working")
        case .finished: String(localized: "Done")
        case .asleep: String(localized: "Asleep")
        case .idle, .archived: nil
        }
    }

    /// A state worth a coloured dot, or the moving mark: compact rows show it in place of the time.
    var speaks: Bool {
        switch self {
        case .failed, .setupFailed, .needsYou, .working, .finished: true
        case .asleep, .idle, .archived: false
        }
    }
}
